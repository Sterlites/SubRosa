/// <reference types="vite/client" />
import { beforeEach, describe, expect, it, vi } from "vitest";
import indexHtml from "../src/sidepanel/index.html?raw";
import { combineFileAnonymizeResults } from "../src/sidepanel/batch.js";
import type { RequestEnvelope, ResponseEnvelope, StreamEvent } from "../src/shared/types.js";

const BODY_HTML =
  indexHtml
    .match(/<body>([\s\S]*)<\/body>/i)?.[1]
    ?.replace(/<script[\s\S]*?<\/script>/gi, "") ?? "";

function installChromeMock(
  onNative: (req: RequestEnvelope, emitStream: (ev: StreamEvent) => void) => Promise<{
    ok: boolean;
    response?: ResponseEnvelope;
    error?: string;
  }>
) {
  const listeners: Array<(msg: unknown) => void> = [];
  const emitStream = (ev: StreamEvent) => {
    for (const l of listeners) {
      l({ type: "lps:stream", event: ev });
    }
  };

  (globalThis as unknown as { chrome: unknown }).chrome = {
    runtime: {
      onMessage: {
        addListener: (fn: (msg: unknown) => void) => listeners.push(fn),
        removeListener: (fn: (msg: unknown) => void) => {
          const idx = listeners.indexOf(fn);
          if (idx >= 0) listeners.splice(idx, 1);
        },
      },
      sendMessage: vi.fn(async (msg: { type: string; request: RequestEnvelope }) => {
        const req = msg.request;
        if (req.action === "health") {
          return {
            ok: true,
            response: {
              request_id: req.request_id,
              ok: true,
              data: {
                type: "health",
                value: {
                  status: "ok",
                  version: "5.0.0",
                  uptime_secs: 1,
                  ner_backend: "gliner_heuristic_fallback",
                  ocr_backend: "paddleocr_v4_unloaded",
                  vault_encrypted: true,
                  os_platform: "windows",
                },
              },
            },
          };
        }
        if (req.action === "vault_list") {
          return {
            ok: true,
            response: {
              request_id: req.request_id,
              ok: true,
              data: {
                type: "vault_entries",
                value: { entries: [], custom_terms: [], allowlisted: [] },
              },
            },
          };
        }
        if (req.action === "session_list") {
          return {
            ok: true,
            response: {
              request_id: req.request_id,
              ok: true,
              data: { type: "sessions", value: { sessions: [] } },
            },
          };
        }
        if (req.action === "thread_list") {
          return {
            ok: true,
            response: {
              request_id: req.request_id,
              ok: true,
              data: { type: "thread_checkpoints", value: { checkpoints: [] } },
            },
          };
        }
        return onNative(req, emitStream);
      }),
    },
    tabs: {
      query: vi.fn(async () => [{ id: 1 }]),
      sendMessage: vi.fn(async () => ({ ok: true })),
    },
  };
}

function makeMockFile(name: string, type: string, content: string): File {
  const bytes = new TextEncoder().encode(content);
  return {
    name,
    type,
    size: bytes.byteLength,
    arrayBuffer: async () => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength),
  } as unknown as File;
}

