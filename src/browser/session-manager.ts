import { randomUUID } from "node:crypto";
import type { FastifyBaseLogger } from "fastify";
import type { AppConfig } from "../config/env.js";
import { AppError, errors } from "../utils/errors.js";
import { BrowserManager } from "./browser-manager.js";
import type { BrowserSession, CreateSessionInput, SessionMetadata } from "./browser-types.js";
import type { SessionRecorder } from "./observability.js";
import { PageManager } from "./page-manager.js";

const MAX_CLEANUP_INTERVAL_MS = 30_000;
const MIN_CLEANUP_INTERVAL_MS = 25;
const CONTEXT_CLOSE_WAIT_MS = 10_000;

function waitForClose(promise: Promise<void>): Promise<void> {
  return new Promise<void>((resolve) => {
    let done = false;
    const finish = (): void => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(finish, CONTEXT_CLOSE_WAIT_MS);
    timer.unref();
    promise.then(finish, finish);
  });
}

export function toSessionMetadata(session: BrowserSession): SessionMetadata {
  return {
    id: session.id,
    status: session.status,
    createdAt: session.createdAt,
    lastActivityAt: session.lastActivityAt,
  };
}

/**
 * In-memory session registry. Each session owns one Playwright BrowserContext
 * and one Page. Sessions belong to the hashed API client that created them.
 */
export class SessionManager {
  private readonly sessions = new Map<string, BrowserSession>();
  private pendingCreations = 0;
  private totalSessionsCreated = 0;
  private idleTimer: NodeJS.Timeout | null = null;
  private readonly onBrowserDisconnected = (): void => this.handleBrowserDisconnected();

  constructor(
    private readonly config: AppConfig,
    private readonly browserManager: BrowserManager,
    private readonly pageManager: PageManager,
    private readonly logger: FastifyBaseLogger,
  ) {
    this.browserManager.on("disconnected", this.onBrowserDisconnected);
  }

  /**
   * Create an isolated browser session for an authenticated client.
   */
  async create(ownerId: string, input: CreateSessionInput): Promise<BrowserSession> {
    this.assertCapacity();
    this.pendingCreations += 1;

    let context: BrowserSession["context"] | undefined;
    try {
      const browser = await this.browserManager.ensureBrowser();
      const sessionId = randomUUID();
      const bundle = await this.pageManager.createPage(browser, sessionId, input);
      context = bundle.context;

      // A disconnect may happen while the context is being created. Do not
      // register a session whose browser is already gone.
      if (!browser.isConnected() || !this.browserManager.isConnected()) {
        throw errors.browserUnavailable();
      }

      const now = Date.now();
      const session: BrowserSession = {
        id: sessionId,
        createdAt: now,
        lastActivityAt: now,
        status: "active",
        context: bundle.context,
        page: bundle.page,
        ownerId,
        blockedRequests: bundle.blockedRequests,
        recorder: bundle.recorder,
      };

      this.sessions.set(session.id, session);
      this.totalSessionsCreated += 1;
      this.logger.info({ sessionId: session.id, ownerId }, "Browser session created");
      return session;
    } catch (error) {
      if (context !== undefined) {
        await waitForClose(context.close().catch(() => undefined));
      }
      if (error instanceof AppError) throw error;
      this.logger.error({ err: error }, "Failed to create browser session");
      throw errors.browserUnavailable("The browser session could not be created.");
    } finally {
      this.pendingCreations -= 1;
    }
  }

  private assertCapacity(): void {
    if (this.sessions.size + this.pendingCreations >= this.config.maxSessions) {
      throw errors.sessionLimitReached();
    }
  }

  /**
   * Return an active session owned by the client. Sessions owned by another
   * client are reported as missing so their existence is not disclosed.
   */
  getActiveOwned(ownerId: string, sessionId: string): BrowserSession {
    const session = this.sessions.get(sessionId);
    if (session === undefined || session.ownerId !== ownerId || session.status !== "active") {
      throw errors.sessionNotFound();
    }
    return session;
  }

