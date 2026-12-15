import { randomUUID } from "node:crypto";
import type { ConsoleMessage, Page, Request, Response } from "playwright";
import type { CreateSessionInput } from "./browser-types.js";

export type NetworkResourceType =
  | "document"
  | "stylesheet"
  | "script"
  | "image"
  | "font"
  | "xhr"
  | "fetch"
  | "media"
  | "websocket"
  | "other";

export type ConsoleLevel = "log" | "info" | "warn" | "error" | "debug" | "pageerror";

/** URL query parameters removed before a URL is stored or returned. */
const SENSITIVE_QUERY_PARAMS = new Set([
  "token",
  "access_token",
  "refresh_token",
  "id_token",
  "api_key",
  "apikey",
  "key",
  "secret",
  "password",
  "passwd",
  "pass",
  "authorization",
  "auth",
  "session",
  "sessionid",
  "session_id",
  "signature",
  "sig",
  "code", // OAuth authorization codes
  "client_secret",
  "private_token",
  "authenticity_token",
  "csrf",
  "csrf_token",
]);

const MAX_URL_LENGTH = 2_048;
const MAX_FAILURE_REASON_LENGTH = 300;
const MAX_CONSOLE_MESSAGE_LENGTH = 2_000;
const MAX_CONSOLE_STACK_LENGTH = 2_000;
const MAX_CONSOLE_URL_LENGTH = 2_048;

export interface NetworkRequestRecord {
  id: string;
  url: string;
  method: string;
  resourceType: NetworkResourceType;
  timestamp: number;
  status: number | null;
  statusText: string | null;
  responseAt: number | null;
  durationMs: number | null;
  failed: boolean;
  failureReason: string | null;
  redirected: boolean;
  redirectUrl: string | null;
}

export interface ConsoleEntryRecord {
  id: string;
  level: ConsoleLevel;
  text: string;
  timestamp: number;
  url: string | null;
  stack: string | null;
}

export interface NetworkCaptureQuery {
  types?: string[];
  methods?: string[];
  statuses?: number[];
  failed?: boolean;
  limit?: number;
  since?: number;
}

export interface ConsoleCaptureQuery {
  levels?: string[];
  limit?: number;
  since?: number;
}

/**
 * Redact sensitive query parameters and embedded credentials from a URL.
 * Returns "[invalid-url]" for unparseable values. The value is also length
 * capped so a hostile page cannot fill the buffer with huge strings.
 */
export function redactUrl(input: string): string {
  if (input.length > MAX_URL_LENGTH) {
    input = input.slice(0, MAX_URL_LENGTH);
  }

  let url: URL;
  try {
    url = new URL(input);
  } catch {
    return "[invalid-url]";
  }

  // Embedded credentials must never be stored or returned.
  if (url.username !== "" || url.password !== "") {
    url.username = "";
    url.password = "";
  }

  const entries: Array<[string, string]> = [];
  for (const [name, value] of url.searchParams.entries()) {
    // "REDACTED" stays readable after URLSearchParams re-encoding.
    entries.push([name, SENSITIVE_QUERY_PARAMS.has(name.toLowerCase()) ? "REDACTED" : value]);
  }

  const search = new URLSearchParams(entries).toString();
  return search.length > 0 ? `${url.origin}${url.pathname}?${search}` : `${url.origin}${url.pathname}`;
}

interface MutableNetworkRecord {
  key: Request;
  record: NetworkRequestRecord;
  finished: boolean;
}

/**
 * Bounded in-memory network activity log for one session. Playwright emits one
 * Request object per redirect hop, so each entry has a stable identity and is
 * finished by exactly one of: response, requestfailed, requestfinished.
 */
export class NetworkEventBuffer {
  private readonly entries: MutableNetworkRecord[] = [];
  private readonly byRequestId = new Map<Request, MutableNetworkRecord>();
  private droppedCount = 0;

  constructor(readonly capacity: number) {}

  onRequest(request: Request): void {
    if (this.byRequestId.has(request)) return; // duplicate event guard

    const entry: MutableNetworkRecord = {
      key: request,
      record: {
        id: randomUUID(),
        url: redactUrl(request.url()),
        method: request.method(),
        resourceType: toResourceType(request.resourceType()),
        timestamp: Date.now(),
        status: null,
        statusText: null,
        responseAt: null,
        durationMs: null,
        failed: false,
        failureReason: null,
        redirected: false,
        redirectUrl: null,
      },
      finished: false,
    };

    this.byRequestId.set(request, entry);

    // Bound memory: drop the oldest entry first (FIFO ring).
    if (this.entries.length >= this.capacity) {
      const oldest = this.entries.shift();
      if (oldest !== undefined) {
        this.byRequestId.delete(oldest.key);
        this.droppedCount += 1;
      }
    }
    this.entries.push(entry);
  }