describe("Sidepanel error progress recovery & multi-file upload", () => {
  beforeEach(() => {
    document.body.innerHTML = BODY_HTML;
    vi.restoreAllMocks();
  });

  it("includes multiple attribute on file input", () => {
    const input = document.getElementById("file-input") as HTMLInputElement;
    expect(input.hasAttribute("multiple")).toBe(true);
  });

  it("combines multiple file results with headers and shifted entity offsets", () => {
    const combined = combineFileAnonymizeResults([
      {
        filename: "alpha.pdf",
        result: {
          masked_text: "Client [[PERSON_1]]",
          entities: [
            {
              token: "[[PERSON_1]]",
              entity_type: "PERSON",
              start: 7,
              end: 19,
              confidence: 0.95,
              source: "ner",
              preview_hint: "R***a",
            },
          ],
          preserved_dates_count: 1,
          pages_processed: 2,
          ocr_escalated_pages: [],
          cache_hit: false,
        },
      },
      {
        filename: "beta.txt",
        result: {
          masked_text: "PAN [[IN_PAN_1]]",
          entities: [
            {
              token: "[[IN_PAN_1]]",
              entity_type: "IN_PAN",
              start: 4,
              end: 16,
              confidence: 0.99,
              source: "regex",
              preview_hint: "A***F",
            },
          ],
          preserved_dates_count: 2,
          pages_processed: 1,
          ocr_escalated_pages: [1],
          cache_hit: false,
        },
      },
    ]);

    expect(combined.masked_text).toBe(
      "--- alpha.pdf ---\nClient [[PERSON_1]]\n\n--- beta.txt ---\nPAN [[IN_PAN_1]]"
    );
    expect(combined.preserved_dates_count).toBe(3);
    expect(combined.entities).toHaveLength(2);
    const e0 = combined.entities[0]!;
    const e1 = combined.entities[1]!;
    expect(combined.masked_text.slice(e0.start, e0.end)).toBe("[[PERSON_1]]");
    expect(combined.masked_text.slice(e1.start, e1.end)).toBe("[[IN_PAN_1]]");
  });

  it("marks progress bar as failed in red and displays exact backend error when AnonymizePdf returns ok:false", async () => {
    installChromeMock(async (req, emitStream) => {
      emitStream({
        request_id: req.request_id,
        stage: "parsing_pdf",
        percent: 10,
        message: "Parsing PNO_noresponse.pdf and stripping metadata",
      });
      return {
        ok: true,
        response: {
          request_id: req.request_id,
          ok: false,
          error: "Pdfium library unavailable: cannot open pdfium.dll",
        },
      };
    });

    const { processFileBatch, wireUi } = await import("../src/sidepanel/main.js");
    wireUi();

    await processFileBatch([
      {
        filename: "PNO_noresponse.pdf",
        mimeType: "application/pdf",
        bytes: new TextEncoder().encode("%PDF-1.4 broken"),
      },
    ]);

    const box = document.getElementById("progress-box")!;
    const label = document.getElementById("progress-label")!;
    const pct = document.getElementById("progress-percent")!;
    const toast = document.getElementById("toast")!;

    expect(box.classList.contains("hidden")).toBe(false);
    expect(box.classList.contains("progress-error")).toBe(true);
    expect(pct.textContent).toBe("Failed");
    expect(label.textContent).toContain("Pdfium library unavailable");
    expect(toast.textContent).toContain("Pdfium library unavailable");
  });

  it("marks progress bar as failed when AnonymizeText rejects", async () => {
    installChromeMock(async () => {
      throw new Error("Native host disconnected during AnonymizeText");
    });

    const { wireUi } = await import("../src/sidepanel/main.js");
    wireUi();

    (document.getElementById("raw-input") as HTMLTextAreaElement).value = "Secret text";
    document.getElementById("mask-text-btn")!.click();

    await vi.waitFor(() => {
      expect(document.getElementById("progress-percent")!.textContent).toBe("Failed");
    });

    const box = document.getElementById("progress-box")!;
    expect(box.classList.contains("progress-error")).toBe(true);
    expect(document.getElementById("progress-label")!.textContent).toContain(
      "Native host disconnected during AnonymizeText"
    );
  });

  it("processes multiple dropped files sequentially with File X of Y progress and combines masked previews", async () => {
    const actionsOrder: string[] = [];
    const noteFlags: Array<boolean | undefined> = [];
    const seenLabels: string[] = [];

    installChromeMock(async (req, emitStream) => {
      actionsOrder.push(req.action);
      if (req.action === "anonymize_pdf") {
        noteFlags.push(req.params.include_ai_token_note);
        seenLabels.push(document.getElementById("progress-label")!.textContent ?? "");
        emitStream({
          request_id: req.request_id,
          stage: "parsing_pdf",
          percent: 50,
          message: `Parsing ${req.params.filename}`,
        });
        seenLabels.push(document.getElementById("progress-label")!.textContent ?? "");
        return {
          ok: true,
          response: {
            request_id: req.request_id,
            ok: true,
            data: {
              type: "anonymized",
              value: {
                masked_text: "PDF client [[PERSON_1]]",
                entities: [
                  {
                    token: "[[PERSON_1]]",
                    entity_type: "PERSON",
                    start: 11,
                    end: 23,
                    confidence: 0.92,
                    source: "ner",
                    preview_hint: "R***a",
                  },
                ],
                preserved_dates_count: 1,
                pages_processed: 1,
                ocr_escalated_pages: [],
                cache_hit: false,
              },
            },
          },
        };
      }
      if (req.action === "anonymize_text") {
        noteFlags.push(req.params.include_ai_token_note);
        seenLabels.push(document.getElementById("progress-label")!.textContent ?? "");
        return {
          ok: true,
          response: {
            request_id: req.request_id,
            ok: true,
            data: {
              type: "anonymized",
              value: {
                masked_text: "TXT PAN [[IN_PAN_1]]",
                entities: [
                  {
                    token: "[[IN_PAN_1]]",
                    entity_type: "IN_PAN",
                    start: 8,
                    end: 20,
                    confidence: 0.98,
                    source: "regex",
                    preview_hint: "A***F",
                  },
                ],
                preserved_dates_count: 2,
                pages_processed: 1,
                ocr_escalated_pages: [],
                cache_hit: false,
              },
            },
          },
        };
      }
      throw new Error(`Unexpected action ${req.action}`);
    });

    const { wireUi } = await import("../src/sidepanel/main.js");
    wireUi();

    const dropZone = document.getElementById("drop-zone")!;
    const dropEvent = new Event("drop", { bubbles: true, cancelable: true }) as unknown as DragEvent;
    Object.defineProperty(dropEvent, "dataTransfer", {
      value: {
        files: [
          makeMockFile("contract.pdf", "application/pdf", "%PDF-1.4 dummy"),
          makeMockFile("notes.txt", "text/plain", "PAN ABCDE1234F"),
        ],
      },
    });
    dropZone.dispatchEvent(dropEvent);

    await vi.waitFor(() => {
      expect(
        (document.getElementById("text-review") as HTMLTextAreaElement).value
      ).toContain("--- notes.txt ---");
    });

    expect(actionsOrder).toEqual(["anonymize_pdf", "anonymize_text"]);
    expect(noteFlags).toEqual([true, false]);
    expect(seenLabels[0]).toBe("File 1 of 2: contract.pdf");
    expect(seenLabels[1]).toBe("File 1 of 2: contract.pdf — Parsing contract.pdf");
    expect(seenLabels[2]).toBe("File 2 of 2: notes.txt");

    const combined = (document.getElementById("text-review") as HTMLTextAreaElement).value;
    expect(combined).toBe(
      "--- contract.pdf ---\nPDF client [[PERSON_1]]\n\n--- notes.txt ---\nTXT PAN [[IN_PAN_1]]"
    );

    const pills = Array.from(document.querySelectorAll("#pills-review .entity-pill")).map(
      (el) => el.textContent
    );
    expect(pills).toEqual(["[[PERSON_1]]", "[[IN_PAN_1]]"]);
    expect(document.getElementById("preserved-dates-badge")!.textContent).toBe(
      "3 dates preserved"
    );
  });
});
