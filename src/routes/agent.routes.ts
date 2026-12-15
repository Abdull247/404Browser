import type { FastifyInstance } from "fastify";
import type { AgentToolRegistry } from "../agent/tool-registry.js";
import { requireApiClient } from "../middleware/authentication.js";
import { agentExecuteSchema } from "../schemas/agent.schema.js";

export interface AgentRoutesDeps {
  toolRegistry: AgentToolRegistry;
}

export function registerAgentRoutes(app: FastifyInstance, deps: AgentRoutesDeps): void {
  app.get("/agent/tools", async () => {
    return { success: true, data: { tools: deps.toolRegistry.listTools() } };
  });

  app.post("/agent/execute", async (request) => {
    const client = requireApiClient(request);
    const body = agentExecuteSchema.parse(request.body ?? {});
    const result = await deps.toolRegistry.execute(client.id, {
      sessionId: body.sessionId,
      tool: body.tool,
      arguments: body.arguments,
    });
    return { success: true, tool: body.tool, result };
  });
}
