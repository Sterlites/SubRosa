import { afterEach, describe, expect, it, vi } from "vitest";
import { ClaudeAdapter } from "../src/adapters/claude.js";
import { GeminiAdapter } from "../src/adapters/gemini.js";
import { ChatGptAdapter } from "../src/adapters/chatgpt.js";
import { ContentController } from "../src/content.js";
import { TabContextStore, resolveAgentProfile } from "../src/sidepanel/tab_context.js";

function mountSidePanelDom(): void {
  document.body.innerHTML = `
    <span id="ext-version-badge" class="shield-badge">LPS v5.3.0</span>
    <span id="host-status-pill">Connecting...</span>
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
    <input id="user-prompt-input" type="text" value="" />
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

describe("Per-Tab Context Isolation & Contextual Agent Adaptation", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    delete (globalThis as Record<string, unknown>).chrome;
  });

  it("resolves distinct AgentProfiles for Claude, Gemini, ChatGPT, and unsupported sites", () => {
    expect(resolveAgentProfile("https://claude.ai/chat/123").profile).toMatchObject({
      key: "claude",
      label: "Claude",
      supported: true,
      insertCta: "Insert into Claude",
      sanitizeCta: "Sanitize Claude Box",
    });
    expect(resolveAgentProfile("https://gemini.google.com/app/abc").profile).toMatchObject({
      key: "gemini",
      label: "Gemini",
      supported: true,
      insertCta: "Insert into Gemini",
    });
    expect(resolveAgentProfile("https://chatgpt.com/c/999").profile).toMatchObject({
      key: "chatgpt",
      label: "ChatGPT",
      supported: true,
      insertCta: "Insert into ChatGPT",
    });
    expect(resolveAgentProfile("https://example.com/article").profile).toMatchObject({
      key: "unsupported",
      supported: false,
    });
  });

  it("isolates TabContextStore state per tabId (including userPrompt) and cleans up closed tabs", () => {
    const store = new TabContextStore();
    const claude = store.setActiveTab(101, "https://claude.ai/chat/1");
    claude.maskedText = "Claude [[PERSON_1]]";
    claude.rawInput = "Claude raw";
    claude.userPrompt = "Summarize the notice";

    const gemini = store.setActiveTab(202, "https://gemini.google.com/app/2");
    expect(gemini.maskedText).toBe("");
    expect(gemini.rawInput).toBe("");
    expect(gemini.userPrompt).toBe("");
    gemini.maskedText = "Gemini [[ORG_1]]";
    gemini.userPrompt = "List key dates";

    expect(store.getTab(101)?.maskedText).toBe("Claude [[PERSON_1]]");
    expect(store.getTab(101)?.userPrompt).toBe("Summarize the notice");
    expect(store.getTab(202)?.maskedText).toBe("Gemini [[ORG_1]]");
    expect(store.getTab(202)?.userPrompt).toBe("List key dates");

    store.removeTab(202);
    expect(store.getTab(202)).toBeUndefined();
    expect(store.getTab(101)?.maskedText).toBe("Claude [[PERSON_1]]");
  });

  it("composeFinalSendText places Instruction below Privacy Notice and preserves clean output", async () => {
    const { composeFinalSendText } = await import("../src/sidepanel/main.js");

    const withNotice =
      "[Privacy Notice: Sensitive client identifiers...]\n\nAgreement between [[PERSON_1]] and [[ORG_1]].";
    expect(composeFinalSendText("", withNotice)).toBe(withNotice);
    expect(composeFinalSendText("Summarize risks", withNotice)).toBe(
      "[Privacy Notice: Sensitive client identifiers...]\n\nInstruction: Summarize risks\n\nAgreement between [[PERSON_1]] and [[ORG_1]]."
    );

    const withoutNotice = "Agreement between [[PERSON_1]] and [[ORG_1]].";
    expect(composeFinalSendText("Draft reply", withoutNotice)).toBe(
      "Instruction: Draft reply\n\nAgreement between [[PERSON_1]] and [[ORG_1]]."
    );
  });

  it("E2E: interacts with Claude, switches across Gemini/ChatGPT/unsupported tabs with full isolation & structured logs", async () => {
    mountSidePanelDom();

    // Create 3 real host DOMs with real ContentControllers
    const claudeDoc = document.implementation.createHTMLDocument("Claude");
    claudeDoc.body.innerHTML = `<main><div class="ProseMirror" contenteditable="true"></div></main>`;
    const geminiDoc = document.implementation.createHTMLDocument("Gemini");
    geminiDoc.body.innerHTML = `<main><rich-textarea><div class="ql-editor" contenteditable="true"></div></rich-textarea></main>`;
    const chatgptDoc = document.implementation.createHTMLDocument("ChatGPT");
    chatgptDoc.body.innerHTML = `<main><div id="prompt-textarea" contenteditable="true"></div></main>`;

    const controllers = new Map<number, ContentController>([
      [101, new ContentController({ doc: claudeDoc, adapter: new ClaudeAdapter(), sendMessage: () => {} })],
      [202, new ContentController({ doc: geminiDoc, adapter: new GeminiAdapter(), sendMessage: () => {} })],
      [303, new ContentController({ doc: chatgptDoc, adapter: new ChatGptAdapter(), sendMessage: () => {} })],
    ]);

    const tabRegistry = new Map<number, { id: number; url: string }>([
      [101, { id: 101, url: "https://claude.ai/chat/case-a" }],
      [202, { id: 202, url: "https://gemini.google.com/app/case-b" }],
      [303, { id: 303, url: "https://chatgpt.com/c/case-c" }],
      [404, { id: 404, url: "https://example.com/news" }],
    ]);

    let activeTabId = 101;
    let onActivatedCb: ((info: { tabId: number }) => void) | null = null;
    let onRemovedCb: ((tabId: number) => void) | null = null;
    let runtimeOnMessageCb:
      | ((msg: unknown, sender?: { tab?: { id?: number } }) => void)
      | null = null;

    (globalThis as Record<string, unknown>).chrome = {
      runtime: {
        getManifest: () => ({ version: "5.3.0" }),
        onMessage: {
          addListener: vi.fn((cb) => {
            runtimeOnMessageCb = cb;
          }),
          removeListener: vi.fn(),
        },
        sendMessage: vi.fn(async (msg: Record<string, unknown>) => {
          if (msg.type === "lps:get_logs") {
            return { ok: true, entries: [] };
          }
          if (msg.type === "lps:clear_logs") {
            return { ok: true };
          }
          const req = msg.request as { action: string; params?: Record<string, unknown> };
          if (req.action === "health") {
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
                    uptime_secs: 10,
                  },
                },
              },
            };
          }
          if (req.action === "vault_list") {
            return {
              ok: true,
              response: {
                kind: "response",
                request_id: "v1",
                ok: true,
                data: {
                  type: "vault_entries",
                  value: {
                    entries: [
                      {
                        token: "[[PERSON_1]]",
                        entity_type: "PERSON",
                        plaintext: "Aarav Sharma",
                        usage_count: 2,
                      },
                      {
                        token: "[[ORG_1]]",
                        entity_type: "ORG",
                        plaintext: "Vanguard Legal LLP",
                        usage_count: 1,
                      },
                    ],
                  },
                },
              },
            };
          }
          if (req.action === "anonymize_text") {
            const raw = String(req.params?.text ?? "");
            const masked = raw
              .replaceAll("Aarav Sharma", "[[PERSON_1]]")
              .replaceAll("Vanguard Legal LLP", "[[ORG_1]]");
            return {
              ok: true,
              response: {
                kind: "response",
                request_id: "a1",
                ok: true,
                data: {
                  type: "anonymized",
                  value: {
                    masked_text: masked,
                    entities: [
                      {
                        token: masked.includes("[[PERSON_1]]") ? "[[PERSON_1]]" : "[[ORG_1]]",
                        entity_type: masked.includes("[[PERSON_1]]") ? "PERSON" : "ORG",
                        start: 0,
                        end: 12,
                        confidence: 0.99,
                        source: "gliner",
                        preview_hint: "A***",
                      },
                    ],
                    preserved_dates_count: 0,
                    ai_token_note_applied: false,
                  },
                },
              },
            };
          }
          return { ok: true, response: { kind: "response", request_id: "x", ok: true } };
        }),
      },
      tabs: {
        query: vi.fn(async () => [tabRegistry.get(activeTabId)!]),
        sendMessage: vi.fn(async (tabId: number, msg: Record<string, unknown>) => {
          const ctrl = controllers.get(tabId);
          if (!ctrl) throw new Error("Could not establish connection. Receiving end does not exist.");
          if (msg.type === "lps:ping") {
            return {
              ok: true,
              provider: ctrl.captureConversationTurns().provider,
              composerFound: ctrl.hasComposer(),
              assistantMessageCount: ctrl.getAssistantMessageCount(),
              version: "5.3.0",
            };
          }
          if (msg.type === "lps:insert_safe_text" && typeof msg.text === "string") {
            return { ok: ctrl.insertSafeText(msg.text) };
          }
          if (msg.type === "lps:read_composer") {
            return { ok: true, text: ctrl.readComposerText() };
          }
          if (msg.type === "lps:capture_thread") {
            return { ok: true, ...ctrl.captureConversationTurns() };
          }
          return { ok: false };
        }),
        onActivated: {
          addListener: vi.fn((cb) => {
            onActivatedCb = cb;
          }),
          removeListener: vi.fn(),
        },
        onUpdated: {
          addListener: vi.fn(),
          removeListener: vi.fn(),
        },
        onRemoved: {
          addListener: vi.fn((cb) => {
            onRemovedCb = cb;
          }),
          removeListener: vi.fn(),
        },
      },
    };

    const { wireUi, getTabContextStore, getStructuredLogger } = await import(
      "../src/sidepanel/main.js"
    );
    wireUi();
    await flushUi();

    // 1. Live manifest version is stamped into header badge
    expect(document.getElementById("ext-version-badge")!.textContent).toBe("LPS v5.3.0");

    // 2. Claude Tab (101) contextual UI + Mask + Optional Instruction + Insert into real Claude ProseMirror DOM
    expect(document.getElementById("tab-status-banner")!.textContent).toBe(
      "Claude • Tab #101 • Ready"
    );
    expect(document.getElementById("insert-safe-btn")!.textContent).toBe("Insert into Claude");
    expect(document.getElementById("sanitize-chatbox-btn")!.textContent).toBe("Sanitize Claude Box");

    const rawInput = document.getElementById("raw-input") as HTMLTextAreaElement;
    const promptInput = document.getElementById("user-prompt-input") as HTMLInputElement;
    rawInput.value = "Draft notice for Aarav Sharma.";
    rawInput.dispatchEvent(new Event("input"));
    document.getElementById("mask-text-btn")!.click();
    await flushUi();

    promptInput.value = "Summarize the key legal obligations.";
    promptInput.dispatchEvent(new Event("input"));

    document.getElementById("insert-safe-btn")!.click();
    await flushUi();
    expect(claudeDoc.querySelector(".ProseMirror")!.textContent).toContain(
      "Instruction: Summarize the key legal obligations."
    );
    expect(claudeDoc.querySelector(".ProseMirror")!.textContent).toContain("[[PERSON_1]]");
    expect(claudeDoc.querySelector(".ProseMirror")!.textContent).not.toContain("Aarav Sharma");

    // Simulate Claude assistant delta for Tab 101
    runtimeOnMessageCb!(
      {
        type: "lps:assistant_delta",
        provider: "claude",
        messageId: "c-msg-1",
        maskedText: "Claude reply for [[PERSON_1]]",
        timestamp: Date.now(),
      },
      { tab: { id: 101 } }
    );
    expect(document.getElementById("mirror-list")!.textContent).toContain("Aarav Sharma");

    // 3. Switch to Gemini Tab (202) -> verify strict isolation + contextual adaptation
    activeTabId = 202;
    onActivatedCb!({ tabId: 202 });
    await flushUi();

    expect(document.getElementById("tab-status-banner")!.textContent).toBe(
      "Gemini • Tab #202 • Ready"
    );
    expect(document.getElementById("insert-safe-btn")!.textContent).toBe("Insert into Gemini");
    expect(rawInput.value).toBe("");
    expect(promptInput.value).toBe("");
    expect((document.getElementById("text-review") as HTMLTextAreaElement).value).toBe("");
    // Tab 101's Live Mirror must NOT bleed into Tab 202
    expect(document.getElementById("mirror-list")!.textContent).not.toContain("Aarav Sharma");

    // Background Claude delta arriving from Tab 101 while Tab 202 is active must NOT leak into Tab 202 DOM
    runtimeOnMessageCb!(
      {
        type: "lps:assistant_delta",
        provider: "claude",
        messageId: "c-msg-2",
        maskedText: "Second Claude turn for [[PERSON_1]]",
        timestamp: Date.now(),
      },
      { tab: { id: 101 } }
    );
    expect(document.getElementById("mirror-list")!.textContent).not.toContain(
      "Second Claude turn"
    );

    // Mask and insert on Gemini Tab 202
    rawInput.value = "Review filing for Vanguard Legal LLP.";
    rawInput.dispatchEvent(new Event("input"));
    document.getElementById("mask-text-btn")!.click();
    await flushUi();
    document.getElementById("insert-safe-btn")!.click();
    await flushUi();
    expect(geminiDoc.querySelector(".ql-editor")!.textContent).toContain("[[ORG_1]]");

    // 4. Switch to ChatGPT Tab (303) -> adapts to ChatGPT
    activeTabId = 303;
    onActivatedCb!({ tabId: 303 });
    await flushUi();
    expect(document.getElementById("tab-status-banner")!.textContent).toBe(
      "ChatGPT • Tab #303 • Ready"
    );
    expect(document.getElementById("insert-safe-btn")!.textContent).toBe("Insert into ChatGPT");

    // 5. Switch to Unsupported Tab (404) -> disables agent-specific CTAs clearly
    activeTabId = 404;
    onActivatedCb!({ tabId: 404 });
    await flushUi();
    expect(document.getElementById("tab-status-banner")!.textContent).toContain(
      "Unsupported (example.com)"
    );
    expect((document.getElementById("sanitize-chatbox-btn") as HTMLButtonElement).disabled).toBe(
      true
    );
    expect((document.getElementById("capture-thread-btn") as HTMLButtonElement).disabled).toBe(true);

    // 6. Switch back to Claude Tab (101) -> original state + prompt + background delta are intact!
    activeTabId = 101;
    onActivatedCb!({ tabId: 101 });
    await flushUi();
    expect(rawInput.value).toBe("Draft notice for Aarav Sharma.");
    expect(promptInput.value).toBe("Summarize the key legal obligations.");
    expect((document.getElementById("text-review") as HTMLTextAreaElement).value).toContain(
      "[[PERSON_1]]"
    );
    expect(document.getElementById("mirror-list")!.textContent).toContain("Second Claude turn");

    // 7. Close Tab 202 -> cleaned up from store
    onRemovedCb!(202);
    expect(getTabContextStore().getTab(202)).toBeUndefined();
    expect(getTabContextStore().getTab(101)).toBeDefined();

    // 8. Structured logs recorded tab switches and actions
    const logs = getStructuredLogger().getEntries();
    expect(logs.some((e) => e.event === "tab_switched")).toBe(true);
    expect(logs.some((e) => e.event === "insert_safe_ok" && e.provider === "claude")).toBe(true);
    expect(logs.some((e) => e.event === "insert_safe_ok" && e.provider === "gemini")).toBe(true);
  });
});
