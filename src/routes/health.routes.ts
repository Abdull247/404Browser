import type { FastifyInstance } from "fastify";
import type { BrowserManager } from "../browser/browser-manager.js";

export interface HealthRoutesDeps {
  browserManager: BrowserManager;
  startedAt: number;
}

export function registerHealthRoutes(app: FastifyInstance, deps: HealthRoutesDeps): void {
  app.get("/health", async (_request, reply) => {
    const browser = deps.browserManager.status;
    const connected = browser === "connected";
    return reply
      .code(connected ? 200 : 503)
      .header("Cache-Control", "no-store")
      .send({
        status: connected ? "ok" : "degraded",
        service: "404Browser",
        browser,
        uptime: Math.floor((Date.now() - deps.startedAt) / 1000),
      });
  });
}
