import type { SessionManager } from "../browser/session-manager.js";
import type { AppConfig } from "../config/env.js";
import { AppError, errors } from "../utils/errors.js";
import { isPlaywrightTimeout, isTargetClosedError } from "./playwright-error.js";

export interface PageMetadata {
  description: string | null;
  language: string | null;
  charset: string;
  canonical: string | null;
  viewport: { width: number; height: number };
  metaTags: Array<{ name?: string; property?: string; content: string }>;
}

export interface PageInfo {
  url: string;
  title: string;
  readyState: string;
  metadata: PageMetadata;
  stats: {
    links: number;
    images: number;
    forms: number;
    inputs: number;
    buttons: number;
    scrollX: number;
    scrollY: number;
    scrollWidth: number;
    scrollHeight: number;
  };
}

export interface PageContent {
  url: string;
  title: string;
  description: string | null;
  language: string | null;
  canonical: string | null;
  text: string;
  characters: number;
  totalCharacters: number;
  truncated: boolean;
  maxCharacters: number;
}

export class InspectionService {
  constructor(
    private readonly sessions: SessionManager,
    private readonly config: AppConfig,
  ) {}

  async getPage(ownerId: string, sessionId: string): Promise<PageInfo> {
    const session = this.sessions.getActiveOwned(ownerId, sessionId);
    this.sessions.touch(session.id);

    try {
      return await session.page.evaluate(() => {
        const MAX_META_TAGS = 50;
        const MAX_META_CONTENT = 1_000;
        const MAX_DESCRIPTION = 2_000;

        const metaElements = Array.from(document.querySelectorAll("meta"));
        const metaTags = metaElements.slice(0, MAX_META_TAGS).map((element) => {
          const name = element.getAttribute("name");
          const property = element.getAttribute("property");
          const content = (element.getAttribute("content") ?? "").slice(0, MAX_META_CONTENT);
          const tag: { name?: string; property?: string; content: string } = { content };
          if (name !== null) tag.name = name.slice(0, 100);
          if (property !== null) tag.property = property.slice(0, 100);
          return tag;
        });

        const descriptionElement = metaElements.find((element) => {
          const name = element.getAttribute("name")?.toLowerCase();
          const property = element.getAttribute("property")?.toLowerCase();
          return name === "description" || property === "og:description";
        });
        const rawDescription = descriptionElement?.getAttribute("content")?.trim() ?? "";
        const description = rawDescription.length > 0 ? rawDescription.slice(0, MAX_DESCRIPTION) : null;

        const canonicalHref = document.querySelector('link[rel="canonical"]')?.getAttribute("href") ?? null;
        const canonical = canonicalHref !== null && canonicalHref.length > 0 ? canonicalHref.slice(0, 2_048) : null;
        const root = document.documentElement;
        const body = document.body;

        return {
          url: window.location.href,
          title: document.title.slice(0, 512),
          readyState: document.readyState,
          metadata: {
            description,
            language: root.lang.length > 0 ? root.lang.slice(0, 64) : null,
            charset: document.characterSet,
            canonical,
            viewport: { width: window.innerWidth, height: window.innerHeight },
            metaTags,
          },
          stats: {
            links: document.querySelectorAll("a[href]").length,
            images: document.querySelectorAll("img").length,
            forms: document.querySelectorAll("form").length,
            inputs: document.querySelectorAll("input, textarea").length,
            buttons: document.querySelectorAll("button").length,
            scrollX: Math.round(window.scrollX),
            scrollY: Math.round(window.scrollY),
            scrollWidth: Math.max(root.scrollWidth, body?.scrollWidth ?? 0),
            scrollHeight: Math.max(root.scrollHeight, body?.scrollHeight ?? 0),
          },
        };
      });
    } catch (error) {
      throw this.translateError(error, "The page could not be inspected.");
    }
  }

  async getContent(ownerId: string, sessionId: string): Promise<PageContent> {
    const session = this.sessions.getActiveOwned(ownerId, sessionId);
    this.sessions.touch(session.id);
    const maxChars = this.config.contentMaxChars;

    try {
      return await session.page.evaluate((limit) => {
        const MAX_DESCRIPTION = 2_000;
        const descriptionElement = Array.from(document.querySelectorAll("meta")).find((element) => {
          const name = element.getAttribute("name")?.toLowerCase();
          const property = element.getAttribute("property")?.toLowerCase();
          return name === "description" || property === "og:description";
        });
        const rawDescription = descriptionElement?.getAttribute("content")?.trim() ?? "";
        const description = rawDescription.length > 0 ? rawDescription.slice(0, MAX_DESCRIPTION) : null;

        const canonicalHref = document.querySelector('link[rel="canonical"]')?.getAttribute("href") ?? null;
        const canonical = canonicalHref !== null && canonicalHref.length > 0 ? canonicalHref.slice(0, 2_048) : null;

        // innerText reflects rendered, visible text and omits scripts and hidden nodes.
        const normalized = (document.body?.innerText ?? "")
          .replace(/\r\n/g, "\n")
          .replace(/[ \t]+\n/g, "\n")
          .replace(/\n{3,}/g, "\n\n")
          .trim();
        const text = normalized.slice(0, limit);

        return {
          url: window.location.href,
          title: document.title.slice(0, 512),
          description,
          language: document.documentElement.lang.length > 0 ? document.documentElement.lang.slice(0, 64) : null,
          canonical,
          text,
          characters: text.length,
          totalCharacters: normalized.length,
          truncated: normalized.length > text.length,
          maxCharacters: limit,
        };
      }, maxChars);
    } catch (error) {
      throw this.translateError(error, "The page content could not be read.");
    }
  }

  private translateError(error: unknown, fallbackMessage: string): AppError {
    if (error instanceof AppError) return error;
    if (isTargetClosedError(error)) {
      return errors.browserUnavailable("The browser session is no longer available.");
    }
    if (isPlaywrightTimeout(error)) {
      return new AppError("INSPECTION_TIMEOUT", "Page inspection timed out.", 504);
    }
    return new AppError("INSPECTION_FAILED", fallbackMessage, 502);
  }
}
