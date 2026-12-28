import { afterEach, describe, expect, it, vi } from "vitest";
import {
  NativeMessagingManager,
  type EngineLifecycleState,
  type NativePortLike,
} from "../src/background.js";
import { StructuredLogger } from "../src/shared/logger.js";

function createFakePort() {
  let onMsg: ((msg: unknown) => void) | null = null;
  let onDisc: (() => void) | null = null;
  let disconnected = false;
  const posted: unknown[] = [];

  const port: NativePortLike = {
    postMessage: (m) => posted.push(m),
    disconnect: () => {
      disconnected = true;
      onDisc?.();
    },
    onMessage: {
      addListener: (cb) => {
        onMsg = cb;
      },
    },
    onDisconnect: {
      addListener: (cb) => {
        onDisc = cb;
      },
    },
  };

  return {
    port,
    posted,
    isDisconnected: () => disconnected,
    emitMessage: (m: unknown) => onMsg?.(m),
    emitDisconnect: () => onDisc?.(),
  };
}

function mountHeaderAndDiagDom(): void {
  document.body.innerHTML = `
    <span id="ext-version-badge" class="shield-badge">LPS v5.2.0</span>
    <span id="host-status-pill" class="status-pill">Starting...</span>
    <button id="engine-toggle-btn" type="button">Stop</button>
    <span id="tab-status-banner">Checking active tab...</span>
    <span id="ocr-status-badge">Checking OCR...</span>
    <span id="entity-count-badge">0 entities masked</span>
    <div id="drop-zone"></div>
    <input id="file-input" type="file" multiple />
    <button id="browse-file-btn" type="button">Select</button>
    <textarea id="raw-input"></textarea>
    <input id="ai-token-note-toggle" type="checkbox" checked />
    <button id="sanitize-chatbox-btn" type="button">Sanitize Chat Box</button>
    <button id="mask-text-btn" type="button">Mask Text</button>
    <div id="progress-box" class="hidden">
      <span id="progress-label"></span>
      <span id="progress-percent"></span>
      <div id="progress-fill"></div>
    </div>
    <button id="mode-pills-btn" class="active" type="button">Pills</button>
    <button id="mode-text-btn" type="button">Text</button>
    <span id="preserved-dates-badge">0 dates preserved</span>
    <div id="pills-review"></div>
    <textarea id="text-review" class="hidden"></textarea>
    <button id="insert-safe-btn" type="button" disabled>Insert into Chat</button>
    <button id="safe-copy-masked-btn" type="button" disabled>Safe Copy</button>
    <button id="clear-review-btn" type="button">Clear</button>
    <p id="mirror-context-label"></p>
    <div id="mirror-list"></div>
    <button id="capture-thread-btn" type="button">Capture</button>
    <select id="handoff-mode-select"><option value="compact">Compact</option></select>
    <button id="generate-handoff-btn" type="button">Brief</button>
    <p id="checkpoint-meta"></p>
    <textarea id="handoff-output"></textarea>
    <button id="insert-handoff-btn" type="button">Insert</button>
    <button id="copy-handoff-btn" type="button">Copy</button>
    <input id="vault-search" />
    <button id="refresh-vault-btn" type="button">Refresh</button>
    <form id="custom-term-form">
      <input id="custom-term-input" />
      <select id="custom-term-type"><option value="PERSON">PERSON</option></select>
    </form>
    <div id="vault-list"></div>
    <pre id="diagnostics-output"></pre>
    <button id="run-diagnostics-btn" type="button">Run Self-Test</button>
    <button id="restart-engine-btn" type="button">Restart Engine</button>
    <button id="check-health-btn" type="button">Check Health</button>
    <button id="copy-diagnostics-btn" type="button">Copy Report</button>
    <button id="reset-case-btn" type="button">Reset</button>
    <select id="log-scope-filter">
      <option value="tab">Current Tab</option>
      <option value="all">All Tabs</option>
    </select>
    <button id="clear-logs-btn" type="button">Clear Logs</button>
    <pre id="activity-log-output"></pre>
    <div id="toast" class="hidden"></div>
  `;
}

async function flushUi(): Promise<void> {
  await new Promise((r) => setTimeout(r, 30));
}

