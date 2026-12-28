import { ChunkReassembler, encodeWireFrames } from "./shared/chunking.js";
import {
  StructuredLogger,
  type LogFilter,
  type StructuredLogEntry,
} from "./shared/logger.js";
import {
  NATIVE_HOST_NAME,
  type HostMessage,
  type RequestEnvelope,
  type ResponseEnvelope,
  type StreamEvent,
  type WireFrame,
} from "./shared/types.js";

export type EngineStatus = "stopped" | "starting" | "running" | "reconnecting" | "error";

export interface EngineLifecycleState {
  status: EngineStatus;
  connected: boolean;
  manuallyStopped: boolean;
  reconnectAttempts: number;
  lastError: string | null;
  startedAt: string | null;
}

export interface NativePortLike {
  postMessage(message: unknown): void;
  disconnect(): void;
  onMessage: {
    addListener(cb: (msg: unknown) => void): void;
  };
  onDisconnect: {
    addListener(cb: () => void): void;
  };
}

export interface NativeMessagingDeps {
  connectNative: (hostName: string) => NativePortLike;
  broadcastToSidepanel?: (message: unknown) => void;
  scheduleReconnect?: (fn: () => void, delayMs: number) => void;
  getLastErrorMessage?: () => string | undefined;
  logger?: StructuredLogger;
}

const MAX_RECONNECT_ATTEMPTS = 6;
const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;
const PDF_REQUEST_TIMEOUT_MS = 300_000;

interface PendingRequest {
  resolve: (resp: ResponseEnvelope) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

/**
 * Persistent Chrome Native Messaging port manager with transparent < 1 MB chunking,
 * explicit Start/Stop/Restart lifecycle controls, bounded automatic reconnect with
 * exponential backoff (disabled when manually stopped), request timeouts, and
 * request/stream multiplexing.
 */
export class NativeMessagingManager {
  private port: NativePortLike | null = null;
  private reassembler = new ChunkReassembler();
  private readonly pending = new Map<string, PendingRequest>();
  private readonly streamListeners = new Set<(event: StreamEvent) => void>();
  private reconnectAttempts = 0;
  private reconnectScheduled = false;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private manuallyStopped = false;
  private status: EngineStatus = "stopped";
  private lastError: string | null = null;
  private startedAt: string | null = null;
  private disposed = false;

  constructor(private readonly deps: NativeMessagingDeps) {}

  get isConnected(): boolean {
    return this.port !== null;
  }

  getState(): EngineLifecycleState {
    return {
      status: this.status,
      connected: this.port !== null,
      manuallyStopped: this.manuallyStopped,
      reconnectAttempts: this.reconnectAttempts,
      lastError: this.lastError,
      startedAt: this.startedAt,
    };
  }

  private emitEngineState(): void {
    this.deps.broadcastToSidepanel?.({
      type: "lps:engine_state",
      state: this.getState(),
    });
  }

  private rejectAllPending(reason: string): void {
    for (const [id, waiter] of this.pending.entries()) {
      clearTimeout(waiter.timer);
      this.pending.delete(id);
      waiter.reject(new Error(reason));
    }
  }

  onStream(listener: (event: StreamEvent) => void): () => void {
    this.streamListeners.add(listener);
    return () => {
      this.streamListeners.delete(listener);
    };
  }

  /**
   * Explicitly start the local Rust Native Messaging engine in the background.
   * Status remains `starting` until the host proves alive with a valid response/frame.
   */
  start(): NativePortLike {
    this.manuallyStopped = false;
    this.reconnectAttempts = 0;
    this.lastError = null;
    this.status = "starting";
    this.emitEngineState();
    const port = this.connect();
    this.deps.logger?.log("INFO", "background", "engine_started", "Connecting to local privacy engine");
    this.emitEngineState();
    return port;
  }

  /**
   * Explicitly stop the local Rust Native Messaging engine, cancelling any reconnect
   * loop and closing stdin so the background host process exits cleanly.
   */
  stop(reason = "Engine stopped by user. Click Start Engine to resume."): void {
    this.manuallyStopped = true;
    this.reconnectScheduled = false;
    this.reconnectAttempts = 0;
    if (this.reconnectTimer !== null) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }

    const activePort = this.port;
    this.port = null;
    this.reassembler = new ChunkReassembler();
    this.status = "stopped";
    this.startedAt = null;
    this.lastError = null;