  /** Return a session owned by the client, including one that is closing. */
  getOwned(ownerId: string, sessionId: string): BrowserSession {
    const session = this.sessions.get(sessionId);
    if (session === undefined || session.ownerId !== ownerId) {
      throw errors.sessionNotFound();
    }
    return session;
  }

  list(ownerId: string): BrowserSession[] {
    return [...this.sessions.values()]
      .filter((session) => session.ownerId === ownerId && session.status === "active")
      .sort((left, right) => left.createdAt - right.createdAt);
  }

  touch(sessionId: string): void {
    const session = this.sessions.get(sessionId);
    if (session !== undefined && session.status === "active") {
      session.lastActivityAt = Date.now();
    }
  }

  private beginClose(session: BrowserSession): void {
    if (session.status !== "active") return;

    session.status = "closing";
    // Remove observability listeners before closing so no handlers run while
    // the context tears down, and so closed sessions release their buffers.
    try {
      session.recorder.detach();
    } catch {
      // The page may already be gone.
    }
    const closePromise = (async (): Promise<void> => {
      try {
        await waitForClose(session.context.close());
      } catch (error) {
        // A crashed browser or already-closed context is safe to forget.
        this.logger.warn({ err: error, sessionId: session.id }, "Browser context did not close cleanly");
      } finally {
        session.status = "closed";
        this.sessions.delete(session.id);
        this.logger.info({ sessionId: session.id }, "Browser session closed");
      }
    })();

    session.closePromise = closePromise;
  }

  async closeOwned(ownerId: string, sessionId: string): Promise<void> {
    const session = this.sessions.get(sessionId);
    if (session === undefined || session.ownerId !== ownerId) {
      throw errors.sessionNotFound();
    }

    if (session.status === "active") {
      this.beginClose(session);
    }
    if (session.closePromise !== undefined) {
      await session.closePromise;
    } else {
      this.sessions.delete(session.id);
    }
  }

  /** Close sessions that have been idle longer than the configured timeout. */
  async expireIdleSessions(now: number = Date.now()): Promise<number> {
    const idleTimeout = this.config.sessionIdleTimeoutMs;
    const expired = [...this.sessions.values()].filter(
      (session) => session.status === "active" && now - session.lastActivityAt >= idleTimeout,
    );

    for (const session of expired) {
      this.beginClose(session);
    }

    await Promise.all(expired.map((session) => session.closePromise ?? Promise.resolve()));
    if (expired.length > 0) {
      this.logger.info({ sessionsClosed: expired.length }, "Closed idle browser sessions");
    }
    return expired.length;
  }

  startIdleCleanup(): void {
    if (this.idleTimer !== null) return;

    const interval = Math.min(
      Math.max(Math.floor(this.config.sessionIdleTimeoutMs / 4), MIN_CLEANUP_INTERVAL_MS),
      MAX_CLEANUP_INTERVAL_MS,
    );
    this.idleTimer = setInterval(() => {
      void this.expireIdleSessions().catch((error: unknown) => {
        this.logger.error({ err: error }, "Idle session cleanup failed");
      });
    }, interval);
    this.idleTimer.unref();
  }

  private handleBrowserDisconnected(): void {
    const affected = [...this.sessions.values()];
    this.sessions.clear();

    for (const session of affected) {
      session.status = "closed";
      try {
        session.recorder.detach();
      } catch {
        // The browser is already gone; listeners died with it.
      }
      void session.context.close().catch(() => undefined);
    }

    if (affected.length > 0) {
      this.logger.warn({ sessionsInvalidated: affected.length }, "Browser disconnection invalidated sessions");
    }
  }

  /** Close every context during application shutdown and stop cleanup timers. */
  async closeAll(): Promise<void> {
    if (this.idleTimer !== null) {
      clearInterval(this.idleTimer);
      this.idleTimer = null;
    }

    const all = [...this.sessions.values()];
    for (const session of all) {
      if (session.status === "active") this.beginClose(session);
    }
    await Promise.all(all.map((session) => session.closePromise ?? Promise.resolve()));
    this.sessions.clear();
  }

  get activeCount(): number {
    return this.sessions.size;
  }

  get totalCreated(): number {
    return this.totalSessionsCreated;
  }
}
