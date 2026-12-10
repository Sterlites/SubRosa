import { ChunkReassembler, encodeWireFrames } from "./shared/chunking.js";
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

    port.onMessage.addListener((raw: unknown) => {
      this.handleInboundFrame(raw);
    });

    port.onDisconnect.addListener(() => {
      const reason =
        this.deps.getLastErrorMessage?.() ?? "Native messaging host disconnected";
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
        } catch {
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
        reject(err instanceof Error ? err : new Error(String(err)));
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

  const manager = new NativeMessagingManager({
    connectNative: (name) => chrome.runtime.connectNative(name),
    broadcastToSidepanel: (message) => {
      chrome.runtime.sendMessage(message).catch(() => {
        // Side panel may not be open yet; ignore benign receiver errors.
      });
    },
    getLastErrorMessage: () => chrome.runtime.lastError?.message,
  });

  if (chrome.sidePanel?.setPanelBehavior) {
    chrome.sidePanel
      .setPanelBehavior({ openPanelOnActionClick: true })
      .catch(() => {});
  }

  const extensionBaseUrl = chrome.runtime.getURL("");

  chrome.runtime.onMessage.addListener((message: unknown, sender, sendResponse) => {
    if (!message || typeof message !== "object" || !("type" in message)) {
      return false;
    }

    const msg = message as Record<string, unknown>;

    if (msg.type === "lps:native_request" && msg.request) {
      if (!isAuthorizedNativeSender(sender, chrome.runtime.id, extensionBaseUrl)) {
        sendResponse({
          ok: false,
          error: "Unauthorized sender: native vault requests are restricted to extension pages",
        });
        return false;
      }

      manager
        .sendRequest(msg.request as RequestEnvelope)
        .then((response) => sendResponse({ ok: true, response }))
        .catch((err: unknown) =>
          sendResponse({
            ok: false,
            error: err instanceof Error ? err.message : String(err),
          })
        );
      return true;
    }

    // Content-script events (`lps:assistant_delta`, `lps:dropped_file`, `lps:dropped_files`)
    // are already delivered directly to open extension pages by `chrome.runtime.sendMessage`;
    // do not re-broadcast them from the service worker (which would duplicate delivery).
    return false;
  });
}

initChromeServiceWorker();
