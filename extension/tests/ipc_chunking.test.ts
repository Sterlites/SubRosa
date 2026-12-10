import { describe, expect, it, vi } from "vitest";
import { isAuthorizedNativeSender, NativeMessagingManager, type NativePortLike } from "../src/background.js";
import { encodeWireFrames, MAX_NATIVE_MESSAGE_BYTES } from "../src/shared/chunking.js";
import type { HostMessage, RequestEnvelope, StreamEvent, WireFrame } from "../src/shared/types.js";

class MockNativePort implements NativePortLike {
  readonly posted: unknown[] = [];
  private readonly messageListeners: Array<(msg: unknown) => void> = [];
  private readonly disconnectListeners: Array<() => void> = [];
  disconnected = false;

  postMessage(message: unknown): void {
    this.posted.push(message);
  }

  disconnect(): void {
    this.disconnected = true;
  }

  onMessage = {
    addListener: (cb: (msg: unknown) => void) => {
      this.messageListeners.push(cb);
    },
  };

  onDisconnect = {
    addListener: (cb: () => void) => {
      this.disconnectListeners.push(cb);
    },
  };

  emitMessage(msg: unknown): void {
    for (const cb of this.messageListeners) cb(msg);
  }

  emitDisconnect(): void {
    this.disconnected = true;
    for (const cb of this.disconnectListeners) cb();
  }
}

