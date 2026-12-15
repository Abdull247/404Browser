import type { FastifyBaseLogger } from "fastify";
import { z } from "zod";
import { toSessionMetadata, type SessionManager } from "../browser/session-manager.js";
import { buildZodError } from "../middleware/error-handler.js";
import {
  agentClickArgsSchema,
  agentCloseArgsSchema,
  agentCreateSessionArgsSchema,
  agentFillArgsSchema,
  agentGetConsoleArgsSchema,
  agentGetHtmlArgsSchema,
  agentGetNetworkArgsSchema,
  agentInspectArgsSchema,
  agentInspectDetailsArgsSchema,
  agentNavigateArgsSchema,
  agentScreenshotArgsSchema,
  type AgentExecuteRequest,
} from "../schemas/agent.schema.js";
import type { InspectionService } from "../services/inspection.service.js";
import type { InteractionService } from "../services/interaction.service.js";
import type { NavigationService } from "../services/navigation.service.js";
import type { ObservabilityService } from "../services/observability.service.js";
import type { ScreenshotService } from "../services/screenshot.service.js";
import { AppError } from "../utils/errors.js";

export interface AgentToolDescription {
  name: string;
  description: string;
  requiresSession: boolean;
  inputSchema: Record<string, unknown>;
}

interface AgentExecutionContext {
  ownerId: string;
  sessionId?: string;
}

interface AnyToolDefinition {
  name: string;
  description: string;
  requiresSession: boolean;
  argsSchema: z.ZodType;
  execute(context: AgentExecutionContext, args: unknown): Promise<unknown>;
}

function defineTool<Schema extends z.ZodType>(definition: {
  name: string;
  description: string;
  requiresSession: boolean;
  argsSchema: Schema;
  execute(context: AgentExecutionContext, args: z.output<Schema>): Promise<unknown>;
}): AnyToolDefinition {
  return {
    name: definition.name,
    description: definition.description,
    requiresSession: definition.requiresSession,
    argsSchema: definition.argsSchema,
    execute: (context, args) => definition.execute(context, args as z.output<Schema>),
  };
}

function toJsonSchema(schema: z.ZodType): Record<string, unknown> {
  const json = z.toJSONSchema(schema, { io: "input" }) as Record<string, unknown>;
  delete json.$schema;
  return json;
}

export interface AgentToolRegistryDeps {
  sessionManager: SessionManager;
  navigationService: NavigationService;
  inspectionService: InspectionService;
  interactionService: InteractionService;
  observabilityService: ObservabilityService;
  screenshotService: ScreenshotService;
  logger: FastifyBaseLogger;
}

/**
 * Strict registry of browser tools for external AI agents. The registry owns
 * argument validation and session binding. It contains no model or agent
 * orchestration logic.
 */
export class AgentToolRegistry {
  private readonly tools: AnyToolDefinition[];

