import { existsSync } from "node:fs";
import path from "node:path";
import { createApp } from "./app.js";
import { ConfigError, loadConfig, type AppConfig } from "./config/env.js";
import { errorMessage } from "./services/playwright-error.js";

function loadLocalEnvFile(): void {
  const envFile = path.resolve(process.cwd(), ".env");
  if (existsSync(envFile)) {
    // Node.js 20.12+ built-in loader. Existing process environment variables
    // keep precedence over values in .env.
    process.loadEnvFile(envFile);
  }
}

async function main(): Promise<void> {
  loadLocalEnvFile();

  let config: AppConfig;
  try {
    config = loadConfig(process.env);
  } catch (error) {
    if (error instanceof ConfigError) {
      console.error(error.message);
    } else {
      console.error(`Could not load configuration: ${errorMessage(error)}`);
    }
    process.exitCode = 1;
    return;
  }

  const instance = await createApp({ config });
  const { app } = instance;

  let shuttingDown = false;
  const shutdown = async (signal: string, exitCode = 0): Promise<void> => {
    if (shuttingDown) return;
    shuttingDown = true;
    app.log.info({ signal }, "Shutting down 404Browser");
    try {
      await app.close();
      process.exit(exitCode);
    } catch (error) {
      app.log.error({ err: error }, "Error during shutdown");
      process.exit(1);
    }
  };

  process.once("SIGTERM", () => void shutdown("SIGTERM"));
  process.once("SIGINT", () => void shutdown("SIGINT"));
  process.on("unhandledRejection", (reason) => {
    app.log.error({ err: reason }, "Unhandled promise rejection");
    void shutdown("unhandledRejection", 1);
  });
  process.on("uncaughtException", (error) => {
    app.log.error({ err: error }, "Uncaught exception");
    void shutdown("uncaughtException", 1);
  });

  try {
    await app.listen({ host: config.host, port: config.port });
    app.log.info({ host: config.host, port: config.port }, "404Browser is ready");
  } catch (error) {
    app.log.error({ err: error }, "404Browser failed to start listening");
    await app.close().catch(() => undefined);
    process.exit(1);
  }
}

main().catch((error: unknown) => {
  console.error(`404Browser failed to start: ${errorMessage(error)}`);
  process.exit(1);
});
