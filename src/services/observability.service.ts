import type { SessionManager } from "../browser/session-manager.js";
import type { AppConfig } from "../config/env.js";
import type { ConsoleCaptureQuery, ConsoleEntryRecord, NetworkCaptureQuery, NetworkRequestRecord } from "../browser/observability.js";

export interface NetworkLogResult {
  sessionId: string;
  count: number;
  total: number;
  requests: NetworkRequestRecord[];
  truncated: boolean;
  cleared: boolean;
}

export interface ConsoleLogResult {
  sessionId: string;
  count: number;
  total: number;
  entries: ConsoleEntryRecord[];
  truncated: boolean;
  cleared: boolean;
}

/**
 * Read access to per-session network and console capture buffers. Every call
 * enforces session ownership through SessionManager. Records are already
 * redacted when captured; the service performs no extra page evaluation.
 */
export class ObservabilityService {
  constructor(
    private readonly sessions: SessionManager,
    private readonly config: AppConfig,
  ) {}

  getNetworkLog(ownerId: string, sessionId: string, query: NetworkCaptureQuery, clear: boolean): NetworkLogResult {
    const session = this.sessions.getActiveOwned(ownerId, sessionId);
    this.sessions.touch(session.id);

    if (session.recorder.captureNetwork === false) {
      return {
        sessionId: session.id,
        count: 0,
        total: 0,
        requests: [],
        truncated: false,
        cleared: clear,
      };
    }

    const { records, truncated, total } = session.recorder.network.query(query);
    if (clear) {
      session.recorder.network.clear();
    }

    return {
      sessionId: session.id,
      count: records.length,
      total,
      requests: records,
      truncated,
      cleared: clear,
    };
  }

  getConsoleLog(ownerId: string, sessionId: string, query: ConsoleCaptureQuery, clear: boolean): ConsoleLogResult {
    const session = this.sessions.getActiveOwned(ownerId, sessionId);
    this.sessions.touch(session.id);

    if (session.recorder.captureConsole === false) {
      return {
        sessionId: session.id,
        count: 0,
        total: 0,
        entries: [],
        truncated: false,
        cleared: clear,
      };
    }

    const { entries, truncated, total } = session.recorder.console.query(query);
    if (clear) {
      session.recorder.console.clear();
    }

    return {
      sessionId: session.id,
      count: entries.length,
      total,
      entries,
      truncated,
      cleared: clear,
    };
  }

  get capacities(): { network: number; console: number } {
    return { network: this.config.networkEventBufferCapacity, console: this.config.consoleEventBufferCapacity };
  }
}
