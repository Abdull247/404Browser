import type { FastifyBaseLogger } from "fastify";
import type { SessionManager } from "../browser/session-manager.js";
import type { InteractionRequest } from "../schemas/browser.schema.js";
import { AppError, errors } from "../utils/errors.js";
import {
  errorMessage,
  isPlaywrightTimeout,
  isStrictModeViolation,
  isTargetClosedError,
} from "./playwright-error.js";

export interface InteractionResult {
  action: InteractionRequest["action"];
  url: string;
  completed: boolean;
  selector?: string;
  selected?: string[];
  key?: string;
  state?: string;
  scrollX?: number;
  scrollY?: number;
}

export class InteractionService {
  constructor(
    private readonly sessions: SessionManager,
    private readonly actionTimeoutMs: number,
    private readonly logger: FastifyBaseLogger,
  ) {}

  async interact(ownerId: string, sessionId: string, request: InteractionRequest): Promise<InteractionResult> {
    const session = this.sessions.getActiveOwned(ownerId, sessionId);
    this.sessions.touch(session.id);
    session.blockedRequests.length = 0;

    const page = session.page;
    const timeout = this.actionTimeoutMs;

    try {
      switch (request.action) {
        case "click": {
          await page.locator(request.selector).click({ timeout });
          return { action: "click", selector: request.selector, url: page.url(), completed: true };
        }
        case "fill": {
          await page.locator(request.selector).fill(request.value, { timeout });
          return { action: "fill", selector: request.selector, url: page.url(), completed: true };
        }
        case "type": {
          const locator = page.locator(request.selector);
          await locator.click({ timeout });
          await locator.pressSequentially(request.text, { timeout });
          return { action: "type", selector: request.selector, url: page.url(), completed: true };
        }
        case "select": {
          const selected = await page.locator(request.selector).selectOption(request.values, { timeout });
          return { action: "select", selector: request.selector, selected, url: page.url(), completed: true };
        }
        case "press": {
          if (request.selector !== undefined) {
            await page.locator(request.selector).press(request.key, { timeout });
          } else {
            await page.keyboard.press(request.key);
          }
          return { action: "press", key: request.key, selector: request.selector, url: page.url(), completed: true };
        }
        case "scroll": {
          if (request.selector !== undefined) {
            await page.locator(request.selector).scrollIntoViewIfNeeded({ timeout });
          } else {
            const deltaX = request.deltaX ?? 0;
            const deltaY = request.deltaY ?? 600;
            await page.evaluate(
              ({ x, y }) => {
                window.scrollBy({ left: x, top: y, behavior: "instant" });
              },
              { x: deltaX, y: deltaY },
            );
          }
          const position = await page.evaluate(() => ({
            x: Math.round(window.scrollX),
            y: Math.round(window.scrollY),
          }));
          return {
            action: "scroll",
            selector: request.selector,
            scrollX: position.x,
            scrollY: position.y,
            url: page.url(),
            completed: true,
          };
        }
        case "wait": {
          const state = request.state ?? "visible";
          await page.locator(request.selector).waitFor({ state, timeout });
          return {
            action: "wait",
            selector: request.selector,
            state,
            url: page.url(),
            completed: true,
          };
        }
      }
    } catch (error) {
      if (error instanceof AppError) throw error;
      throw this.translateError(error, session.blockedRequests.length > 0);
    }
  }

  private translateError(error: unknown, requestBlocked: boolean): AppError {
    if (requestBlocked) {
      return errors.destinationBlocked("The action was blocked because it targeted a destination that is not allowed.");
    }
    if (isTargetClosedError(error)) {
      return errors.browserUnavailable("The browser session is no longer available.");
    }
    if (isPlaywrightTimeout(error)) {
      return errors.actionTimedOut();
    }
    if (isStrictModeViolation(error)) {
      return errors.actionFailed("The selector matched more than one element. Use a more specific selector.");
    }

    this.logger.debug({ reason: errorMessage(error).slice(0, 300) }, "Browser interaction failed");
    return errors.actionFailed("The browser action could not be completed.");
  }
}