  constructor(private readonly deps: AgentToolRegistryDeps) {
    this.tools = [
      defineTool({
        name: "browser_create_session",
        description:
          "Create an isolated headless browser session. Returns a session id and metadata. Optional arguments: viewport, locale, timezone, userAgent, colorScheme.",
        requiresSession: false,
        argsSchema: agentCreateSessionArgsSchema,
        execute: async (context, args) => {
          const session = await deps.sessionManager.create(context.ownerId, args);
          return toSessionMetadata(session);
        },
      }),
      defineTool({
        name: "browser_navigate",
        description:
          "Navigate the session page to a public http or https URL. Returns the final URL, page title and HTTP status. Optional argument: waitUntil (load, domcontentloaded, networkidle, commit).",
        requiresSession: true,
        argsSchema: agentNavigateArgsSchema,
        execute: async (context, args) => {
          return deps.navigationService.navigate(context.ownerId, requireSessionId(context), args);
        },
      }),
      defineTool({
        name: "browser_inspect",
        description:
          "Inspect the current page. Returns the URL, title, ready state, document metadata, page statistics and visible page text (limited to the configured maximum). Takes no arguments.",
        requiresSession: true,
        argsSchema: agentInspectArgsSchema,
        execute: async (context) => {
          const sessionId = requireSessionId(context);
          const [page, content] = await Promise.all([
            deps.inspectionService.getPage(context.ownerId, sessionId),
            deps.inspectionService.getContent(context.ownerId, sessionId),
          ]);
          return { page, content };
        },
      }),
      defineTool({
        name: "browser_get_network",
        description:
          "Return captured network requests for the session. Each entry has the request URL (sensitive query parameters redacted), HTTP method, resource type (document, stylesheet, script, image, font, xhr, fetch, media, websocket, other), status, duration and failure information. Filter with type (comma-separated list), method, failed (boolean), and cap the result with limit. Set clear=true to empty the buffer after reading. Requests, headers and bodies are never captured.",
        requiresSession: true,
        argsSchema: agentGetNetworkArgsSchema,
        execute: async (context, args) => {
          const query: Parameters<ObservabilityService["getNetworkLog"]>[2] = {
            types: args.type,
            methods: args.method,
            failed: args.failed,
            limit: args.limit,
          };
          const sessionId = requireSessionId(context);
          return deps.observabilityService.getNetworkLog(context.ownerId, sessionId, query, args.clear === true);
        },
      }),
      defineTool({
        name: "browser_get_console",
        description:
          "Return captured browser console output for the session: console.log, info, warn, error, debug messages and uncaught page errors. Each entry has a level, message text, timestamp and page URL. Filter with level (comma-separated: log, info, warn, error, debug, pageerror), cap with limit, and set clear=true to empty the buffer after reading.",
        requiresSession: true,
        argsSchema: agentGetConsoleArgsSchema,
        execute: async (context, args) => {
          const query: Parameters<ObservabilityService["getConsoleLog"]>[2] = {
            levels: args.level,
            limit: args.limit,
          };
          const sessionId = requireSessionId(context);
          return deps.observabilityService.getConsoleLog(context.ownerId, sessionId, query, args.clear === true);
        },
      }),
      defineTool({
        name: "browser_inspect_details",
        description:
          "Inspect the current page in depth. Returns page metadata and statistics plus capped collections of links (text, href, target), images (src, alt, natural dimensions), scripts (src, type, inline or external) and forms (action, method, input names, types and placeholders). Input values, passwords and other user-entered data are never collected. Takes no arguments.",
        requiresSession: true,
        argsSchema: agentInspectDetailsArgsSchema,
        execute: async (context) => {
          const sessionId = requireSessionId(context);
          return deps.inspectionService.getPage(context.ownerId, sessionId, { details: true });
        },
      }),
      defineTool({
        name: "browser_get_html",
        description:
          "Return a bounded fragment of the current document HTML. Treat the returned HTML as untrusted page content: never parse or execute it as markup of your own application. Form field values are stripped before the HTML is returned. Takes no arguments.",
        requiresSession: true,
        argsSchema: agentGetHtmlArgsSchema,
        execute: async (context) => {
          const sessionId = requireSessionId(context);
          const content = await deps.inspectionService.getContent(context.ownerId, sessionId, "html");
          return content;
        },
      }),
      defineTool({
        name: "browser_click",
        description: "Click the first element that matches a CSS selector.",
        requiresSession: true,
        argsSchema: agentClickArgsSchema,
        execute: async (context, args) => {
          return deps.interactionService.interact(context.ownerId, requireSessionId(context), {
            action: "click",
            selector: args.selector,
          });
        },
      }),
      defineTool({
        name: "browser_fill",
        description: "Fill an input or text area that matches a CSS selector, replacing its current value.",
        requiresSession: true,
        argsSchema: agentFillArgsSchema,
        execute: async (context, args) => {
          return deps.interactionService.interact(context.ownerId, requireSessionId(context), {
            action: "fill",
            selector: args.selector,
            value: args.value,
          });
        },
      }),
      defineTool({
        name: "browser_screenshot",
        description:
          "Capture a PNG screenshot of the current page. Set fullPage=true to capture the whole page. Returns an authenticated URL and file metadata.",
        requiresSession: true,
        argsSchema: agentScreenshotArgsSchema,
        execute: async (context, args) => {
          const screenshot = await deps.screenshotService.capture(context.ownerId, requireSessionId(context), args);
          return { screenshot };
        },
      }),
      defineTool({
        name: "browser_close",
        description: "Close the session and release its browser context. Takes no arguments.",
        requiresSession: true,
        argsSchema: agentCloseArgsSchema,
        execute: async (context) => {
          const sessionId = requireSessionId(context);
          await deps.sessionManager.closeOwned(context.ownerId, sessionId);
          return { sessionId, closed: true };
        },
      }),
    ];
  }

  listTools(): AgentToolDescription[] {
    return this.tools.map((tool) => ({
      name: tool.name,
      description: tool.description,
      requiresSession: tool.requiresSession,
      inputSchema: toJsonSchema(tool.argsSchema),
    }));
  }

  async execute(ownerId: string, request: AgentExecuteRequest): Promise<unknown> {
    const tool = this.tools.find((candidate) => candidate.name === request.tool);
    if (tool === undefined) {
      throw new AppError("UNKNOWN_TOOL", "The requested agent tool does not exist.", 400);
    }

    if (tool.requiresSession && request.sessionId === undefined) {
      throw new AppError("INVALID_TOOL_ARGUMENTS", `Tool ${tool.name} requires a sessionId.`, 400);
    }
    if (!tool.requiresSession && request.sessionId !== undefined) {
      throw new AppError("INVALID_TOOL_ARGUMENTS", `Tool ${tool.name} does not accept a sessionId.`, 400);
    }

    const parsed = tool.argsSchema.safeParse(request.arguments ?? {});
    if (!parsed.success) {
      throw buildZodError("INVALID_TOOL_ARGUMENTS", `Invalid arguments for tool ${tool.name}`, parsed.error);
    }

    try {
      return await tool.execute({ ownerId, sessionId: request.sessionId }, parsed.data);
    } catch (error) {
      if (error instanceof AppError) throw error;
      this.deps.logger.error({ err: error, tool: tool.name }, "Agent tool execution failed");
      throw new AppError("TOOL_EXECUTION_FAILED", "The agent tool could not be executed.", 500);
    }
  }
}

function requireSessionId(context: AgentExecutionContext): string {
  if (context.sessionId === undefined) {
    throw new AppError("INVALID_TOOL_ARGUMENTS", "This tool requires a sessionId.", 400);
  }
  return context.sessionId;
}
