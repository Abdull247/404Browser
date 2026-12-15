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
  details?: PageDetails;
}

export interface PageDetails {
  documentUrl: string;
  title: string;
  canonicalUrl: string | null;
  description: string | null;
  language: string | null;
  viewport: { width: number; height: number };
  readyState: string;
  scrollWidth: number;
  scrollHeight: number;
  links: Array<{ text: string; href: string | null; target: string | null }>;
  images: Array<{ src: string | null; alt: string | null; naturalWidth: number; naturalHeight: number }>;
  scripts: Array<{ src: string | null; type: string | null; inline: boolean }>;
  forms: Array<{
    action: string | null;
    method: string | null;
    inputs: Array<{ name: string | null; type: string | null; placeholder: string | null }>;
  }>;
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
  format: "text";
}

export interface HtmlPageContent {
  url: string;
  title: string;
  description: string | null;
  language: string | null;
  canonical: string | null;
  html: string;
  totalCharacters: number;
  truncated: boolean;
  maxCharacters: number;
  format: "html";
}

export class InspectionService {
  constructor(
    private readonly sessions: SessionManager,
    private readonly config: AppConfig,
  ) {}

  async getPage(ownerId: string, sessionId: string, options: { details?: boolean } = {}): Promise<PageInfo> {
    const session = this.sessions.getActiveOwned(ownerId, sessionId);
    this.sessions.touch(session.id);

    try {
      if (options.details === true) {
        return await session.page.evaluate((limits) => {
          const MAX_META_TAGS = 50;
          const MAX_META_CONTENT = 1_000;
          const MAX_DESCRIPTION = 2_000;
          const MAX_ATTRIBUTE = 2_048;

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

          // Capped, metadata-only collections. Input values are never read.
          // NOTE: no named inner functions may be declared here. The test
          // runner transpiles with esbuild keepNames, which rewrites named
          // functions into __name() calls that do not exist inside the page.
          const linkElements = Array.from(document.querySelectorAll("a[href]"));
          const links = linkElements.slice(0, limits.links).map((element) => {
            const href = element.getAttribute("href");
            const target = element.getAttribute("target");
            return {
              text: (element.textContent ?? "").trim().slice(0, 300),
              href: href === null || href.length === 0 ? null : href.slice(0, MAX_ATTRIBUTE),
              target: target === null || target.length === 0 ? null : target.slice(0, 50),
            };
          });

          const imageElements = Array.from(document.querySelectorAll("img"));
          const images = imageElements.slice(0, limits.images).map((element) => {
            const src = element.getAttribute("src");
            const alt = element.getAttribute("alt");
            return {
              src: src === null || src.length === 0 ? null : src.slice(0, MAX_ATTRIBUTE),
              alt: alt === null || alt.length === 0 ? null : alt.slice(0, 500),
              naturalWidth: element.naturalWidth,
              naturalHeight: element.naturalHeight,
            };
          });

          const scriptElements = Array.from(document.querySelectorAll("script"));
          const scripts = scriptElements.slice(0, limits.scripts).map((element) => {
            const src = element.getAttribute("src");
            const type = element.getAttribute("type");
            return {
              src: src === null || src.length === 0 ? null : src.slice(0, MAX_ATTRIBUTE),
              type: type === null || type.length === 0 ? null : type.slice(0, 100),
              inline: src === null,
            };
          });

          // Password fields, hidden fields and other secret-bearing inputs are
          // reported by name/type only. Values are never collected.
          const formElements = Array.from(document.querySelectorAll("form"));
          const forms = formElements.slice(0, limits.forms).map((element) => {
            const action = element.getAttribute("action");
            const method = element.getAttribute("method");
            const fieldElements = Array.from(element.querySelectorAll("input, select, textarea"));
            const inputs = fieldElements.slice(0, limits.formInputs).map((field) => {
              const name = field.getAttribute("name");
              const type = field.getAttribute("type");
              const placeholder = field.getAttribute("placeholder");
              return {
                name: name === null || name.length === 0 ? null : name.slice(0, 300),
                type: type === null || type.length === 0 ? null : type.slice(0, 50),
                placeholder: placeholder === null || placeholder.length === 0 ? null : placeholder.slice(0, 300),
              };
            });
            return {
              action: action === null || action.length === 0 ? null : action.slice(0, MAX_ATTRIBUTE),
              method: method === null || method.length === 0 ? null : method.slice(0, 20),
              inputs,
            };
          });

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
              links: linkElements.length,
              images: imageElements.length,
              forms: formElements.length,
              inputs: document.querySelectorAll("input, textarea").length,
              buttons: document.querySelectorAll("button").length,
              scrollX: Math.round(window.scrollX),
              scrollY: Math.round(window.scrollY),
              scrollWidth: Math.max(root.scrollWidth, body?.scrollWidth ?? 0),
              scrollHeight: Math.max(root.scrollHeight, body?.scrollHeight ?? 0),
            },
            details: {
              documentUrl: window.location.href,
              title: document.title.slice(0, 512),
              canonicalUrl: canonical,
              description,
              language: root.lang.length > 0 ? root.lang.slice(0, 64) : null,
              viewport: { width: window.innerWidth, height: window.innerHeight },
              readyState: document.readyState,
              scrollWidth: Math.max(root.scrollWidth, body?.scrollWidth ?? 0),
              scrollHeight: Math.max(root.scrollHeight, body?.scrollHeight ?? 0),
              links,
              images,
              scripts,
              forms,
            },
          };
        }, this.config.detailCollectionLimits);
      }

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

  async getContent(ownerId: string, sessionId: string, format: "text" | "html" = "text"): Promise<PageContent | HtmlPageContent> {
    const session = this.sessions.getActiveOwned(ownerId, sessionId);
    this.sessions.touch(session.id);
    const maxChars = format === "html" ? this.config.htmlMaxChars : this.config.contentMaxChars;

    if (format === "html") {
      // Serializing and returning HTML never executes it; it is inert text in
      // the response. Strip value attributes from sensitive fields so entered
      // credentials are not echoed back.
      try {
        const base = await session.page.evaluate((limit) => {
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

          // Clone the document so the live page is untouched. Remove value,
          // checked and selected attributes from form fields, and the content
          // of sensitive fields, so user-entered secrets are not returned.
          // Inline scripts are dropped entirely: they are code, not content,
          // and routinely embed tokens, API keys and other secrets.
          const clone = document.documentElement.cloneNode(true) as HTMLElement;
          for (const script of Array.from(clone.querySelectorAll("script"))) {
            script.remove();
          }
          for (const field of Array.from(clone.querySelectorAll("input, textarea, select"))) {
            field.removeAttribute("value");
            field.removeAttribute("checked");
            field.removeAttribute("selected");
            if (field instanceof HTMLTextAreaElement) field.textContent = "";
          }
          const serialized = clone.outerHTML;
          const html = serialized.slice(0, limit);

          return {
            url: window.location.href,
            title: document.title.slice(0, 512),
            description,
            language: document.documentElement.lang.length > 0 ? document.documentElement.lang.slice(0, 64) : null,
            canonical,
            html,
            totalCharacters: serialized.length,
            truncated: serialized.length > html.length,
            maxCharacters: limit,
          };
        }, maxChars);

        return { ...base, format };
      } catch (error) {
        throw this.translateError(error, "The page content could not be read.");
      }
    }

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
          format: "text" as const,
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