describe("NativeMessagingManager IPC, <1MB chunking, streaming & reconnect", () => {
  it("splits >1 MB outbound requests into <1 MB chunks and reassembles chunked responses", async () => {
    const port = new MockNativePort();
    const manager = new NativeMessagingManager({
      connectNative: () => port,
    });

    const largeText = "LEGAL_CLAUSE_".repeat(120_000); // ~1.56 MB
    const req: RequestEnvelope = {
      request_id: "req-large-1",
      session_id: "sess-1",
      action: "anonymize_text",
      params: { text: largeText },
    };

    const promise = manager.sendRequest(req);

    // Outbound request must have been split into multiple <1 MB ChunkFrames.
    expect(port.posted.length).toBeGreaterThanOrEqual(3);
    for (const frame of port.posted) {
      const wire = frame as WireFrame;
      expect(wire.frame_type).toBe("chunk");
      expect(JSON.stringify(wire).length).toBeLessThan(MAX_NATIVE_MESSAGE_BYTES);
    }

    // Simulate chunked response >1 MB coming back from the Rust host.
    const bigMasked = "[[PERSON_1]] ".repeat(110_000);
    const hostResp: HostMessage = {
      kind: "response",
      request_id: "req-large-1",
      ok: true,
      data: {
        type: "anonymized",
        value: {
          masked_text: bigMasked,
          entities: [],
          preserved_dates_count: 2,
          pages_processed: 1,
          ocr_escalated_pages: [],
          cache_hit: false,
        },
      },
    };

    const responseChunks = encodeWireFrames(hostResp, "resp-tx-1");
    expect(responseChunks.length).toBeGreaterThanOrEqual(2);
    // Deliver out-of-order to verify reassembler resilience.
    for (const chunk of [...responseChunks].reverse()) {
      port.emitMessage(chunk);
    }

    const resolved = await promise;
    expect(resolved.ok).toBe(true);
    expect(resolved.data?.type).toBe("anonymized");
    if (resolved.data?.type === "anonymized") {
      expect(resolved.data.value.masked_text).toBe(bigMasked);
    }
  });

  it("routes push-based StreamEvents to listeners and sidepanel broadcast", async () => {
    const port = new MockNativePort();
    const broadcast = vi.fn();
    const receivedStreams: StreamEvent[] = [];

    const manager = new NativeMessagingManager({
      connectNative: () => port,
      broadcastToSidepanel: broadcast,
    });
    manager.onStream((ev) => receivedStreams.push(ev));

    const reqPromise = manager.sendRequest({
      request_id: "req-stream-1",
      session_id: "sess-1",
      action: "anonymize_pdf",
      params: { filename: "brief.pdf", pdf_base64: "JVBERi0xLjQ=" },
    });

    const stream1: HostMessage = {
      kind: "stream",
      request_id: "req-stream-1",
      stage: "escalating_ocr_dpi",
      percent: 45,
      message: "Re-rendered page 2/4 at 300 DPI",
      current_page: 2,
      total_pages: 4,
    };
    port.emitMessage({ frame_type: "single", payload: stream1 });

    const finalResp: HostMessage = {
      kind: "response",
      request_id: "req-stream-1",
      ok: true,
      data: {
        type: "anonymized",
        value: {
          masked_text: "Masked PDF text",
          entities: [],
          preserved_dates_count: 1,
          pages_processed: 4,
          ocr_escalated_pages: [2],
          cache_hit: false,
        },
      },
    };
    port.emitMessage({ frame_type: "single", payload: finalResp });

    const res = await reqPromise;
    expect(res.ok).toBe(true);
    expect(receivedStreams).toHaveLength(1);
    expect(receivedStreams[0]?.stage).toBe("escalating_ocr_dpi");
    expect(broadcast).toHaveBeenCalledWith({
      type: "lps:stream",
      event: stream1,
    });
  });

  it("recovers cleanly after host disconnect and auto-reconnects on schedule", async () => {
    const ports: MockNativePort[] = [];
    const scheduled: Array<() => void> = [];

    const manager = new NativeMessagingManager({
      connectNative: () => {
        const p = new MockNativePort();
        ports.push(p);
        return p;
      },
      scheduleReconnect: (fn) => {
        scheduled.push(fn);
      },
      getLastErrorMessage: () => "Host crashed",
    });

    const failingReq = manager.sendRequest({
      request_id: "req-before-drop",
      session_id: "sess-1",
      action: "health",
    });

    expect(ports).toHaveLength(1);
    ports[0]!.emitDisconnect();

    await expect(failingReq).rejects.toThrow("Host crashed");
    expect(manager.isConnected).toBe(false);
    expect(scheduled).toHaveLength(1);

    // Trigger scheduled reconnect
    scheduled[0]!();
    expect(ports).toHaveLength(2);
    expect(manager.isConnected).toBe(true);

    // Subsequent request succeeds on fresh port.
    const nextReq = manager.sendRequest({
      request_id: "req-after-reconnect",
      session_id: "sess-1",
      action: "health",
    });
    ports[1]!.emitMessage({
      frame_type: "single",
      payload: {
        kind: "response",
        request_id: "req-after-reconnect",
        ok: true,
        data: {
          type: "health",
          value: {
            status: "ok",
            version: "5.0.0",
            uptime_secs: 1,
            ner_backend: "mock",
            ocr_backend: "mock",
            vault_encrypted: true,
            os_platform: "windows",
          },
        },
      } satisfies HostMessage,
    });

    const healthResp = await nextReq;
    expect(healthResp.ok).toBe(true);
  });

  it("backs off exponentially across consecutive immediate disconnects and resets after a valid frame", () => {
    const ports: MockNativePort[] = [];
    const delays: number[] = [];
    const callbacks: Array<() => void> = [];

    const manager = new NativeMessagingManager({
      connectNative: () => {
        const p = new MockNativePort();
        ports.push(p);
        return p;
      },
      scheduleReconnect: (fn, delayMs) => {
        delays.push(delayMs);
        callbacks.push(fn);
      },
    });

    manager.connect();
    ports[0]!.emitDisconnect();
    callbacks[0]!();
    ports[1]!.emitDisconnect();
    callbacks[1]!();
    ports[2]!.emitDisconnect();

    expect(delays).toEqual([500, 1000, 2000]);

    // After reconnect receives a valid host frame, backoff resets to 500ms.
    callbacks[2]!();
    ports[3]!.emitMessage({
      frame_type: "single",
      payload: {
        kind: "stream",
        request_id: "r-ok",
        stage: "complete",
        percent: 100,
        message: "ok",
      } satisfies HostMessage,
    });
    ports[3]!.emitDisconnect();
    expect(delays[3]).toBe(500);
  });

  it("restricts native vault requests to isolated extension pages only", () => {
    const extId = "abcdefghijklmnopabcdefghijklmnop";
    const baseUrl = `chrome-extension://${extId}/`;

    expect(
      isAuthorizedNativeSender(
        { id: extId, url: `${baseUrl}sidepanel/index.html` },
        extId,
        baseUrl
      )
    ).toBe(true);

    // Content script on a host LLM tab has `sender.tab` set and an https:// URL -> must be rejected.
    expect(
      isAuthorizedNativeSender(
        { id: extId, url: "https://gemini.google.com/app", tab: { id: 1 } },
        extId,
        baseUrl
      )
    ).toBe(false);

    // Different extension ID -> must be rejected.
    expect(
      isAuthorizedNativeSender(
        { id: "other-ext-id", url: `${baseUrl}sidepanel/index.html` },
        extId,
        baseUrl
      )
    ).toBe(false);
  });
});
