import type { FastifyBaseLogger } from "fastify";
import type { Response } from "playwright";
import type { SessionManager } from "../browser/session-manager.js";
import type { NavigationWaitUntil } from "../browser/browser-types.js";
import type { AppConfig } from "../config/env.js";
import { AppError, errors } from "../utils/errors.js";
import type { NetworkGuard } from "../utils/network-security.js";
import { errorMessage, isPlaywrightTimeout, isTargetClosedError } from "./playwright-error.js";

export interface NavigateInput {
  url: string;
  waitUntil?: NavigationWaitUntil;
  settleMs?: number;
}

export interface NavigationResult {
  url: string;
  title: string;
  status: number;
}

export class NavigationService {
  constructor(
    private readonly sessions: SessionManager,
    private readonly guard: NetworkGuard,
    private readonly config: AppConfig,
    private readonly logger: FastifyBaseLogger,
  ) {}

  async navigate(ownerId: string, sessionId: string, input: NavigateInput): Promise<NavigationResult> {
    const session = this.sessions.getActiveOwned(ownerId, sessionId);
    this.sessions.touch(session.id);
    session.blockedRequests.length = 0;

    let initialUrl: URL;
    try {
      initialUrl = new URL(input.url);
    } catch {
      throw errors.invalidUrl();
    }

    if (initialUrl.protocol !== "http:" && initialUrl.protocol !== "https:") {
      throw errors.destinationBlocked("Only http and https URLs are allowed.");
    }
    if (initialUrl.username.length > 0 || initialUrl.password.length > 0) {
      throw errors.destinationBlocked("URLs with embedded credentials are not allowed.");
    }

    try {
      await this.guard.assertUrlAllowed(initialUrl);
    } catch (error) {
      if (error instanceof AppError) throw error;
      throw errors.destinationBlocked();
    }

    if ((input.settleMs ?? 0) > this.config.maxSettleMs) {
      throw errors.invalidRequest(`settleMs must not exceed ${this.config.maxSettleMs} ms.`);
    }

    const timeout = this.config.navigationTimeoutMs;
    let response: Response | null;

    try {
      response = await session.page.goto(initialUrl.href, {
        waitUntil: input.waitUntil ?? "domcontentloaded",
        timeout,
      });
    } catch (error) {
      this.logger.debug({ sessionId: session.id, host: initialUrl.host }, "Navigation attempt failed");
      throw this.translateError(error, session.blockedRequests.length > 0);
    }

    // The egress proxy marks its own SSRF rejection responses. This catches the
    // narrow DNS-rebinding window between route validation and connection time.
    const responseHeaders = response?.headers() ?? {};
    if (responseHeaders["x-404browser-blocked"] === "1") {
      throw errors.destinationBlocked("The navigation was blocked because the destination is not allowed.");
    }
    if (responseHeaders["x-404browser-proxy-error"] === "1") {
      throw errors.navigationFailed();
    }

    const finalUrl = session.page.url();
    try {
      await this.guard.assertUrlAllowed(finalUrl);
    } catch (error) {
      await session.page.goto("about:blank", { timeout: 2_000 }).catch(() => undefined);
      if (error instanceof AppError) throw error;
      throw errors.destinationBlocked();
    }

    try {
      if ((input.settleMs ?? 0) > 0) {
        // A bounded settle window after the navigation condition completes,
        // used for SPA pages that keep loading data. Node timer, not page JS.
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, input.settleMs as number);
          timer.unref();
        });
      }
      const title = (await session.page.title()).slice(0, 512);
      const result: NavigationResult = {
        url: finalUrl,
        title,
        status: response?.status() ?? 0,
      };
      session.blockedRequests.length = 0;
      return result;
    } catch (error) {
      throw this.translateError(error, session.blockedRequests.length > 0);
    }
  }

  private translateError(error: unknown, requestBlocked: boolean): AppError {
    if (error instanceof AppError) return error;

    const message = errorMessage(error);
    if (
      requestBlocked ||
      /ERR_BLOCKED_BY_CLIENT|ERR_UNSAFE_REDIRECT|ERR_UNKNOWN_URL_SCHEME|ERR_INVALID_URL/i.test(message)
    ) {
      return errors.destinationBlocked("The navigation was blocked because the destination is not allowed.");
    }
    if (isTargetClosedError(error)) {
      return errors.browserUnavailable("The browser session is no longer available.");
    }
    if (isPlaywrightTimeout(error)) {
      return new AppError(
        "NAVIGATION_TIMEOUT",
        `Navigation timed out after ${this.config.navigationTimeoutMs} ms.`,
        504,
      );
    }
    return errors.navigationFailed();
  }
}
