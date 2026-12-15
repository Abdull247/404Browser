import http from "node:http";
import net, { type LookupFunction } from "node:net";
import type { Duplex } from "node:stream";
import type { FastifyBaseLogger } from "fastify";
import { AppError } from "../utils/errors.js";
import { NetworkGuard } from "../utils/network-security.js";

const CONNECT_TIMEOUT_MS = 10_000;
const UPSTREAM_IDLE_TIMEOUT_MS = 30_000;

function stripBrackets(hostname: string): string {
  return hostname.startsWith("[") && hostname.endsWith("]") ? hostname.slice(1, -1) : hostname;
}

/**
 * Chromium LookupFunction that returns only previously validated addresses.
 * It prevents the browser's resolver from picking a different IP between our
 * check and the actual connection for plain HTTP proxy requests.
 */
function createPinnedLookup(addresses: readonly string[]): LookupFunction {
  const entries = addresses.map((address) => ({
    address,
    family: net.isIP(address) === 6 ? 6 : 4,
  }));

  return ((_hostname: string, options: { all?: boolean }, callback: (...args: unknown[]) => void) => {
    if (options?.all === true) {
      callback(null, entries);
      return;
    }
    const first = entries[0];
    if (!first) {
      callback(new Error("No validated address."));
      return;
    }
    callback(null, first.address, first.family);
  }) as unknown as LookupFunction;
}

/** Connect to a validated address list, trying each address in DNS order. */
function connectToAny(addresses: readonly string[], port: number): Promise<net.Socket> {
  return new Promise((resolve, reject) => {
    let index = 0;
    let lastError: Error | undefined;

    const tryNext = (): void => {
      const address = addresses[index];
      index += 1;
      if (address === undefined) {
        reject(lastError ?? new Error("No validated address could be reached."));
        return;
      }

      const socket = net.connect({
        host: address,
        port,
        family: net.isIP(address) === 6 ? 6 : 4,
      });
      let settled = false;

      const timer = setTimeout(() => {
        socket.destroy(new Error("Connection timed out."));
      }, CONNECT_TIMEOUT_MS);

      socket.on("error", (error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        lastError = error;
        tryNext();
      });

      socket.once("connect", () => {
        if (settled) {
          socket.destroy();
          return;
        }
        settled = true;
        clearTimeout(timer);
        socket.setNoDelay(true);
        resolve(socket);
      });
    };

    tryNext();
  });
}

function writeSocketResponse(socket: Duplex, statusLine: string, message: string): void {
  if (socket.destroyed) return;
  socket.end(
    `HTTP/1.1 ${statusLine}\r\nContent-Type: text/plain; charset=utf-8\r\nContent-Length: ${Buffer.byteLength(message)}\r\nConnection: close\r\n\r\n${message}`,
  );
}

/**
 * A loopback-only forward proxy used by Chromium for all browser traffic.
 * It allows no direct browser network path, validates every destination at
 * connection time, and pins DNS results by connecting to the validated IP.
 * HTTPS is tunneled with CONNECT after the host is validated, so TLS stays
 * end-to-end and no certificate is intercepted.
 */
export class EgressProxy {
  private server: http.Server | null = null;
  private readonly sockets = new Set<Duplex>();
  private port = 0;
  private started = false;

  constructor(
    private readonly guard: NetworkGuard,
    private readonly logger: FastifyBaseLogger,
  ) {}

  get address(): string {
    if (!this.started) throw new Error("Egress proxy is not started.");
    return `127.0.0.1:${this.port}`;
  }

  async start(): Promise<number> {
    if (this.started) return this.port;

    const server = http.createServer();
    server.on("request", this.handleRequest);
    server.on("connect", this.handleConnect);
    server.on("upgrade", (_request, socket) => {
      writeSocketResponse(socket, "501 Not Implemented", "WebSocket upgrades are not supported by this proxy.");
      socket.destroy();
    });
    server.on("clientError", (_error, socket) => {
      socket.destroy();
    });
    server.on("connection", (socket) => {
      this.sockets.add(socket);
      socket.on("close", () => this.sockets.delete(socket));
    });

    await new Promise<void>((resolve, reject) => {
      const onError = (error: Error): void => reject(error);
      server.once("error", onError);
      server.listen(0, "127.0.0.1", () => {
        server.removeListener("error", onError);
        resolve();
      });
    });

    const bound = server.address();
    if (bound === null || typeof bound === "string") {
      server.close();
      throw new Error("Egress proxy did not bind to a TCP port.");
    }

    this.server = server;
    this.port = bound.port;
    this.started = true;
    this.logger.info({ proxy: this.address }, "Egress proxy listening on loopback");
    return this.port;
  }

