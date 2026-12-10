/// <reference types="vite/client" />
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ClaudeAdapter } from "../src/adapters/claude.js";
import { ContentController } from "../src/content.js";
import indexHtml from "../src/sidepanel/index.html?raw";
import type {
  RequestEnvelope,
  ResponseEnvelope,
  VaultEntryDto,
} from "../src/shared/types.js";

const BODY_HTML =
  indexHtml
    .match(/<body>([\s\S]*)<\/body>/i)?.[1]
    ?.replace(/<script[\s\S]*?<\/script>/gi, "") ?? "";

interface E2EHarnessOptions {
  activeTabUrl?: string;
  simulateMissingContentScriptOnce?: boolean;
  scannedPdfNoOcr?: boolean;
}

/**
 * Full end-to-end harness connecting the Side Panel UI, simulated Native Messaging host,
 * and a real jsdom Claude host page (`ContentController` + `ClaudeAdapter`).
 */
function createE2EHarness(options: E2EHarnessOptions = {}) {
  const hostDoc = document.implementation.createHTMLDocument("Claude");
  hostDoc.body.innerHTML = `
      <main>
        <div class="ProseMirror" contenteditable="true"></div>
        <button type="submit" aria-label="Send Message">Send</button>
      </main>`;
  const hostDom = { window: { document: hostDoc } };

  const sidepanelListeners: Array<(msg: unknown) => void> = [];
  const vaultEntries: VaultEntryDto[] = [];
  const safeCopiedPayloads: Array<{ text: string; deanonymize?: boolean }> = [];
  let contentInjected = !options.simulateMissingContentScriptOnce;

  const contentController = new ContentController({
    doc: hostDom.window.document,
    adapter: new ClaudeAdapter(),
    sendMessage: (ev) => {
      for (const listener of sidepanelListeners) {
        listener(ev);
      }
    },
  });
  contentController.start();

  const executeScriptMock = vi.fn(async () => {
    contentInjected = true;
    return [{ result: true }];
  });

  const tabsSendMessageMock = vi.fn(async (_tabId: number, msg: Record<string, unknown>) => {
    if (!contentInjected) {
      throw new Error("Could not establish connection. Receiving end does not exist.");
    }
    if (msg.type === "lps:insert_safe_text" && typeof msg.text === "string") {
      return { ok: contentController.insertSafeText(msg.text) };
    }
    if (msg.type === "lps:read_composer") {
      return { ok: true, text: contentController.readComposerText() };
    }
    if (msg.type === "lps:ping") {
      return {
        ok: true,
        provider: "claude",
        hostname: "claude.ai",
        composerFound: contentController.hasComposer(),
        assistantMessageCount: contentController.getAssistantMessageCount(),
        version: "5.0.0",
      };
    }
    if (msg.type === "lps:capture_thread") {
      return { ok: true, ...contentController.captureConversationTurns() };
    }
    return { ok: false };
  });

  function maskTextDeterministic(raw: string, includeNote: boolean) {
    let masked = raw;
    const entities: Array<{
      token: string;
      entity_type: string;
      start: number;
      end: number;
      confidence: number;
      source: string;
      preview_hint: string;
    }> = [];

    const rules: Array<[string, string, string]> = [
      ["Rajesh Sharma", "[[PERSON_1]]", "PERSON"],
      ["ABCDE1234F", "[[IN_PAN_1]]", "IN_PAN"],
    ];

    for (const [plain, token, entityType] of rules) {
      if (masked.includes(plain)) {
        masked = masked.replaceAll(plain, token);
        if (!vaultEntries.some((v) => v.token === token)) {
          vaultEntries.push({
            token,
            entity_type: entityType,
            plaintext: plain,
            created_at: "2026-12-10T00:00:00Z",
            usage_count: 1,
          });
        }
      }
    }

    const preamble = includeNote
      ? "[Privacy Notice: Preserve [[LABEL_N]] tokens.]\n\n"
      : "";
    const fullMasked = `${preamble}${masked}`;

    for (const [, token, entityType] of rules) {
      const idx = fullMasked.indexOf(token);
      if (idx >= 0) {
        entities.push({
          token,
          entity_type: entityType,
          start: idx,
          end: idx + token.length,
          confidence: 0.96,
          source: "gliner_onnx",
          preview_hint: "R***a",
        });
      }
    }

    return {
      masked_text: fullMasked,
      entities,
      preserved_dates_count: raw.includes("31 March 2026") ? 1 : 0,
      pages_processed: 1,
      ocr_escalated_pages: [],
      cache_hit: false,
    };
  }

  (globalThis as unknown as { chrome: unknown }).chrome = {
    runtime: {
      onMessage: {
        addListener: (fn: (msg: unknown) => void) => sidepanelListeners.push(fn),
        removeListener: (fn: (msg: unknown) => void) => {
          const idx = sidepanelListeners.indexOf(fn);
          if (idx >= 0) sidepanelListeners.splice(idx, 1);
        },
      },
      sendMessage: vi.fn(async (msg: { type: string; request: RequestEnvelope }) => {
        const req = msg.request;
        let response: ResponseEnvelope;

        switch (req.action) {
          case "health":
            response = {
              request_id: req.request_id,
              ok: true,
              data: {
                type: "health",
                value: {
                  status: "ok",
                  version: "5.0.0",
                  uptime_secs: 5,
                  ner_backend: "gliner_onnx_int8_cpu",
                  ocr_backend: options.scannedPdfNoOcr
                    ? "paddleocr_v4_unloaded"
                    : "paddleocr_v4_onnx",
                  vault_encrypted: true,
                  os_platform: "windows",
                },
              },
            };
            break;
          case "vault_list":
            response = {
              request_id: req.request_id,
              ok: true,
              data: {
                type: "vault_entries",
                value: { entries: [...vaultEntries], custom_terms: [], allowlisted: [] },
              },
            };
            break;
          case "anonymize_text":
            response = {
              request_id: req.request_id,
              ok: true,
              data: {
                type: "anonymized",
                value: maskTextDeterministic(
                  req.params.text,
                  Boolean(req.params.include_ai_token_note)
                ),
              },
            };
            break;
          case "anonymize_pdf":
            if (options.scannedPdfNoOcr) {
              response = {
                request_id: req.request_id,
                ok: false,
                error:
                  "Scanned/image-only PDF (2 page(s) with no selectable text): local PaddleOCR ONNX models (paddleocr_v4_det.onnx, paddleocr_v4_rec.onnx) are not installed in models/.",
              };
            } else {
              response = {
                request_id: req.request_id,
                ok: true,
                data: {
                  type: "anonymized",
                  value: maskTextDeterministic(
                    "Notice for Rajesh Sharma (PAN ABCDE1234F) due 31 March 2026.",
                    Boolean(req.params.include_ai_token_note)
                  ),
                },
              };
            }
            break;
          case "safe_copy":
            safeCopiedPayloads.push(req.params);
            response = {
              request_id: req.request_id,
              ok: true,
              data: {
                type: "safe_copied",
                value: {
                  bytes_written: req.params.text.length,
                  cloud_history_excluded: true,
                },
              },
            };
            break;
          default:
            response = { request_id: req.request_id, ok: false, error: "Unhandled test action" };
        }

        return { ok: true, response };
      }),
    },
    tabs: {
      query: vi.fn(async () => [
        { id: 42, url: options.activeTabUrl ?? "https://claude.ai/new" },
      ]),
      sendMessage: tabsSendMessageMock,
      onActivated: { addListener: vi.fn() },
      onUpdated: { addListener: vi.fn() },
    },
    scripting: {
      executeScript: executeScriptMock,
    },
  };

  return {
    hostDom,
    contentController,
    executeScriptMock,
    tabsSendMessageMock,
    safeCopiedPayloads,
  };
}