describe("Built-in Engine Lifecycle (Auto-Start, Start/Stop/Restart)", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    delete (globalThis as Record<string, unknown>).chrome;
  });

  it("unit: start/stop/restart state machine prevents reconnects when stopped and blocks sendRequest", async () => {
    const ports: ReturnType<typeof createFakePort>[] = [];
    const broadcasts: unknown[] = [];
    const reconnects: Array<() => void> = [];
    const logger = new StructuredLogger(50);

    const manager = new NativeMessagingManager({
      connectNative: () => {
        const fake = createFakePort();
        ports.push(fake);
        return fake.port;
      },
      broadcastToSidepanel: (m) => broadcasts.push(m),
      scheduleReconnect: (fn) => reconnects.push(fn),
      logger,
    });

    expect(manager.getState().status).toBe("stopped");

    // 1. Start engine (remains "starting" until host proves alive with a valid frame)
    manager.start();
    expect(ports).toHaveLength(1);
    expect(manager.getState()).toMatchObject({
      status: "starting",
      connected: true,
      manuallyStopped: false,
    });

    ports[0]!.emitMessage({
      frame_type: "single",
      payload: {
        kind: "response",
        request_id: "r-health",
        ok: true,
      },
    });
    expect(manager.getState()).toMatchObject({
      status: "running",
      connected: true,
      manuallyStopped: false,
    });

    // 2. Stop engine -> disconnects port, schedules ZERO reconnects, blocks sendRequest
    manager.stop();
    expect(ports[0]!.isDisconnected()).toBe(true);
    expect(reconnects).toHaveLength(0);
    expect(manager.getState()).toMatchObject({
      status: "stopped",
      connected: false,
      manuallyStopped: true,
    });

    await expect(
      manager.sendRequest({
        request_id: "r-stopped",
        session_id: "s1",
        action: "health",
      })
    ).rejects.toThrow("Engine is stopped");

    // 3. Restart engine -> spawns a fresh native port
    manager.restart();
    expect(ports).toHaveLength(2);
    expect(manager.getState()).toMatchObject({
      status: "starting",
      connected: true,
      manuallyStopped: false,
    });

    expect(logger.getEntries().some((e) => e.event === "engine_started")).toBe(true);
    expect(logger.getEntries().some((e) => e.event === "engine_stopped")).toBe(true);
    expect(logger.getEntries().some((e) => e.event === "engine_restarting")).toBe(true);
    expect(broadcasts.some((b) => (b as { type?: string }).type === "lps:engine_state")).toBe(true);
  });

  it("E2E: opening Side Panel auto-starts engine, and header Stop / Start / Restart buttons control lifecycle", async () => {
    mountHeaderAndDiagDom();

    let state: EngineLifecycleState = {
      status: "stopped",
      connected: false,
      manuallyStopped: false,
      reconnectAttempts: 0,
      lastError: null,
      startedAt: null,
    };
    const lifecycleCalls: string[] = [];

    (globalThis as Record<string, unknown>).chrome = {
      runtime: {
        getManifest: () => ({ version: "5.2.0" }),
        onMessage: { addListener: vi.fn(), removeListener: vi.fn() },
        sendMessage: vi.fn(async (msg: Record<string, unknown>) => {
          if (msg.type === "lps:engine_status") {
            lifecycleCalls.push("status");
            return { ok: true, state };
          }
          if (msg.type === "lps:engine_start") {
            lifecycleCalls.push("start");
            state = {
              ...state,
              status: "running",
              connected: true,
              manuallyStopped: false,
              startedAt: new Date().toISOString(),
            };
            return { ok: true, state };
          }
          if (msg.type === "lps:engine_stop") {
            lifecycleCalls.push("stop");
            state = {
              ...state,
              status: "stopped",
              connected: false,
              manuallyStopped: true,
              startedAt: null,
            };
            return { ok: true, state };
          }
          if (msg.type === "lps:engine_restart") {
            lifecycleCalls.push("restart");
            state = {
              ...state,
              status: "running",
              connected: true,
              manuallyStopped: false,
              startedAt: new Date().toISOString(),
            };
            return { ok: true, state };
          }
          if (msg.type === "lps:get_logs") return { ok: true, entries: [] };
          const req = msg.request as { action: string } | undefined;
          if (req?.action === "health") {
            if (!state.connected) return { ok: false, error: "Engine is stopped" };
            return {
              ok: true,
              response: {
                kind: "response",
                request_id: "h1",
                ok: true,
                data: {
                  type: "health",
                  value: {
                    status: "ok",
                    version: "5.0.0",
                    os_platform: "windows",
                    vault_encrypted: true,
                    ner_backend: "gliner_int8_onnx",
                    ocr_backend: "paddleocr_v4_onnx",
                    uptime_secs: 5,
                  },
                },
              },
            };
          }
          if (req?.action === "vault_list") {
            return {
              ok: true,
              response: {
                kind: "response",
                request_id: "v1",
                ok: true,
                data: { type: "vault_entries", value: { entries: [] } },
              },
            };
          }
          return { ok: true, response: { kind: "response", request_id: "x", ok: true } };
        }),
      },
      tabs: {
        query: vi.fn(async () => [{ id: 101, url: "https://claude.ai/chat/1" }]),
        sendMessage: vi.fn(async () => ({
          ok: true,
          provider: "claude",
          composerFound: true,
          assistantMessageCount: 0,
          version: "5.2.0",
        })),
        onActivated: { addListener: vi.fn(), removeListener: vi.fn() },
        onUpdated: { addListener: vi.fn(), removeListener: vi.fn() },
        onRemoved: { addListener: vi.fn(), removeListener: vi.fn() },
      },
    };

    const { wireUi } = await import("../src/sidepanel/main.js");
    wireUi();
    await flushUi();

    // 1. Auto-started on Side Panel open!
    expect(lifecycleCalls).toEqual(["status", "start"]);
    expect(document.getElementById("ext-version-badge")!.textContent).toBe("LPS v5.2.0");
    expect(document.getElementById("host-status-pill")!.textContent).toBe("Host Ready (5.0.0)");
    expect(document.getElementById("engine-toggle-btn")!.textContent).toBe("Stop");

    // 2. Click Stop -> cleanly stops engine and switches button to Start Engine
    document.getElementById("engine-toggle-btn")!.click();
    await flushUi();
    expect(lifecycleCalls).toContain("stop");
    expect(document.getElementById("host-status-pill")!.textContent).toBe("Engine Stopped");
    expect(document.getElementById("engine-toggle-btn")!.textContent).toBe("Start Engine");

    // 3. Click Start Engine -> restarts background engine and restores Host Ready
    document.getElementById("engine-toggle-btn")!.click();
    await flushUi();
    expect(lifecycleCalls.filter((c) => c === "start")).toHaveLength(2);
    expect(document.getElementById("host-status-pill")!.textContent).toBe("Host Ready (5.0.0)");
    expect(document.getElementById("engine-toggle-btn")!.textContent).toBe("Stop");

    // 4. Click Restart Engine in Diagnostics
    document.getElementById("restart-engine-btn")!.click();
    await flushUi();
    expect(lifecycleCalls).toContain("restart");
    expect(document.getElementById("host-status-pill")!.textContent).toBe("Host Ready (5.0.0)");
  });
});
