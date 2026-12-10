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

interface PendingRequest {
  resolve: (resp: ResponseEnvelope) => void;
  reject: (err: Error) => void;
}

/**
 * Persistent Chrome Native Messaging port manager with transparent < 1 MB chunking,
 * automatic reconnect with exponential backoff, and request/stream multiplexing.
 */
export class NativeMessagingManager {
  private port: NativePortLike | null = null;
  private reassembler = new ChunkReassembler();
  private readonly pending = new Map<string, PendingRequest>();
  private readonly streamListeners = new Set<(event: StreamEvent) => void>();
  private reconnectAttempts = 0;
  private reconnectScheduled = false;
  private disposed = false;

  constructor(private readonly deps: NativeMessagingDeps) {}

  get isConnected(): boolean {
    return this.port !== null;
  }

  onStream(listener: (event: StreamEvent) => void): () => void {
    this.streamListeners.add(listener);
    return () => {
      this.streamListeners.delete(listener);
    };
  }

  connect(): NativePortLike {
    if (this.port) {
      return this.port;
    }

    const port = this.deps.connectNative(NATIVE_HOST_NAME);
    this.port = port;
    this.reconnectScheduled = false;
    this.deps.logger?.log("INFO", "background", "native_connect", `Connected to ${NATIVE_HOST_NAME}`);

    port.onMessage.addListener((raw: unknown) => {
      this.handleInboundFrame(raw);
    });

    port.onDisconnect.addListener(() => {
      const reason =
        this.deps.getLastErrorMessage?.() ?? "Native messaging host disconnected";
      this.deps.logger?.log("WARN", "background", "native_disconnect", reason, {
        context: { pendingCount: this.pending.size },
      });
      this.port = null;
      this.reassembler = new ChunkReassembler();

      // Reject all currently in-flight requests cleanly.
      for (const [id, waiter] of this.pending.entries()) {
        this.pending.delete(id);
        waiter.reject(new Error(reason));
      }

      if (!this.disposed) {
        this.scheduleReconnect();
      }
    });

    return port;
  }

  private scheduleReconnect(): void {
    if (this.reconnectScheduled || this.disposed) {
      return;
    }
    this.reconnectScheduled = true;
    const delayMs = Math.min(500 * 2 ** this.reconnectAttempts, 10_000);
    this.reconnectAttempts += 1;

    const trigger = () => {
      this.reconnectScheduled = false;
      if (!this.disposed && !this.port) {
        try {
          this.connect();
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
      setTimeout(trigger, delayMs);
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
      decoded = this.reassembler.pushFrame(raw as WireFrame);
      if (decoded === null) {
        return; // Waiting for remaining chunks.
      }
    }

    const msg = decoded as HostMessage;
    if (!msg || typeof msg !== "object" || !("kind" in msg)) {
      return;
    }

    // Only reset reconnect backoff once the host proves it is alive with a valid frame.
    this.reconnectAttempts = 0;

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
        this.pending.delete(msg.request_id);
        waiter.resolve(msg);
      }
    }
  }

  /**
   * Send a strongly typed RequestEnvelope over the persistent Native Messaging port,
   * automatically splitting into `< 1 MB` ChunkFrames when needed.
   */
  sendRequest(request: RequestEnvelope): Promise<ResponseEnvelope> {
    const port = this.connect();

    return new Promise<ResponseEnvelope>((resolve, reject) => {
      this.pending.set(request.request_id, { resolve, reject });
      try {
        const frames = encodeWireFrames(request);
        for (const frame of frames) {
          port.postMessage(frame);
        }
      } catch (err) {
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
    if (this.port) {
      this.port.disconnect();
      this.port = null;
    }
  }
}

/**
 * Enforce that only isolated extension pages (e.g. `chrome.sidePanel`) can invoke
 * `lps:native_request`. Content scripts on host LLM tabs must never access the native
 * vault or de-anonymization endpoints.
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
    context: { version: chrome.runtime.getManifest?.()?.version ?? "5.1.0" },
  });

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
