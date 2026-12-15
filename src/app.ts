import Fastify, { type FastifyInstance, type FastifyServerOptions } from "fastify";
import { AgentToolRegistry } from "./agent/tool-registry.js";
import { BrowserManager } from "./browser/browser-manager.js";
import { EgressProxy } from "./browser/egress-proxy.js";
import { PageManager } from "./browser/page-manager.js";
import { SessionManager } from "./browser/session-manager.js";
import type { AppConfig } from "./config/env.js";
import { createAuthenticationHook } from "./middleware/authentication.js";
import { registerErrorHandler } from "./middleware/error-handler.js";
import { createRateLimitHook } from "./middleware/rate-limit.js";
import { registerAgentRoutes } from "./routes/agent.routes.js";
import { registerBrowserRoutes } from "./routes/browser.routes.js";
import { registerHealthRoutes } from "./routes/health.routes.js";
import { registerSessionRoutes } from "./routes/session.routes.js";
import { InspectionService } from "./services/inspection.service.js";
import { InteractionService } from "./services/interaction.service.js";
import { NavigationService } from "./services/navigation.service.js";
import { ObservabilityService } from "./services/observability.service.js";
import { ScreenshotService } from "./services/screenshot.service.js";
import { NetworkGuard, type NetworkGuardOptions } from "./utils/network-security.js";

export interface CreateAppOptions {
  config: AppConfig;
  /** Pass false in tests to disable request logging. */
  logger?: FastifyServerOptions["logger"];
  /** Test-only override. Production always uses the default SSRF guard. */
  network?: NetworkGuardOptions;
}

export interface AppInstance {
  app: FastifyInstance;
  browserManager: BrowserManager;
  sessionManager: SessionManager;
  screenshotService: ScreenshotService;
  proxy: EgressProxy;
  networkGuard: NetworkGuard;
}

const BODY_LIMIT_BYTES = 64 * 1024;

/**
 * Build the complete application, start the egress proxy and Chromium, and
 * register cleanup in Fastify's onClose hook. The caller only needs to call
 * app.listen() (or app.inject() in tests) and app.close().
 */
export async function createApp(options: CreateAppOptions): Promise<AppInstance> {
  const { config } = options;
  const app = Fastify({
    logger: options.logger ?? {
      level: config.logLevel,
      redact: {
        paths: ["req.headers.authorization", "req.headers.cookie", 'res.headers["set-cookie"]'],
        censor: "[redacted]",
      },
    },
    bodyLimit: BODY_LIMIT_BYTES,
    trustProxy: config.trustProxy,
  });

  const startedAt = Date.now();
  const networkGuard = new NetworkGuard(options.network);
  const proxy = new EgressProxy(networkGuard, app.log);

  await proxy.start();

  let browserManager: BrowserManager | undefined;
  let sessionManager: SessionManager | undefined;
  let screenshotService: ScreenshotService | undefined;

  try {
    const activeBrowserManager = new BrowserManager(config, proxy.address, app.log);
    browserManager = activeBrowserManager;
    const pageManager = new PageManager(networkGuard, config, app.log);
    const activeSessionManager = new SessionManager(config, activeBrowserManager, pageManager, app.log);
    sessionManager = activeSessionManager;
    const activeScreenshotService = new ScreenshotService(config, activeSessionManager, app.log);
    screenshotService = activeScreenshotService;
    await activeScreenshotService.init();

    const navigationService = new NavigationService(activeSessionManager, networkGuard, config, app.log);
    const inspectionService = new InspectionService(activeSessionManager, config);
    const interactionService = new InteractionService(activeSessionManager, config.actionTimeoutMs, app.log);
    const observabilityService = new ObservabilityService(activeSessionManager, config);
    const toolRegistry = new AgentToolRegistry({
      sessionManager: activeSessionManager,
      navigationService,
      inspectionService,
      interactionService,
      observabilityService,
      screenshotService: activeScreenshotService,
      logger: app.log,
    });

    registerErrorHandler(app);
    registerHealthRoutes(app, { browserManager: activeBrowserManager, startedAt });

    const authenticate = createAuthenticationHook(config);
    const rateLimit = createRateLimitHook(config);

    await app.register(
      async (v1) => {
        v1.addHook("onRequest", rateLimit);
        v1.addHook("preHandler", authenticate);
        v1.addHook("onSend", async (_request, reply, payload) => {
          reply.header("Cache-Control", "no-store");
          reply.header("X-Content-Type-Options", "nosniff");
          return payload;
        });

        registerSessionRoutes(v1, { sessionManager: activeSessionManager });
        registerBrowserRoutes(v1, {
          config,
          browserManager: activeBrowserManager,
          sessionManager: activeSessionManager,
          navigationService,
          inspectionService,
          interactionService,
          observabilityService,
          screenshotService: activeScreenshotService,
          startedAt,
        });
        registerAgentRoutes(v1, { toolRegistry });
      },
      { prefix: "/v1" },
    );

    await activeBrowserManager.start();
    activeSessionManager.startIdleCleanup();
    activeScreenshotService.startCleanupTimer();

    let closed = false;

    app.addHook("onClose", async () => {
      if (closed) return;
      closed = true;

      activeScreenshotService.stopCleanupTimer();
      try {
        await activeSessionManager.closeAll();
      } catch (error) {
        app.log.warn({ err: error }, "Session cleanup failed during shutdown");
      }
      try {
        await activeBrowserManager.stop();
      } catch (error) {
        app.log.warn({ err: error }, "Browser shutdown failed");
      }
      try {
        await proxy.stop();
      } catch (error) {
        app.log.warn({ err: error }, "Egress proxy shutdown failed");
      }
    });

    // Resolve ready-time plugin errors inside createApp so startup failures
    // can clean up Chromium and the proxy before they propagate.
    await app.ready();

    return {
      app,
      browserManager: activeBrowserManager,
      sessionManager: activeSessionManager,
      screenshotService: activeScreenshotService,
      proxy,
      networkGuard,
    };
  } catch (error) {
    screenshotService?.stopCleanupTimer();
    if (sessionManager !== undefined) {
      await sessionManager.closeAll().catch(() => undefined);
    }
    if (browserManager !== undefined) {
      await browserManager.stop().catch(() => undefined);
    }
    await proxy.stop().catch(() => undefined);
    throw error;
  }
}