  onResponse(response: Response): void {
    const entry = this.byRequestId.get(response.request());
    if (entry === undefined || entry.finished) return;

    const locationHeader = response.headers()["location"];
    const redirected = response.status() >= 300 && response.status() < 400 && locationHeader !== undefined;
    if (redirected) {
      entry.record.redirected = true;
      try {
        entry.record.redirectUrl = redactUrl(new URL(locationHeader, response.url()).href);
      } catch {
        entry.record.redirectUrl = "[invalid-url]";
      }
    }

    entry.record.status = response.status();
    entry.record.statusText = truncate(response.statusText(), MAX_FAILURE_REASON_LENGTH);
    entry.record.responseAt = Date.now();
    entry.record.durationMs = Math.max(0, entry.record.responseAt - entry.record.timestamp);
    entry.finished = true;
  }

  onRequestFailed(request: Request, failureText: string | undefined): void {
    const entry = this.byRequestId.get(request);
    if (entry === undefined || entry.finished) return;

    // A redirect chain can end in a synthetic "net::ERR_ABORTED" on the hop
    // that was redirected away. It is not a failure of the chain.
    if (entry.record.redirected) {
      entry.finished = true;
      return;
    }

    entry.record.failed = true;
    entry.record.failureReason = truncate(failureText ?? "request failed", MAX_FAILURE_REASON_LENGTH);
    entry.record.responseAt = Date.now();
    entry.record.durationMs = Math.max(0, entry.record.responseAt - entry.record.timestamp);
    entry.finished = true;
  }

  /** Requests that never got a terminal event stay visible as pending. */
  onRequestFinished(request: Request): void {
    const entry = this.byRequestId.get(request);
    if (entry === undefined || entry.finished) return;
    if (entry.record.status === null && !entry.record.redirected) {
      // Finished without a response object: treat as completed without status.
      entry.record.responseAt = Date.now();
      entry.record.durationMs = Math.max(0, entry.record.responseAt - entry.record.timestamp);
    }
    entry.finished = true;
  }

  query(query: NetworkCaptureQuery): { records: NetworkRequestRecord[]; truncated: boolean; total: number } {
    let candidates = this.entries.map((entry) => entry.record);

    if (query.types !== undefined && query.types.length > 0) {
      const wanted = new Set(query.types);
      candidates = candidates.filter((record) => wanted.has(record.resourceType));
    }
    if (query.methods !== undefined && query.methods.length > 0) {
      const wanted = new Set(query.methods.map((method) => method.toUpperCase()));
      candidates = candidates.filter((record) => wanted.has(record.method.toUpperCase()));
    }
    if (query.statuses !== undefined && query.statuses.length > 0) {
      const wanted = new Set(query.statuses);
      candidates = candidates.filter((record) => record.status !== null && wanted.has(record.status));
    }
    if (query.failed === true) {
      candidates = candidates.filter((record) => record.failed);
    } else if (query.failed === false) {
      candidates = candidates.filter((record) => !record.failed);
    }
    if (query.since !== undefined) {
      const since = query.since;
      candidates = candidates.filter((record) => record.timestamp > since);
    }

    const limit = query.limit ?? this.capacity;
    const limited = candidates.slice(-limit);
    return { records: limited, truncated: limited.length < candidates.length, total: candidates.length };
  }

  clear(): void {
    this.entries.length = 0;
    this.byRequestId.clear();
  }

  get size(): number {
    return this.entries.length;
  }

  get dropped(): number {
    return this.droppedCount;
  }
}

/**
 * Bounded in-memory console log for one session. Captures console messages and
 * uncaught page errors without touching the page itself.
 */
export class ConsoleEventBuffer {
  private readonly entries: ConsoleEntryRecord[] = [];

  constructor(readonly capacity: number) {}

  onConsole(message: ConsoleMessage): void {
    this.push(message.type(), message.text(), message.location().url);
  }

  onPageError(error: Error): void {
    const stack = error.stack ?? null;
    // The page error event carries no page URL; recover one from the stack if
    // possible so entries remain attributable to a document.
    const url = stack === null ? undefined : firstHttpUrl(stack);
    this.push("pageerror", `${error.name}: ${error.message}`, url, stack ?? undefined);
  }

  private push(level: ConsoleLevel | string, text: string, url: string | undefined, stack?: string): void {
    const normalizedLevel = isConsoleLevel(level) ? level : "log";
    const entry: ConsoleEntryRecord = {
      id: randomUUID(),
      // Playwright reports console.warn as "warning"; expose it as "warn" to
      // match the documented API vocabulary.
      level: normalizedLevel === "warning" ? "warn" : normalizedLevel,
      text: truncate(text, MAX_CONSOLE_MESSAGE_LENGTH),
      timestamp: Date.now(),
      url: url === undefined ? null : redactUrl(url),
      stack: stack === undefined ? null : truncate(redactStack(stack), MAX_CONSOLE_STACK_LENGTH),
    };

    this.entries.push(entry);
    if (this.entries.length > this.capacity) {
      this.entries.shift();
    }
  }