describe("End-to-End Happy Path & Connection Recovery", () => {
  beforeEach(() => {
    document.body.innerHTML = BODY_HTML;
    vi.restoreAllMocks();
  });

  it("completes the full happy path: paste -> mask -> review pills -> insert into Claude -> live mirror restore -> safe copy", async () => {
    const harness = createE2EHarness();
    const { wireUi } = await import("../src/sidepanel/main.js");
    wireUi();

    await vi.waitFor(() => {
      expect(document.getElementById("tab-status-banner")!.textContent).toContain(
        "Connected to Claude"
      );
      expect(document.getElementById("ocr-status-badge")!.textContent).toContain(
        "Local OCR Ready"
      );
    });

    // Step 3 buttons start disabled until masked output exists.
    const insertBtn = document.getElementById("insert-safe-btn") as HTMLButtonElement;
    const copyBtn = document.getElementById("safe-copy-masked-btn") as HTMLButtonElement;
    expect(insertBtn.disabled).toBe(true);
    expect(copyBtn.disabled).toBe(true);

    // Step 1: Paste sensitive legal text and click Mask Text.
    (document.getElementById("raw-input") as HTMLTextAreaElement).value =
      "Client Rajesh Sharma (PAN ABCDE1234F) has a filing deadline of 31 March 2026.";
    document.getElementById("mask-text-btn")!.click();

    // Step 2: Verify masked pills, entity count, and Step 3 buttons enabled.
    await vi.waitFor(() => {
      expect(insertBtn.disabled).toBe(false);
    });
    expect(copyBtn.disabled).toBe(false);
    expect(document.getElementById("entity-count-badge")!.textContent).toBe("2 entities masked");
    expect(document.getElementById("preserved-dates-badge")!.textContent).toBe(
      "1 dates preserved"
    );

    const pills = Array.from(document.querySelectorAll("#pills-review .entity-pill")).map(
      (el) => el.textContent
    );
    expect(pills).toEqual(["[[PERSON_1]]", "[[IN_PAN_1]]"]);

    // Step 3: Insert masked text into Claude's ProseMirror chat box.
    insertBtn.click();
    await vi.waitFor(() => {
      expect(harness.hostDom.window.document.querySelector(".ProseMirror")!.textContent).toContain(
        "[[PERSON_1]]"
      );
    });

    // Security invariant: ZERO plaintext PII in Claude's DOM.
    const hostHtml = harness.hostDom.window.document.body.innerHTML;
    expect(hostHtml).not.toContain("Rajesh Sharma");
    expect(hostHtml).not.toContain("ABCDE1234F");
    expect(hostHtml).toContain("31 March 2026");

    // Simulate Claude replying with fuzzy drifted token `[PERSON 1]`.
    const replyEl = harness.hostDom.window.document.createElement("div");
    replyEl.className = "font-claude-message";
    replyEl.setAttribute("data-message-id", "claude-reply-1");
    replyEl.textContent = "Summary for [PERSON 1] regarding [[IN_PAN_1]]: deadline 31 March 2026.";
    harness.hostDom.window.document.querySelector("main")!.appendChild(replyEl);
    harness.contentController.scanAssistantMessages();

    // Live Mirror in isolated Side Panel restores real client name & PAN.
    await vi.waitFor(() => {
      expect(document.getElementById("mirror-list")!.textContent).toContain("Rajesh Sharma");
    });
    expect(document.getElementById("mirror-list")!.textContent).toContain("ABCDE1234F");
    expect(harness.hostDom.window.document.body.innerHTML).not.toContain("Rajesh Sharma");

    // Safe Copy button on masked output invokes cloud-safe clipboard.
    copyBtn.click();
    await vi.waitFor(() => {
      expect(harness.safeCopiedPayloads).toHaveLength(1);
    });
    expect(harness.safeCopiedPayloads[0]!.deanonymize).toBe(false);
  });

  it("auto-injects dist/content.js when an already-open Claude tab has no receiver yet", async () => {
    const harness = createE2EHarness({ simulateMissingContentScriptOnce: true });
    const { wireUi } = await import("../src/sidepanel/main.js");
    wireUi();

    // Put raw text into Claude's composer before content script is injected.
    harness.hostDom.window.document.querySelector(".ProseMirror")!.textContent =
      "Draft notice for Rajesh Sharma (PAN ABCDE1234F)";

    document.getElementById("sanitize-chatbox-btn")!.click();

    await vi.waitFor(() => {
      expect(harness.hostDom.window.document.querySelector(".ProseMirror")!.textContent).toContain(
        "[[PERSON_1]]"
      );
    });

    // Verify automatic scripting.executeScript recovery fired seamlessly.
    expect(harness.executeScriptMock).toHaveBeenCalledWith({
      target: { tabId: 42 },
      files: ["dist/content.js"],
    });
    expect(harness.hostDom.window.document.querySelector(".ProseMirror")!.textContent).not.toContain(
      "Rajesh Sharma"
    );
  });

  it("shows a clear actionable error when a scanned PDF is uploaded without PaddleOCR models", async () => {
    createE2EHarness({ scannedPdfNoOcr: true });
    const { processFileBatch, wireUi } = await import("../src/sidepanel/main.js");
    wireUi();

    await vi.waitFor(() => {
      expect(document.getElementById("ocr-status-badge")!.textContent).toContain(
        "OCR Models Missing"
      );
    });

    await processFileBatch([
      {
        filename: "oct25.pdf",
        mimeType: "application/pdf",
        bytes: new TextEncoder().encode("%PDF-1.4 scanned-image-only"),
      },
    ]);

    expect(document.getElementById("progress-box")!.classList.contains("progress-error")).toBe(true);
    expect(document.getElementById("progress-label")!.textContent).toContain(
      "Scanned/image-only PDF"
    );
    // Insert into Chat stays disabled rather than offering empty/preamble-only text.
    expect((document.getElementById("insert-safe-btn") as HTMLButtonElement).disabled).toBe(true);
  });

  it("shows a friendly message when trying to sanitize on an unsupported non-LLM tab", async () => {
    createE2EHarness({ activeTabUrl: "https://example.com/article" });
    const { wireUi } = await import("../src/sidepanel/main.js");
    wireUi();

    await vi.waitFor(() => {
      expect(document.getElementById("tab-status-banner")!.textContent).toContain(
        "Open Claude, Gemini, or ChatGPT"
      );
    });

    document.getElementById("sanitize-chatbox-btn")!.click();

    await vi.waitFor(() => {
      expect(document.getElementById("progress-box")!.classList.contains("progress-error")).toBe(
        true
      );
    });
    expect(document.getElementById("progress-label")!.textContent).toContain(
      "Open Claude, Gemini, or ChatGPT"
    );
  });

  it("runs the live Diagnostics Self-Test (Host Health + Content Script Ping + Activity Log)", async () => {
    createE2EHarness({ activeTabUrl: "https://claude.ai/chat/123" });
    const { wireUi } = await import("../src/sidepanel/main.js");
    wireUi();

    document.getElementById("run-diagnostics-btn")!.click();

    await vi.waitFor(() => {
      const diag = document.getElementById("diagnostics-output")!.textContent ?? "";
      expect(diag).toContain("content_script_ping");
      expect(diag).toContain('"composerFound": true');
    });

    const logText = document.getElementById("activity-log-output")!.textContent ?? "";
    expect(logText).toContain("Content script ping OK on Claude");
  });
});