    this.rejectAllPending(reason);

    if (activePort) {
      try {
        activePort.disconnect();
      } catch {
        // Ignore disconnect errors on already-closed ports.
      }
    }

    this.deps.logger?.log("INFO", "background", "engine_stopped", reason);
    this.emitEngineState();
  }

  /** Cleanly stop and immediately restart the background Native Messaging engine. */
  restart(): NativePortLike {
    this.deps.logger?.log("INFO", "background", "engine_restarting", "Restarting local privacy engine");
    this.stop("Restarting local privacy engine...");
    return this.start();
  }

  connect(): NativePortLike {
    if (this.port) {
      return this.port;
    }

    let port: NativePortLike;
    try {
      port = this.deps.connectNative(NATIVE_HOST_NAME);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.status = "error";
      this.lastError = msg;
      this.deps.logger?.log("ERROR", "background", "native_connect_failed", msg);
      this.emitEngineState();
      throw err;
    }

    this.port = port;
    this.reconnectScheduled = false;
    if (this.status !== "running") {
      this.status = "starting";
    }
    this.deps.logger?.log("INFO", "background", "native_connect", `Opened port to ${NATIVE_HOST_NAME}`);

    port.onMessage.addListener((raw: unknown) => {
      this.handleInboundFrame(raw);
    });

    port.onDisconnect.addListener(() => {
      // If stop() already cleared this.port, do not overwrite stopped state or reconnect.
      if (this.manuallyStopped || this.port !== port) {
        return;
      }

      const reason =
        this.deps.getLastErrorMessage?.() ?? "Native messaging host disconnected";
      this.deps.logger?.log("WARN", "background", "native_disconnect", reason, {
        context: { pendingCount: this.pending.size, attempt: this.reconnectAttempts },
      });
      this.port = null;
      this.reassembler = new ChunkReassembler();
      this.lastError = reason;
      this.startedAt = null;

      this.rejectAllPending(reason);

      if (this.disposed || this.manuallyStopped) {
        this.status = "stopped";
        this.emitEngineState();
      } else if (this.reconnectAttempts >= MAX_RECONNECT_ATTEMPTS) {
        this.status = "error";
        this.lastError = `${reason} (stopped retrying after ${MAX_RECONNECT_ATTEMPTS} attempts; run scripts/setup.ps1 and click Start Engine)`;
        this.deps.logger?.log("ERROR", "background", "native_reconnect_exhausted", this.lastError);
        this.emitEngineState();
      } else {
        this.status = "reconnecting";
        this.emitEngineState();
        this.scheduleReconnect();
      }
    });

    return port;
  }

  private scheduleReconnect(): void {
    if (this.reconnectScheduled || this.disposed || this.manuallyStopped) {
      return;
    }
    if (this.reconnectAttempts >= MAX_RECONNECT_ATTEMPTS) {
      this.status = "error";
      this.emitEngineState();
      return;
    }
    this.reconnectScheduled = true;
    const delayMs = Math.min(500 * 2 ** this.reconnectAttempts, 10_000);
    this.reconnectAttempts += 1;

    const trigger = () => {
      this.reconnectScheduled = false;
      this.reconnectTimer = null;
      if (!this.disposed && !this.manuallyStopped && !this.port) {
        try {
          this.connect();
          this.emitEngineState();
        } catch (err) {
          this.deps.logger?.log(
            "ERROR",
            "background",
            "native_reconnect_failed",
            err instanceof Error ? err.message : String(err)
          );
          this.scheduleReconnect();
        }
      }
    };

    if (this.deps.scheduleReconnect) {
      this.deps.scheduleReconnect(trigger, delayMs);
    } else {
      this.reconnectTimer = setTimeout(trigger, delayMs);
    }
  }