  async stop(): Promise<void> {
    const server = this.server;
    this.server = null;
    this.started = false;

    for (const socket of this.sockets) {
      socket.destroy();
    }
    this.sockets.clear();

    if (server === null) return;
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
      server.closeAllConnections();
    });
  }

  private sendHttpError(
    response: http.ServerResponse,
    statusCode: number,
    message: string,
    kind: "blocked" | "proxy-error" | "bad-request",
  ): void {
    if (response.headersSent || response.destroyed) {
      response.destroy();
      return;
    }
    const headers: http.OutgoingHttpHeaders = {
      "Content-Type": "text/plain; charset=utf-8",
      "Content-Length": Buffer.byteLength(`${message}\n`),
      "Cache-Control": "no-store",
      Connection: "close",
    };
    if (kind === "blocked") headers["X-404Browser-Blocked"] = "1";
    if (kind === "proxy-error") headers["X-404Browser-Proxy-Error"] = "1";
    response.writeHead(statusCode, headers);
    response.end(`${message}\n`);
  }

  private readonly handleRequest = (request: http.IncomingMessage, response: http.ServerResponse): void => {
    void this.forwardHttp(request, response).catch((error: unknown) => {
      this.logger.debug({ err: error }, "Egress proxy HTTP forwarding error");
      this.sendHttpError(response, 502, "Upstream connection failed.", "proxy-error");
    });
  };

  private async forwardHttp(request: http.IncomingMessage, response: http.ServerResponse): Promise<void> {
    let target: URL;
    try {
      target = new URL(request.url ?? "");
    } catch {
      this.sendHttpError(response, 400, "Bad proxy request.", "bad-request");
      return;
    }

    if (target.protocol !== "http:") {
      this.sendHttpError(response, 400, "Unsupported proxy request.", "bad-request");
      return;
    }

    let addresses: string[];
    try {
      const validated = await this.guard.assertUrlAllowed(target);
      addresses = validated.addresses;
    } catch (error) {
      if (error instanceof AppError && error.code === "DESTINATION_BLOCKED") {
        this.logger.debug({ host: target.host }, "Egress proxy blocked HTTP request");
        this.sendHttpError(response, 403, "Blocked destination.", "blocked");
      } else {
        this.sendHttpError(response, 502, "Destination lookup failed.", "proxy-error");
      }
      return;
    }

    if (request.destroyed || response.destroyed) return;

    const headers: http.OutgoingHttpHeaders = {};
    for (const [name, value] of Object.entries(request.headers)) {
      const lower = name.toLowerCase();
      if (lower === "proxy-connection" || lower === "proxy-authorization" || lower === "connection") continue;
      if (value !== undefined) headers[lower] = value;
    }
    headers.host = target.host;
    headers.connection = "close";

    const upstreamRequest = http.request(
      {
        hostname: stripBrackets(target.hostname),
        port: target.port === "" ? 80 : Number(target.port),
        method: request.method,
        path: `${target.pathname}${target.search}`,
        headers,
        lookup: createPinnedLookup(addresses),
        agent: false,
      },
      (upstreamResponse) => {
        if (response.destroyed) {
          upstreamResponse.resume();
          return;
        }
        response.writeHead(
          upstreamResponse.statusCode ?? 502,
          upstreamResponse.statusMessage,
          upstreamResponse.rawHeaders,
        );
        upstreamResponse.pipe(response);
        upstreamResponse.on("error", () => response.destroy());
      },
    );

    upstreamRequest.setTimeout(UPSTREAM_IDLE_TIMEOUT_MS, () => {
      upstreamRequest.destroy(new Error("Upstream request timed out."));
    });

    upstreamRequest.on("error", () => {
      this.sendHttpError(response, 502, "Upstream connection failed.", "proxy-error");
    });

    response.on("close", () => {
      if (!response.writableFinished) upstreamRequest.destroy();
    });
    request.on("error", () => upstreamRequest.destroy());
    request.on("aborted", () => upstreamRequest.destroy());

    request.pipe(upstreamRequest);
  }

  private readonly handleConnect = (request: http.IncomingMessage, clientSocket: Duplex, head: Buffer): void => {
    void this.forwardConnect(request, clientSocket, head).catch((error: unknown) => {
      this.logger.debug({ err: error }, "Egress proxy CONNECT error");
      writeSocketResponse(clientSocket, "502 Bad Gateway", "Upstream connection failed.");
      clientSocket.destroy();
    });
  };

  private async forwardConnect(request: http.IncomingMessage, clientSocket: Duplex, head: Buffer): Promise<void> {
    let target: URL;
    try {
      target = new URL(`http://${request.url ?? ""}`);
    } catch {
      writeSocketResponse(clientSocket, "400 Bad Request", "Bad proxy request.");
      return;
    }

    if (target.protocol !== "http:" || target.username !== "" || target.password !== "" || target.pathname !== "/") {
      writeSocketResponse(clientSocket, "400 Bad Request", "Bad proxy request.");
      return;
    }

    let addresses: string[];
    try {
      addresses = await this.guard.resolveAndValidate(target.hostname);
    } catch (error) {
      if (error instanceof AppError && error.code === "DESTINATION_BLOCKED") {
        this.logger.debug({ host: target.host }, "Egress proxy blocked CONNECT request");
        writeSocketResponse(clientSocket, "403 Forbidden", "Blocked destination.");
      } else {
        writeSocketResponse(clientSocket, "502 Bad Gateway", "Destination lookup failed.");
      }
      return;
    }

    if (clientSocket.destroyed) return;

    const port = target.port === "" ? 443 : Number(target.port);
    let upstreamSocket: net.Socket;
    try {
      upstreamSocket = await connectToAny(addresses, port);
    } catch {
      writeSocketResponse(clientSocket, "502 Bad Gateway", "Upstream connection failed.");
      clientSocket.destroy();
      return;
    }

    if (clientSocket.destroyed) {
      upstreamSocket.destroy();
      return;
    }

    clientSocket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
    if (head.length > 0) upstreamSocket.write(head);

    const teardown = (): void => {
      upstreamSocket.destroy();
      clientSocket.destroy();
    };
    upstreamSocket.on("error", teardown);
    clientSocket.on("error", teardown);
    upstreamSocket.on("close", () => clientSocket.destroy());
    clientSocket.on("close", () => upstreamSocket.destroy());

    upstreamSocket.pipe(clientSocket);
    clientSocket.pipe(upstreamSocket);
  }
}
