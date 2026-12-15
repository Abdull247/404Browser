import { EventEmitter } from "node:events";
import type { FastifyBaseLogger } from "fastify";
import { chromium, type Browser } from "playwright";
import type { AppConfig } from "../config/env.js";
import { AppError, errors } from "../utils/errors.js";
import type { BrowserConnectionStatus } from "./browser-types.js";

const INITIAL_RESTART_DELAY_MS = 1_000;
const MAX_RESTART_DELAY_MS = 30_000;

type InternalState = "stopped" | "starting" | "connected" | "disconnected";

/**
 * Owns the single shared Chromium process. Sessions create isolated contexts
 * on this browser. If Chromium disconnects unexpectedly, the manager emits
 * "disconnected" and restarts it with backoff.
 */
export class BrowserManager extends EventEmitter {
  private browser: Browser | null = null;
  private state: InternalState = "stopped";
  private running = false;
  private launchPromise: Promise<Browser> | null = null;
  private restartTimer: NodeJS.Timeout | null = null;
  private restartDelayMs = INITIAL_RESTART_DELAY_MS;

  constructor(
    private readonly config: AppConfig,
    private readonly proxyAddress: string,
    private readonly logger: FastifyBaseLogger,
  ) {
    super();
  }

  get status(): BrowserConnectionStatus {
    if (this.browser?.isConnected() === true && this.state === "connected") return "connected";
    if (this.state === "starting") return "starting";
    return "disconnected";
  }

  isConnected(): boolean {
    return this.status === "connected";
  }

  async start(): Promise<void> {
    if (this.running) return;
    this.running = true;
    await this.ensureBrowser();
  }

  /**
   * Return a connected browser, launching or waiting for a restart if needed.
   */
  async ensureBrowser(): Promise<Browser> {
    if (this.browser?.isConnected() === true && this.state === "connected" && this.launchPromise === null) {
      return this.browser;
    }
    if (!this.running) {
      throw errors.browserUnavailable("The browser is shutting down.");
    }
    if (this.launchPromise !== null) {
      return this.launchPromise;
    }

    this.launchPromise = this.launchBrowser();
    try {
      return await this.launchPromise;
    } finally {
      this.launchPromise = null;
    }
  }

  private launchArguments(): string[] {
    const args = [
      "--disable-dev-shm-usage",
      `--proxy-server=http://${this.proxyAddress}`,
      // Do not bypass the proxy for loopback. Loopback destinations stay blocked
      // in production and are validated by the same guard in tests.
      "--proxy-bypass-list=<-loopback>",
    ];
    return args;
  }

  private async launchBrowser(): Promise<Browser> {
    if (this.restartTimer !== null) {
      clearTimeout(this.restartTimer);
      this.restartTimer = null;
    }

    this.state = "starting";
    try {
      // Playwright uses --remote-debugging-pipe, so no CDP port is opened.
      const browser = await chromium.launch({
        headless: true,
        // Playwright disables the Chromium sandbox by default. Keep it enabled
        // unless the operator explicitly opts out for an incompatible host.
        chromiumSandbox: !this.config.chromiumNoSandbox,
        args: this.launchArguments(),
        timeout: 30_000,
      });

      if (!this.running) {
        await browser.close().catch(() => undefined);
        this.state = "stopped";
        throw errors.browserUnavailable("The browser is shutting down.");
      }

      this.browser = browser;
      this.state = "connected";
      this.restartDelayMs = INITIAL_RESTART_DELAY_MS;
      browser.on("disconnected", () => this.handleDisconnected(browser));

      this.logger.info({ chromium: browser.version() }, "Chromium browser connected");
      this.emit("connected");
      return browser;
    } catch (error) {
      if (this.state !== "stopped") this.state = "disconnected";
      this.browser = null;

      if (this.running) this.scheduleRestart();

      if (error instanceof AppError) throw error;
      this.logger.error({ err: error }, "Chromium launch failed");
      throw errors.browserUnavailable("Chromium could not be started.");
    }
  }

  private handleDisconnected(browser: Browser): void {
    if (this.browser !== browser) return;

    this.browser = null;
    if (!this.running || this.state === "stopped") {
      this.state = "stopped";
      return;
    }

    this.state = "disconnected";
    this.logger.warn("Chromium disconnected unexpectedly; invalidating sessions and restarting");
    this.emit("disconnected");
    this.scheduleRestart();
  }

  private scheduleRestart(): void {
    if (!this.running || this.restartTimer !== null) return;

    const delay = this.restartDelayMs;
    this.restartDelayMs = Math.min(this.restartDelayMs * 2, MAX_RESTART_DELAY_MS);

    this.restartTimer = setTimeout(() => {
      this.restartTimer = null;
      if (!this.running) return;
      void this.ensureBrowser().catch((error: unknown) => {
        this.logger.error({ err: error }, "Chromium restart attempt failed");
      });
    }, delay);
    this.restartTimer.unref();
  }

  async stop(): Promise<void> {
    this.running = false;
    if (this.restartTimer !== null) {
      clearTimeout(this.restartTimer);
      this.restartTimer = null;
    }

    const pendingLaunch = this.launchPromise;
    if (pendingLaunch !== null) {
      await pendingLaunch.catch(() => undefined);
    }

    const browser = this.browser;
    this.browser = null;
    this.state = "stopped";

    if (browser !== null) {
      try {
        await browser.close();
      } catch (error) {
        this.logger.warn({ err: error }, "Chromium did not close cleanly");
      }
    }
  }

  /**
   * Close the current browser to exercise the unexpected-disconnect path in
   * tests. The manager treats it as a crash and restarts Chromium.
   */
  async simulateDisconnectForTests(): Promise<void> {
    const browser = this.browser;
    if (browser !== null) {
      await browser.close();
    }
  }
}
