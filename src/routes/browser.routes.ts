import type { FastifyInstance } from "fastify";
import type { BrowserManager } from "../browser/browser-manager.js";
import type { SessionManager } from "../browser/session-manager.js";
import type { AppConfig } from "../config/env.js";
import { requireApiClient } from "../middleware/authentication.js";
import { interactionSchema, navigateSchema, screenshotSchema } from "../schemas/browser.schema.js";
import type { InspectionService } from "../services/inspection.service.js";
import type { InteractionService } from "../services/interaction.service.js";
import type { NavigationService } from "../services/navigation.service.js";
import type { ScreenshotService } from "../services/screenshot.service.js";

export interface BrowserRoutesDeps {
  config: AppConfig;
  browserManager: BrowserManager;
  sessionManager: SessionManager;
  navigationService: NavigationService;
  inspectionService: InspectionService;
  interactionService: InteractionService;
  screenshotService: ScreenshotService;
  startedAt: number;
}

interface SessionParams {
  id: string;
}

interface ScreenshotParams {
  filename: string;
}

export function registerBrowserRoutes(app: FastifyInstance, deps: BrowserRoutesDeps): void {
  app.get("/metrics", async () => {
    return {
      success: true,
      data: {
        activeSessions: deps.sessionManager.activeCount,
        maxSessions: deps.config.maxSessions,
        browser: deps.browserManager.status,
        uptime: Math.floor((Date.now() - deps.startedAt) / 1000),
        totalSessionsCreated: deps.sessionManager.totalCreated,
      },
    };
  });

  app.post<{ Params: SessionParams }>("/sessions/:id/navigate", async (request) => {
    const client = requireApiClient(request);
    const body = navigateSchema.parse(request.body ?? {});
    const result = await deps.navigationService.navigate(client.id, request.params.id, body);
    return { success: true, ...result };
  });

  app.get<{ Params: SessionParams }>("/sessions/:id/page", async (request) => {
    const client = requireApiClient(request);
    const page = await deps.inspectionService.getPage(client.id, request.params.id);
    return { success: true, data: page };
  });

  app.get<{ Params: SessionParams }>("/sessions/:id/content", async (request) => {
    const client = requireApiClient(request);
    const content = await deps.inspectionService.getContent(client.id, request.params.id);
    return { success: true, data: content };
  });

  app.post<{ Params: SessionParams }>("/sessions/:id/interact", async (request) => {
    const client = requireApiClient(request);
    const body = interactionSchema.parse(request.body ?? {});
    const result = await deps.interactionService.interact(client.id, request.params.id, body);
    return { success: true, data: result };
  });

  app.post<{ Params: SessionParams }>("/sessions/:id/screenshot", async (request, reply) => {
    const client = requireApiClient(request);
    const body = screenshotSchema.parse(request.body ?? {});
    const screenshot = await deps.screenshotService.capture(client.id, request.params.id, body);
    return reply.code(201).send({ success: true, data: { screenshot } });
  });

  app.get<{ Params: ScreenshotParams }>("/screenshots/:filename", async (request, reply) => {
    const client = requireApiClient(request);
    const image = await deps.screenshotService.getScreenshot(client.id, request.params.filename);
    return reply
      .type("image/png")
      .header("X-Content-Type-Options", "nosniff")
      .header("Content-Disposition", `inline; filename="${request.params.filename}"`)
      .send(image);
  });
}
