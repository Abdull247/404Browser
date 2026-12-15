import type { FastifyInstance } from "fastify";
import type { BrowserManager } from "../browser/browser-manager.js";
import type { SessionManager } from "../browser/session-manager.js";
import type { AppConfig } from "../config/env.js";
import { requireApiClient } from "../middleware/authentication.js";
import { interactionSchema, navigateSchema, screenshotSchema } from "../schemas/browser.schema.js";
import {
  consoleLogQuerySchema,
  contentFormatQuerySchema,
  networkLogQuerySchema,
  pageDetailsQuerySchema,
} from "../schemas/observability.schema.js";
import type { InspectionService } from "../services/inspection.service.js";
import type { InteractionService } from "../services/interaction.service.js";
import type { NavigationService } from "../services/navigation.service.js";
import type { ObservabilityService } from "../services/observability.service.js";
import type { ScreenshotService } from "../services/screenshot.service.js";

export interface BrowserRoutesDeps {
  config: AppConfig;
  browserManager: BrowserManager;
  sessionManager: SessionManager;
  navigationService: NavigationService;
  inspectionService: InspectionService;
  interactionService: InteractionService;
  observabilityService: ObservabilityService;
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
    const details = pageDetailsQuerySchema.parse(request.query ?? {});
    const page = await deps.inspectionService.getPage(client.id, request.params.id, { details: details.details });
    return { success: true, data: page };
  });

  app.get<{ Params: SessionParams }>("/sessions/:id/content", async (request) => {
    const client = requireApiClient(request);
    const format = contentFormatQuerySchema.parse(request.query ?? {});
    const content = await deps.inspectionService.getContent(client.id, request.params.id, format.format);
    return { success: true, data: content };
  });

  app.get<{ Params: SessionParams }>("/sessions/:id/network", async (request) => {
    const client = requireApiClient(request);
    const query = networkLogQuerySchema.parse(request.query ?? {});
    const log = deps.observabilityService.getNetworkLog(
      client.id,
      request.params.id,
      { types: query.type, methods: query.method, statuses: query.status, failed: query.failed, limit: query.limit, since: query.since },
      query.clear === true,
    );
    return { success: true, data: log };
  });

  app.get<{ Params: SessionParams }>("/sessions/:id/console", async (request) => {
    const client = requireApiClient(request);
    const query = consoleLogQuerySchema.parse(request.query ?? {});
    const log = deps.observabilityService.getConsoleLog(
      client.id,
      request.params.id,
      { levels: query.level, limit: query.limit, since: query.since },
      query.clear === true,
    );
    return { success: true, data: log };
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
