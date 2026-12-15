import type { FastifyInstance } from "fastify";
import { toSessionMetadata, type SessionManager } from "../browser/session-manager.js";
import { requireApiClient } from "../middleware/authentication.js";
import { createSessionSchema } from "../schemas/session.schema.js";

export interface SessionRoutesDeps {
  sessionManager: SessionManager;
}

interface SessionParams {
  id: string;
}

export function registerSessionRoutes(app: FastifyInstance, deps: SessionRoutesDeps): void {
  app.post("/sessions", async (request, reply) => {
    const client = requireApiClient(request);
    const body = createSessionSchema.parse(request.body ?? {});
    const session = await deps.sessionManager.create(client.id, body);
    return reply.code(201).send({ success: true, session: toSessionMetadata(session) });
  });

  app.get("/sessions", async (request) => {
    const client = requireApiClient(request);
    const sessions = deps.sessionManager.list(client.id).map(toSessionMetadata);
    return { success: true, data: { sessions, count: sessions.length } };
  });

  app.get<{ Params: SessionParams }>("/sessions/:id", async (request) => {
    const client = requireApiClient(request);
    const session = deps.sessionManager.getOwned(client.id, request.params.id);
    return { success: true, data: { session: toSessionMetadata(session) } };
  });

  app.delete<{ Params: SessionParams }>("/sessions/:id", async (request) => {
    const client = requireApiClient(request);
    await deps.sessionManager.closeOwned(client.id, request.params.id);
    return { success: true, data: { id: request.params.id, closed: true } };
  });
}
