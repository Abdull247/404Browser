import { randomUUID } from "node:crypto";
import { mkdir, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import type { FastifyBaseLogger } from "fastify";
import type { Page } from "playwright";
import type { SessionManager } from "../browser/session-manager.js";
import type { AppConfig } from "../config/env.js";
import { AppError, errors } from "../utils/errors.js";
import { errorMessage, isPlaywrightTimeout, isTargetClosedError } from "./playwright-error.js";

const MAX_SCREENSHOT_DIMENSION = 16_384;
const MAX_SCREENSHOT_AREA = 40_000_000;
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const SAFE_FILENAME = /^[A-Za-z0-9_-]+\.png$/;
const MAX_CLEANUP_INTERVAL_MS = 60_000;
const MIN_CLEANUP_INTERVAL_MS = 25;

export interface ScreenshotOptions {
  fullPage?: boolean;
  type?: "png";
}

export interface ScreenshotMetadata {
  url: string;
  filename: string;
  width: number;
  height: number;
  sizeBytes: number;
  fullPage: boolean;
  createdAt: number;
}

interface StoredScreenshot extends ScreenshotMetadata {
  ownerId: string;
  sessionId: string;
}

interface RootScrollbarState {
  value: string;
  priority: string;
}

/**
 * Hide the root scrollbar while capturing a full-page screenshot. Playwright
 * derives the full-page width from the document layout width. A classic
 * scrollbar reduces that width below the viewport, so the PNG width would
 * depend on the host's scrollbar rendering. Restore the original inline style
 * afterwards even when capture fails.
 */
async function hideRootScrollbar(page: Page): Promise<() => Promise<void>> {
  const previous = await page.evaluate((): RootScrollbarState => {
    const root = document.documentElement;
    const value = root.style.getPropertyValue("scrollbar-width");
    const priority = root.style.getPropertyPriority("scrollbar-width");
    root.style.setProperty("scrollbar-width", "none", "important");
    return { value, priority };
  });

  return async (): Promise<void> => {
    await page
      .evaluate((state: RootScrollbarState) => {
        const root = document.documentElement;
        if (state.value === "") {
          root.style.removeProperty("scrollbar-width");
        } else {
          root.style.setProperty("scrollbar-width", state.value, state.priority);
        }
      }, previous)
      .catch(() => undefined);
  };
}

function readPngDimensions(buffer: Buffer): { width: number; height: number } | null {
  if (buffer.length < 24) return null;
  if (!buffer.subarray(0, 8).equals(PNG_SIGNATURE)) return null;
  if (buffer.subarray(12, 16).toString("ascii") !== "IHDR") return null;
  return { width: buffer.readUInt32BE(16), height: buffer.readUInt32BE(20) };
}

/**
 * Captures PNG screenshots into the local screenshot directory and serves them
 * through authenticated, ownership-checked API URLs. Old files are removed by
 * an automatic cleanup timer.
 */
export class ScreenshotService {
  private readonly entries = new Map<string, StoredScreenshot>();
  private cleanupTimer: NodeJS.Timeout | null = null;

  constructor(
    private readonly config: AppConfig,
    private readonly sessions: SessionManager,
    private readonly logger: FastifyBaseLogger,
  ) {}

  async init(): Promise<void> {
    await mkdir(this.config.screenshotDir, { recursive: true, mode: 0o750 });
  }

  async capture(ownerId: string, sessionId: string, options: ScreenshotOptions = {}): Promise<ScreenshotMetadata> {
    const session = this.sessions.getActiveOwned(ownerId, sessionId);
    this.sessions.touch(session.id);
    const fullPage = options.fullPage === true;

    try {
      const restoreScrollbar = fullPage ? await hideRootScrollbar(session.page) : undefined;
      let buffer: Buffer;
      try {
        if (fullPage) {
          const dimensions = await session.page.evaluate(() => {
            const root = document.documentElement;
            const body = document.body;
            return {
              width: Math.max(root.scrollWidth, body?.scrollWidth ?? 0),
              height: Math.max(root.scrollHeight, body?.scrollHeight ?? 0),
            };
          });
          if (
            dimensions.width > MAX_SCREENSHOT_DIMENSION ||
            dimensions.height > MAX_SCREENSHOT_DIMENSION ||
            dimensions.width * dimensions.height > MAX_SCREENSHOT_AREA
          ) {
            throw errors.screenshotTooLarge("The full page is too large to capture safely.");
          }
        }

        buffer = await session.page.screenshot({
          type: "png",
          fullPage,
          caret: "hide",
          timeout: this.config.actionTimeoutMs,
        });
      } finally {
        if (restoreScrollbar !== undefined) await restoreScrollbar();
      }

      if (buffer.length > this.config.screenshotMaxBytes) {
        throw errors.screenshotTooLarge();
      }

      const dimensions = readPngDimensions(buffer) ?? { width: 0, height: 0 };
      const filename = `${session.id}-${randomUUID()}.png`;
      const filePath = path.join(this.config.screenshotDir, filename);

      // "wx" prevents overwriting an existing file. Screenshots may contain
      // private page data, so keep the file readable only by the service user.
      await writeFile(filePath, buffer, { flag: "wx", mode: 0o640 });

      const createdAt = Date.now();
      const stored: StoredScreenshot = {
        url: `/v1/screenshots/${filename}`,
        filename,
        width: dimensions.width,
        height: dimensions.height,
        sizeBytes: buffer.length,
        fullPage,
        createdAt,
        ownerId,
        sessionId,
      };
      this.entries.set(filename, stored);

      return this.toPublicMetadata(stored);
    } catch (error) {
      if (error instanceof AppError) throw error;
      if (isTargetClosedError(error)) {
        throw errors.browserUnavailable("The browser session is no longer available.");
      }
      if (isPlaywrightTimeout(error)) {
        throw new AppError("SCREENSHOT_TIMEOUT", "The screenshot timed out.", 504);
      }
      this.logger.warn({ reason: errorMessage(error).slice(0, 300) }, "Screenshot capture failed");
      throw errors.screenshotFailed();
    }
  }

  async getScreenshot(ownerId: string, filename: string): Promise<Buffer> {
    if (!SAFE_FILENAME.test(filename)) {
      throw errors.screenshotNotFound();
    }

    const entry = this.entries.get(filename);
    if (entry === undefined || entry.ownerId !== ownerId) {
      throw errors.screenshotNotFound();
    }

    try {
      return await readFile(path.join(this.config.screenshotDir, filename));
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ENOENT") {
        this.entries.delete(filename);
        throw errors.screenshotNotFound();
      }
      this.logger.warn({ reason: errorMessage(error).slice(0, 300) }, "Screenshot file could not be read");
      throw errors.screenshotFailed("The screenshot could not be read.");
    }
  }

  private toPublicMetadata(entry: StoredScreenshot): ScreenshotMetadata {
    return {
      url: entry.url,
      filename: entry.filename,
      width: entry.width,
      height: entry.height,
      sizeBytes: entry.sizeBytes,
      fullPage: entry.fullPage,
      createdAt: entry.createdAt,
    };
  }

  /** Remove expired screenshots and orphaned PNG files left by earlier runs. */
  async cleanupExpired(now: number = Date.now()): Promise<number> {
    const directory = this.config.screenshotDir;
    const maxAge = this.config.screenshotMaxAgeMs;
    let removed = 0;

    for (const [filename, entry] of this.entries) {
      if (now - entry.createdAt < maxAge) continue;
      await rm(path.join(directory, filename), { force: true }).catch(() => undefined);
      this.entries.delete(filename);
      removed += 1;
    }

    let names: string[];
    try {
      names = await readdir(directory);
    } catch {
      return removed;
    }

    for (const name of names) {
      if (!name.endsWith(".png") || this.entries.has(name)) continue;
      const filePath = path.join(directory, name);
      try {
        const info = await stat(filePath);
        if (now - info.mtimeMs >= maxAge) {
          await rm(filePath, { force: true });
          removed += 1;
        }
      } catch {
        // The file may have been removed by another cleanup pass.
      }
    }

    return removed;
  }

  startCleanupTimer(): void {
    if (this.cleanupTimer !== null) return;

    const interval = Math.min(
      Math.max(Math.floor(this.config.screenshotMaxAgeMs / 4), MIN_CLEANUP_INTERVAL_MS),
      MAX_CLEANUP_INTERVAL_MS,
    );
    this.cleanupTimer = setInterval(() => {
      void this.cleanupExpired()
        .then((removed) => {
          if (removed > 0) this.logger.info({ removed }, "Removed expired screenshots");
        })
        .catch((error: unknown) => {
          this.logger.warn({ err: error }, "Screenshot cleanup failed");
        });
    }, interval);
    this.cleanupTimer.unref();
  }

  stopCleanupTimer(): void {
    if (this.cleanupTimer !== null) {
      clearInterval(this.cleanupTimer);
      this.cleanupTimer = null;
    }
  }
}
