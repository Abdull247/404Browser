import type { BrowserContext, Page } from "playwright";
import type { SessionRecorder } from "./observability.js";

export type SessionStatus = "active" | "closing" | "closed";

export type ColorScheme = "light" | "dark";

export interface BrowserSession {
  id: string;
  createdAt: number;
  lastActivityAt: number;
  status: SessionStatus;
  context: BrowserContext;
  page: Page;
  /** Hashed client identifier that owns this session. Never exposed in responses. */
  ownerId: string;
  /** Main-frame or subresource URLs blocked during the current operation. Not exposed. */
  blockedRequests: string[];
  /** Per-session network and console capture buffers. */
  recorder: SessionRecorder;
  /** Resolves when the context close sequence has finished. */
  closePromise?: Promise<void>;
}

export interface SessionMetadata {
  id: string;
  status: SessionStatus;
  createdAt: number;
  lastActivityAt: number;
}

export interface CreateSessionInput {
  viewport?: { width: number; height: number };
  locale?: string;
  timezone?: string;
  userAgent?: string;
  colorScheme?: ColorScheme;
  /** Capture network requests for GET /v1/sessions/:id/network. Default true. */
  captureNetwork?: boolean;
  /** Capture console output for GET /v1/sessions/:id/console. Default true. */
  captureConsole?: boolean;
}

export interface ViewportSize {
  width: number;
  height: number;
}

export type NavigationWaitUntil = "load" | "domcontentloaded" | "networkidle" | "commit";

export type BrowserConnectionStatus = "connected" | "starting" | "disconnected";