  private handleInboundFrame(raw: unknown): void {
    let decoded: unknown = raw;
    if (
      raw !== null &&
      typeof raw === "object" &&
      "frame_type" in raw &&
      ((raw as WireFrame).frame_type === "single" ||
        (raw as WireFrame).frame_type === "chunk")
    ) {
      try {
        decoded = this.reassembler.pushFrame(raw as WireFrame);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        this.deps.logger?.log("ERROR", "background", "frame_reassembly_failed", msg);
        this.reassembler = new ChunkReassembler();
        return;
      }
      if (decoded === null) {
        return; // Waiting for remaining chunks.
      }
    }

    const msg = decoded as HostMessage;
    if (!msg || typeof msg !== "object" || !("kind" in msg)) {
      return;
    }

    // Only mark running and reset backoff once the host proves alive with a valid frame.
    this.reconnectAttempts = 0;
    this.lastError = null;
    if (this.status !== "running") {
      this.status = "running";
      this.startedAt = this.startedAt ?? new Date().toISOString();
      this.emitEngineState();
    }

    if (msg.kind === "stream") {
      for (const listener of this.streamListeners) {
        listener(msg);
      }
      this.deps.broadcastToSidepanel?.({ type: "lps:stream", event: msg });
      return;
    }

    if (msg.kind === "response") {
      const waiter = this.pending.get(msg.request_id);
      if (waiter) {
        clearTimeout(waiter.timer);
        this.pending.delete(msg.request_id);
        waiter.resolve(msg);
      }
    }
  }

  /**
   * Send a strongly typed RequestEnvelope over the persistent Native Messaging port,
   * automatically splitting into `< 1 MB` ChunkFrames when needed and enforcing timeouts.
   */
  sendRequest(request: RequestEnvelope): Promise<ResponseEnvelope> {
    if (this.manuallyStopped) {
      return Promise.reject(
        new Error("Engine is stopped. Click Start Engine in the header to resume.")
      );
    }
    const port = this.connect();
    const timeoutMs =
      request.action === "anonymize_pdf" ? PDF_REQUEST_TIMEOUT_MS : DEFAULT_REQUEST_TIMEOUT_MS;

    return new Promise<ResponseEnvelope>((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.pending.delete(request.request_id)) {
          const timeoutErr = new Error(
            `Native host request '${request.action}' timed out after ${Math.round(timeoutMs / 1000)}s`
          );
          this.deps.logger?.log("ERROR", "background", "native_request_timeout", timeoutErr.message, {
            context: { action: request.action, requestId: request.request_id },
          });
          reject(timeoutErr);
        }
      }, timeoutMs);

      this.pending.set(request.request_id, { resolve, reject, timer });
      try {
        const frames = encodeWireFrames(request);
        for (const frame of frames) {
          port.postMessage(frame);
        }
      } catch (err) {
        clearTimeout(timer);
        this.pending.delete(request.request_id);
        const error = err instanceof Error ? err : new Error(String(err));
        this.deps.logger?.log("ERROR", "background", "native_send_failed", error.message, {
          context: { action: request.action, requestId: request.request_id },
        });
        reject(error);
      }
    });
  }

  dispose(): void {
    this.disposed = true;
    this.stop("Service worker shutting down");
  }
}

/**
 * Enforce that only isolated extension pages (e.g. `chrome.sidePanel`) can invoke
 * `lps:native_request` or engine lifecycle controls. Content scripts on host LLM tabs
 * must never access the native vault or de-anonymization endpoints.
 */
export function isAuthorizedNativeSender(
  sender: { id?: string; url?: string; tab?: unknown } | undefined,
  expectedExtensionId: string,
  extensionBaseUrl: string
): boolean {
  if (!sender || sender.id !== expectedExtensionId || sender.tab !== undefined) {
    return false;
  }
  return typeof sender.url === "string" && sender.url.startsWith(extensionBaseUrl);
}

/**
 * Wire Chrome Manifest V3 service worker runtime listeners when running inside Chromium.
 */
