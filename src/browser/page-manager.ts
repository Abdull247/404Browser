import type { FastifyBaseLogger } from "fastify";
import type { Browser, BrowserContext, BrowserContextOptions, Page } from "playwright";
import type { AppConfig } from "../config/env.js";
import { AppError } from "../utils/errors.js";
import type { NetworkGuard } from "../utils/network-security.js";
import type { CreateSessionInput, ViewportSize } from "./browser-types.js";
import { createSessionRecorder, type SessionRecorder } from "./observability.js";

export const DEFAULT_VIEWPORT: ViewportSize = { width: 1280, height: 720 };
export const DEFAULT_LOCALE = "en-US";
export const DEFAULT_TIMEZONE = "UTC";
export const DEFAULT_COLOR_SCHEME = "light";

export interface PageBundle {
  context: BrowserContext;
  page: Page;
  /** Shared array that receives URLs blocked by the request interceptor. */
  blockedRequests: string[];
  /** Passive per-session network and console recorders. */
  recorder: SessionRecorder;
}

/**
 * Creates the isolated context/page pair for a session and installs request
 * interception. The egress proxy is the authoritative network guard; route
 * interception adds scheme checks and gives precise error reporting for
 * blocked navigations and redirects.
 */
export class PageManager {
  constructor(
    private readonly guard: NetworkGuard,
    private readonly config: AppConfig,
    private readonly logger: FastifyBaseLogger,
  ) {}

  async createPage(browser: Browser, sessionId: string, input: CreateSessionInput): Promise<PageBundle> {
    const contextOptions: BrowserContextOptions = {
      viewport: input.viewport ?? DEFAULT_VIEWPORT,
      locale: input.locale ?? DEFAULT_LOCALE,
      timezoneId: input.timezone ?? DEFAULT_TIMEZONE,
      colorScheme: input.colorScheme ?? DEFAULT_COLOR_SCHEME,
      acceptDownloads: false,
    };
    if (input.userAgent !== undefined) {
      contextOptions.userAgent = input.userAgent;
    }

    const context = await browser.newContext(contextOptions);

    try {
      const page = await context.newPage();
      page.setDefaultTimeout(this.config.actionTimeoutMs);
      page.setDefaultNavigationTimeout(this.config.navigationTimeoutMs);

      const blockedRequests: string[] = [];

      await context.route("**/*", async (route) => {
        const request = route.request();
        const requestUrl = request.url();

        let parsed: URL | undefined;
        try {
          parsed = new URL(requestUrl);
        } catch {
          parsed = undefined;
        }

        const scheme = parsed?.protocol;
        if (scheme === "data:" || scheme === "blob:" || scheme === "about:") {
          await route.continue().catch(() => undefined);
          return;
        }

        try {
          await this.guard.assertUrlAllowed(requestUrl);
          await route.continue().catch(() => undefined);
        } catch (error) {
          blockedRequests.push(requestUrl);
          this.logger.warn(
            {
              sessionId,
              host: parsed?.host ?? "invalid",
              reason: error instanceof AppError ? error.code : "REQUEST_BLOCKED",
            },
            "Blocked browser request",
          );
          await route.abort("blockedbyclient").catch(() => undefined);
        }
      });

      // V1 tracks one page per session. Close popups so they cannot consume
      // resources outside the session page.
      context.on("page", (newPage) => {
        if (newPage !== page) {
          this.logger.debug({ sessionId }, "Closing popup page opened by session");
          void newPage.close().catch(() => undefined);
        }
      });

      // Unexpected dialogs (alert, confirm, prompt) are dismissed automatically
      // so they cannot freeze the session.
      page.on("dialog", (dialog) => {
        void dialog.dismiss().catch(() => undefined);
      });

      page.on("crash", () => {
        this.logger.warn({ sessionId }, "Browser page crashed");
      });

      // Observability listeners are passive: they observe Playwright events
      // and never alter request handling. The SSRF route interceptor above
      // stays the single authority for what leaves the browser.
      const recorder = createSessionRecorder(
        page,
        input,
        this.config.networkEventBufferCapacity,
        this.config.consoleEventBufferCapacity,
      );

      return { context, page, blockedRequests, recorder };
    } catch (error) {
      // Do not leak a partially configured context if page setup fails.
      await context.close().catch(() => undefined);
      throw error;
    }
  }
}