  query(query: ConsoleCaptureQuery): { entries: ConsoleEntryRecord[]; truncated: boolean; total: number } {
    let candidates = this.entries;

    if (query.levels !== undefined && query.levels.length > 0) {
      const wanted = new Set(query.levels);
      candidates = candidates.filter((entry) => wanted.has(entry.level));
    }
    if (query.since !== undefined) {
      const since = query.since;
      candidates = candidates.filter((entry) => entry.timestamp > since);
    }

    const limit = query.limit ?? this.capacity;
    const limited = candidates.slice(-limit);
    return { entries: limited, truncated: limited.length < candidates.length, total: candidates.length };
  }

  clear(): void {
    this.entries.length = 0;
  }

  get size(): number {
    return this.entries.length;
  }
}

function isConsoleLevel(value: string): value is ConsoleLevel | "warning" {
  return (
    value === "log" ||
    value === "info" ||
    value === "warn" ||
    value === "warning" ||
    value === "error" ||
    value === "debug" ||
    value === "pageerror"
  );
}

/** First http(s) URL embedded in a stack trace, without any trailing line:column. */
function firstHttpUrl(stack: string): string | undefined {
  const match = /https?:\/\/[^\s)]+/.exec(stack);
  return match === null ? undefined : match[0].replace(/:\d+:\d+$/, "");
}

function redactStack(stack: string): string {
  // Only redact query strings inside stack URLs; keep frames readable.
  return stack.replace(/([?&])([a-z0-9_-]{1,40})=[^\s)]+/gi, (match, separator: string, name: string) => {
    return SENSITIVE_QUERY_PARAMS.has(name.toLowerCase()) ? `${separator}${name}=REDACTED` : match;
  });
}

function toResourceType(value: string): NetworkResourceType {
  switch (value) {
    case "document":
    case "stylesheet":
    case "script":
    case "image":
    case "font":
    case "xhr":
    case "fetch":
    case "media":
    case "websocket":
      return value;
    default:
      return "other";
  }
}

function truncate(value: string, max: number): string {
  return value.length > max ? `${value.slice(0, max - 3)}...` : value;
}

export interface SessionRecorder {
  captureNetwork: boolean;
  captureConsole: boolean;
  network: NetworkEventBuffer;
  console: ConsoleEventBuffer;
  detach(): void;
}

/**
 * Attach Playwright page listeners that feed the per-session buffers. The
 * listeners are passive: they never block or modify requests. detach() removes
 * every listener so closed sessions do not leak handlers.
 */
export function createSessionRecorder(
  page: Page,
  input: Pick<CreateSessionInput, "captureNetwork" | "captureConsole">,
  networkCapacity: number,
  consoleCapacity: number,
): SessionRecorder {
  const captureNetwork = input.captureNetwork !== false;
  const captureConsole = input.captureConsole !== false;
  const network = new NetworkEventBuffer(networkCapacity);
  const consoleBuffer = new ConsoleEventBuffer(consoleCapacity);

  const disposers: Array<() => void> = [];

  if (captureNetwork) {
    const onRequest = (request: Request): void => network.onRequest(request);
    const onResponse = (response: Response): void => network.onResponse(response);
    const onRequestFailed = (request: Request): void =>
      network.onRequestFailed(request, request.failure()?.errorText);
    const onRequestFinished = (request: Request): void => network.onRequestFinished(request);

    page.on("request", onRequest);
    page.on("response", onResponse);
    page.on("requestfailed", onRequestFailed);
    page.on("requestfinished", onRequestFinished);
    disposers.push(
      () => page.off("request", onRequest),
      () => page.off("response", onResponse),
      () => page.off("requestfailed", onRequestFailed),
      () => page.off("requestfinished", onRequestFinished),
    );
  }

  if (captureConsole) {
    const onConsole = (message: ConsoleMessage): void => consoleBuffer.onConsole(message);
    const onPageError = (error: Error): void => consoleBuffer.onPageError(error);

    page.on("console", onConsole);
    page.on("pageerror", onPageError);
    disposers.push(
      () => page.off("console", onConsole),
      () => page.off("pageerror", onPageError),
    );
  }

  return {
    captureNetwork,
    captureConsole,
    network,
    console: consoleBuffer,
    detach(): void {
      for (const dispose of disposers) dispose();
      disposers.length = 0;
      network.clear();
      consoleBuffer.clear();
    },
  };
}