function initChromeServiceWorker(): void {
  if (typeof chrome === "undefined" || !chrome.runtime?.connectNative) {
    return;
  }

  const logger = new StructuredLogger(250);
  const broadcast = (message: unknown): void => {
    chrome.runtime.sendMessage(message).catch(() => {
      // Side panel may not be open yet; ignore benign receiver errors.
    });
  };

  const manager = new NativeMessagingManager({
    connectNative: (name) => chrome.runtime.connectNative(name),
    broadcastToSidepanel: broadcast,
    getLastErrorMessage: () => chrome.runtime.lastError?.message,
    logger,
  });

  if (chrome.sidePanel?.setPanelBehavior) {
    chrome.sidePanel
      .setPanelBehavior({ openPanelOnActionClick: true })
      .catch((err: unknown) => {
        logger.log(
          "WARN",
          "background",
          "sidepanel_behavior_failed",
          err instanceof Error ? err.message : String(err)
        );
      });
  }

  const extensionBaseUrl = chrome.runtime.getURL("");
  logger.log("INFO", "background", "service_worker_init", "Legal Privacy Shield service worker ready", {
    context: { version: chrome.runtime.getManifest?.()?.version ?? "5.3.0" },
  });

  if (chrome.storage?.session) {
    chrome.storage.session
      .get("lps:manually_stopped")
      .then((res) => {
        if (res?.["lps:manually_stopped"] === true && !manager.isConnected) {
          manager.stop("Engine remains stopped from previous session state.");
        }
      })
      .catch(() => {
        // Ignore session storage errors in restricted contexts.
      });
  }

  chrome.runtime.onMessage.addListener((message: unknown, sender, sendResponse) => {
    if (!message || typeof message !== "object" || !("type" in message)) {
      return false;
    }

    const msg = message as Record<string, unknown>;

    if (msg.type === "lps:log" && msg.entry && typeof msg.entry === "object") {
      const incoming = msg.entry as StructuredLogEntry;
      const tagged: StructuredLogEntry = {
        ...incoming,
        ...(sender.tab?.id !== undefined && incoming.tabId === undefined
          ? { tabId: sender.tab.id }
          : {}),
      };
      logger.ingest(tagged);
      broadcast({ type: "lps:log_entry", entry: tagged });
      sendResponse({ ok: true });
      return false;
    }

    if (msg.type === "lps:get_logs") {
      const filter = (msg.filter as LogFilter | undefined) ?? undefined;
      sendResponse({ ok: true, entries: logger.getEntries(filter) });
      return false;
    }

    if (msg.type === "lps:clear_logs") {
      logger.clear();
      sendResponse({ ok: true });
      return false;
    }

    // Engine lifecycle controls (restricted to isolated extension pages)
    if (
      msg.type === "lps:engine_status" ||
      msg.type === "lps:engine_start" ||
      msg.type === "lps:engine_stop" ||
      msg.type === "lps:engine_restart"
    ) {
      if (!isAuthorizedNativeSender(sender, chrome.runtime.id, extensionBaseUrl)) {
        sendResponse({ ok: false, error: "Unauthorized sender for engine lifecycle control" });
        return false;
      }
      try {
        if (msg.type === "lps:engine_start") {
          manager.start();
          void chrome.storage?.session?.set({ "lps:manually_stopped": false }).catch(() => {});
        } else if (msg.type === "lps:engine_stop") {
          manager.stop();
          void chrome.storage?.session?.set({ "lps:manually_stopped": true }).catch(() => {});
        } else if (msg.type === "lps:engine_restart") {
          manager.restart();
          void chrome.storage?.session?.set({ "lps:manually_stopped": false }).catch(() => {});
        }
        sendResponse({ ok: true, state: manager.getState() });
      } catch (err) {
        sendResponse({
          ok: false,
          error: err instanceof Error ? err.message : String(err),
          state: manager.getState(),
        });
      }
      return false;
    }

    if (msg.type === "lps:native_request" && msg.request) {
      if (!isAuthorizedNativeSender(sender, chrome.runtime.id, extensionBaseUrl)) {
        logger.log(
          "WARN",
          "background",
          "unauthorized_native_request",
          "Blocked native vault request from non-extension sender",
          { tabId: sender.tab?.id, context: { url: sender.url } }
        );
        sendResponse({
          ok: false,
          error: "Unauthorized sender: native vault requests are restricted to extension pages",
        });
        return false;
      }

      const req = msg.request as RequestEnvelope;
      manager
        .sendRequest(req)
        .then((response) => sendResponse({ ok: true, response }))
        .catch((err: unknown) => {
          const errorMsg = err instanceof Error ? err.message : String(err);
          logger.log("ERROR", "background", "native_request_failed", errorMsg, {
            context: { action: req.action },
          });
          sendResponse({
            ok: false,
            error: errorMsg,
          });
        });
      return true;
    }

    // Content-script events (`lps:assistant_delta`, `lps:dropped_file`, `lps:dropped_files`)
    // are already delivered directly to open extension pages by `chrome.runtime.sendMessage`;
    // do not re-broadcast them from the service worker (which would duplicate delivery).
    return false;
  });
}

initChromeServiceWorker();
