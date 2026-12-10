export type LogLevel = "DEBUG" | "INFO" | "WARN" | "ERROR";
export type LogScope = "background" | "content" | "sidepanel" | "adapter";

export interface StructuredLogEntry {
  id: string;
  timestamp: string;
  level: LogLevel;
  scope: LogScope;
  event: string;
  message: string;
  tabId?: number;
  provider?: string;
  context?: Record<string, unknown>;
}

export interface LogFilter {
  tabId?: number | null;
  level?: LogLevel;
  scope?: LogScope;
}

const LEVEL_WEIGHT: Record<LogLevel, number> = {
  DEBUG: 10,
  INFO: 20,
  WARN: 30,
  ERROR: 40,
};

const DEFAULT_MAX_ENTRIES = 200;

/**
 * Structured ring-buffer logger shared across background, content scripts, and sidepanel.
 * Ensures failures and cross-tab events are always observable rather than silently swallowed.
 */
export class StructuredLogger {
  private readonly entries: StructuredLogEntry[] = [];
  private seq = 0;

  constructor(private readonly maxEntries = DEFAULT_MAX_ENTRIES) {}

  log(
    level: LogLevel,
    scope: LogScope,
    event: string,
    message: string,
    meta?: {
      tabId?: number;
      provider?: string;
      context?: Record<string, unknown>;
    }
  ): StructuredLogEntry {
    this.seq += 1;
    const entry: StructuredLogEntry = {
      id: `log-${Date.now()}-${this.seq}`,
      timestamp: new Date().toISOString(),
      level,
      scope,
      event,
      message,
      ...(meta?.tabId !== undefined ? { tabId: meta.tabId } : {}),
      ...(meta?.provider !== undefined ? { provider: meta.provider } : {}),
      ...(meta?.context !== undefined ? { context: meta.context } : {}),
    };
    this.ingest(entry);
    this.emitToConsole(entry);
    return entry;
  }

  ingest(entry: StructuredLogEntry): void {
    if (this.entries.some((existing) => existing.id === entry.id)) {
      return;
    }
    this.entries.push(entry);
    if (this.entries.length > this.maxEntries) {
      this.entries.splice(0, this.entries.length - this.maxEntries);
    }
  }

  getEntries(filter?: LogFilter): StructuredLogEntry[] {
    return this.entries.filter((entry) => {
      if (
        filter?.tabId !== undefined &&
        filter.tabId !== null &&
        entry.tabId !== undefined &&
        entry.tabId !== filter.tabId
      ) {
        return false;
      }
      if (filter?.level && LEVEL_WEIGHT[entry.level] < LEVEL_WEIGHT[filter.level]) {
        return false;
      }
      if (filter?.scope && entry.scope !== filter.scope) {
        return false;
      }
      return true;
    });
  }

  clear(): void {
    this.entries.length = 0;
  }

  formatLines(filter?: LogFilter): string {
    const items = this.getEntries(filter);
    if (items.length === 0) {
      return "No structured log events recorded yet.";
    }
    return items.map(formatStructuredLogLine).join("\n");
  }

  private emitToConsole(entry: StructuredLogEntry): void {
    if (typeof console === "undefined") return;
    const prefix = `[LPS][${entry.level}][${entry.scope}]`;
    const payload = {
      event: entry.event,
      tabId: entry.tabId,
      provider: entry.provider,
      ...(entry.context ?? {}),
    };
    if (entry.level === "ERROR") {
      console.error(prefix, entry.message, payload);
    } else if (entry.level === "WARN") {
      console.warn(prefix, entry.message, payload);
    } else if (entry.level === "DEBUG") {
      console.debug?.(prefix, entry.message, payload);
    } else {
      console.info(prefix, entry.message, payload);
    }
  }
}

export function formatStructuredLogLine(entry: StructuredLogEntry): string {
  const ts = entry.timestamp.slice(11, 23);
  const tabTag = entry.tabId !== undefined ? ` tab=${entry.tabId}` : "";
  const provTag = entry.provider ? ` agent=${entry.provider}` : "";
  const ctxTag =
    entry.context && Object.keys(entry.context).length > 0
      ? ` ${JSON.stringify(entry.context)}`
      : "";
  return `[${ts}] [${entry.level}] [${entry.scope}:${entry.event}${tabTag}${provTag}] ${entry.message}${ctxTag}`;
}
