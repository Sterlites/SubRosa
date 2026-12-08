import { describe, expect, it, vi } from "vitest";
import { ChatGptAdapter, ClaudeAdapter, GeminiAdapter } from "../src/adapters/index.js";
import { ContentController } from "../src/content.js";
import type { AssistantDeltaEvent, DroppedFileEvent, DroppedFilesEvent } from "../src/shared/types.js";

const SECRET_PII_STRINGS = [
  "Rajesh Sharma",
  "ABCDE1234F",
  "rajesh.sharma@apexinfra.co.in",
  "Apex Infrastructure Pvt. Ltd.",
  "+91 98765 43210",
];

function assertZeroHostDomLeak(doc: Document): void {
  const html = doc.body.innerHTML;
  for (const secret of SECRET_PII_STRINGS) {
    expect(html).not.toContain(secret);
  }
}

describe("Zero-Host-DOM-Leak verification across Gemini, Claude, and ChatGPT", () => {
  it("observes Gemini DOM read-only without ever injecting plaintext PII", () => {
    document.body.innerHTML = `
      <main>
        <user-query>Summarize obligations for [[PERSON_1]] at [[ORG_1]]</user-query>
        <model-response>
          <div class="markdown" data-message-id="g-1">
            Under clause 4, [PERSON 1] must file before 31 March 2026 for [[ORG_1]].
          </div>
        </model-response>
        <rich-textarea><div contenteditable="true"></div></rich-textarea>
      </main>
    `;

    const emitted: Array<AssistantDeltaEvent | DroppedFileEvent | DroppedFilesEvent> = [];
    const controller = new ContentController({
      doc: document,
      adapter: new GeminiAdapter(),
      sendMessage: (msg) => emitted.push(msg),
    });

    controller.start();
    expect(emitted).toHaveLength(1);
    expect(emitted[0]?.type).toBe("lps:assistant_delta");

    // Explicitly insert strictly masked text (never auto-sends).
    const submitSpy = vi.fn();
    document.addEventListener("submit", submitSpy);
    const inserted = controller.insertSafeText("Follow-up regarding [[IN_PAN_1]] deadline.");
    expect(inserted).toBe(true);
    expect(submitSpy).not.toHaveBeenCalled();

    assertZeroHostDomLeak(document);
    controller.stop();
  });

  it("observes Claude DOM read-only without ever injecting plaintext PII", () => {
    document.body.innerHTML = `
      <div class="conversation">
        <div data-testid="user-message">Check [[PERSON_1]] KYC [[IN_PAN_1]]</div>
        <div data-testid="assistant-message" data-message-id="c-1">
          Verified [PERSON 1] compliance schedule.
        </div>
        <div class="ProseMirror" contenteditable="true"></div>
      </div>
    `;

    const emitted: Array<AssistantDeltaEvent | DroppedFileEvent | DroppedFilesEvent> = [];
    const controller = new ContentController({
      doc: document,
      adapter: new ClaudeAdapter(),
      sendMessage: (msg) => emitted.push(msg),
    });

    controller.start();
    expect(emitted).toHaveLength(1);

    const captured = controller.captureConversationTurns();
    expect(captured.provider).toBe("claude");
    expect(captured.turns).toHaveLength(2);

    assertZeroHostDomLeak(document);
    controller.stop();
  });

  it("observes ChatGPT DOM read-only without ever injecting plaintext PII", () => {
    document.body.innerHTML = `
      <section>
        <div data-message-author-role="user" data-message-id="u-1">
          Draft notice for [[ORG_1]]
        </div>
        <div data-message-author-role="assistant" data-message-id="a-1">
          <div class="markdown">Draft prepared for [[ORG_1]] and [PERSON 1].</div>
        </div>
        <textarea id="prompt-textarea"></textarea>
      </section>
    `;

    const emitted: Array<AssistantDeltaEvent | DroppedFileEvent | DroppedFilesEvent> = [];
    const controller = new ContentController({
      doc: document,
      adapter: new ChatGptAdapter(),
      sendMessage: (msg) => emitted.push(msg),
    });

    controller.start();
    expect(emitted).toHaveLength(1);
    expect(controller.insertSafeText("Masked prompt for [[PERSON_1]]")).toBe(true);

    const textarea = document.getElementById("prompt-textarea") as HTMLTextAreaElement;
    expect(textarea.value).toBe("Masked prompt for [[PERSON_1]]");
    assertZeroHostDomLeak(document);
    controller.stop();
  });
});
