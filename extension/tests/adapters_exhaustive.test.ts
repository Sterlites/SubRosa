import { describe, expect, it, vi } from "vitest";
import { ChatGptAdapter } from "../src/adapters/chatgpt.js";
import { ClaudeAdapter } from "../src/adapters/claude.js";
import { GeminiAdapter } from "../src/adapters/gemini.js";

describe("Exhaustive LLM Site Adapters (Claude, Gemini, ChatGPT)", () => {
  it("ClaudeAdapter handles ProseMirror, role=textbox fallback, multiline insertion, and zero auto-send", () => {
    const adapter = new ClaudeAdapter();
    expect(adapter.matchesHost("claude.ai")).toBe(true);
    expect(adapter.matchesHost("gemini.google.com")).toBe(false);

    const emptyDoc = document.implementation.createHTMLDocument("ClaudeEmpty");
    expect(adapter.hasComposer(emptyDoc)).toBe(false);
    expect(adapter.insertSafeText(emptyDoc, "[[PERSON_1]]")).toBe(false);

    const doc = document.implementation.createHTMLDocument("Claude");
    doc.body.innerHTML = `
      <main>
        <div contenteditable="true" role="textbox"></div>
        <button id="send-btn" type="submit">Send</button>
      </main>`;
    const sendSpy = vi.fn();
    doc.getElementById("send-btn")!.addEventListener("click", sendSpy);

    expect(adapter.hasComposer(doc)).toBe(true);
    expect(adapter.insertSafeText(doc, "Clause 1: [[PERSON_1]]\nClause 2: [[ORG_1]]")).toBe(true);
    expect(adapter.readComposerText(doc)).toBe("Clause 1: [[PERSON_1]]\nClause 2: [[ORG_1]]");
    expect(sendSpy).not.toHaveBeenCalled();
  });

  it("ClaudeAdapter replaces ProseMirror contents cleanly on repeated insertions without duplicating text", () => {
    const adapter = new ClaudeAdapter();
    const doc = document.implementation.createHTMLDocument("ClaudeProseMirror");
    doc.body.innerHTML = `
      <main>
        <div class="ProseMirror" contenteditable="true"><p>Old draft text</p></div>
      </main>`;

    const composer = doc.querySelector(".ProseMirror")!;
    const beforeInputSpy = vi.fn();
    composer.addEventListener("beforeinput", beforeInputSpy);

    const firstPayload =
      "[Privacy Notice: Sensitive client identifiers...]\n\nFirst draft for [[PERSON_1]].";
    const secondPayload =
      "[Privacy Notice: Sensitive client identifiers...]\n\nInstruction: Summarize this.\n\nSecond draft for [[ORG_1]].";

    expect(adapter.insertSafeText(doc, firstPayload)).toBe(true);
    expect(adapter.readComposerText(doc)).toBe(firstPayload);

    // Second insertion must cleanly replace the first without stacking/duplicating
    expect(adapter.insertSafeText(doc, secondPayload)).toBe(true);
    expect(adapter.readComposerText(doc)).toBe(secondPayload);
    expect(composer.textContent).not.toContain("Old draft text");
    expect(composer.textContent).not.toContain("First draft");
    // Must not dispatch beforeinput (which causes ProseMirror to insert a duplicate copy)
    expect(beforeInputSpy).not.toHaveBeenCalled();
  });

  it("GeminiAdapter handles rich-textarea Quill editor, multiline insertion, and turn capture", () => {
    const adapter = new GeminiAdapter();
    expect(adapter.matchesHost("gemini.google.com")).toBe(true);

    const doc = document.implementation.createHTMLDocument("Gemini");
    doc.body.innerHTML = `
      <main>
        <user-query>Review [[ORG_1]] contract</user-query>
        <model-response><div class="markdown">Analyzed [[ORG_1]] deadline 31 March 2026.</div></model-response>
        <rich-textarea><div contenteditable="true" class="ql-editor"></div></rich-textarea>
      </main>`;

    expect(adapter.hasComposer(doc)).toBe(true);
    expect(adapter.insertSafeText(doc, "Line A [[PERSON_1]]\nLine B [[IN_PAN_1]]")).toBe(true);
    expect(adapter.readComposerText(doc)).toBe("Line A [[PERSON_1]]\nLine B [[IN_PAN_1]]");

    const turns = adapter.readConversationTurns(doc);
    expect(turns).toHaveLength(2);
    expect(turns[0]!.role).toBe("user");
    expect(turns[1]!.role).toBe("assistant");
  });

  it("ChatGptAdapter handles #prompt-textarea contenteditable and deduplicates assistant messages", () => {
    const adapter = new ChatGptAdapter();
    expect(adapter.matchesHost("chatgpt.com")).toBe(true);
    expect(adapter.matchesHost("chat.openai.com")).toBe(true);

    const doc = document.implementation.createHTMLDocument("ChatGPT");
    doc.body.innerHTML = `
      <main>
        <div data-message-author-role="user" data-message-id="u1">Check [[IN_PAN_1]]</div>
        <div data-message-author-role="assistant" data-message-id="a1">
          <div class="markdown">Verified [[IN_PAN_1]] for [[PERSON_1]].</div>
        </div>
        <div id="prompt-textarea" contenteditable="true"></div>
      </main>`;

    expect(adapter.hasComposer(doc)).toBe(true);
    expect(adapter.insertSafeText(doc, "Safe [[PERSON_1]]")).toBe(true);
    expect(adapter.readComposerText(doc)).toBe("Safe [[PERSON_1]]");
    expect(adapter.readAssistantMessages(doc)).toHaveLength(1);
    expect(adapter.readConversationTurns(doc)).toHaveLength(2);
  });
});
