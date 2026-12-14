import type { ThreadTurn } from "../shared/types.js";

export type ProviderId = "gemini" | "claude" | "chatgpt";

export interface ObservedAssistantMessage {
  messageId: string;
  maskedText: string;
}

/**
 * Strictly read-only site adapter contract for host LLM tabs.
 * Adapters NEVER de-anonymize text and NEVER auto-submit prompts.
 */
export interface SiteAdapter {
  readonly provider: ProviderId;
  matchesHost(hostname: string): boolean;
  /** Read masked assistant responses currently rendered in the host DOM. */
  readAssistantMessages(doc: Document): ObservedAssistantMessage[];
  /** Read masked user + assistant turns for Port & Restore checkpointing. */
  readConversationTurns(doc: Document): ThreadTurn[];
  /** Return true when the host page's chat composer input is currently mounted in the DOM. */
  hasComposer(doc: Document): boolean;
  /** Read current text in the chat composer for explicit `Sanitize Chat Box`. */
  readComposerText(doc: Document): string;
  /**
   * Insert strictly MASKED safe text into the chat input upon explicit user click.
   * NEVER clicks send or dispatches Enter submission events.
   */
  insertSafeText(doc: Document, maskedText: string): boolean;
}

/**
 * Helper to cleanly replace text inside a `textarea` or `contenteditable` composer
 * (ProseMirror / Quill) without triggering submission or duplicating prior content.
 */
export function writeIntoComposerElement(
  el: HTMLElement | null,
  maskedText: string
): boolean {
  if (!el) return false;
  if (el instanceof HTMLTextAreaElement || el instanceof HTMLInputElement) {
    el.focus();
    el.value = maskedText;
    el.dispatchEvent(new Event("input", { bubbles: true }));
    el.dispatchEvent(new Event("change", { bubbles: true }));
    return true;
  }
  if (el.isContentEditable || el.getAttribute("contenteditable") === "true") {
    el.focus();
    // Replace existing children cleanly in one pass (do not emit beforeinput with data,
    // which causes ProseMirror to insert a duplicate copy before DOM replacement).
    el.innerHTML = "";
    const lines = maskedText.split("\n");
    if (lines.length > 1) {
      for (const line of lines) {
        const p = el.ownerDocument.createElement("p");
        p.textContent = line.length > 0 ? line : "\u200B";
        el.appendChild(p);
      }
    } else {
      const p = el.ownerDocument.createElement("p");
      p.textContent = maskedText;
      el.appendChild(p);
    }
    const inputEv =
      typeof InputEvent !== "undefined"
        ? new InputEvent("input", {
            bubbles: true,
            cancelable: false,
            inputType: "insertReplacementText",
          })
        : new Event("input", { bubbles: true });
    el.dispatchEvent(inputEv);
    el.dispatchEvent(new Event("change", { bubbles: true }));
    return true;
  }
  return false;
}

export function readFromComposerElement(el: HTMLElement | null): string {
  if (!el) return "";
  if (el instanceof HTMLTextAreaElement || el instanceof HTMLInputElement) {
    return el.value;
  }
  const paragraphs = el.querySelectorAll("p");
  if (paragraphs.length > 0) {
    return Array.from(paragraphs)
      .map((p) => (p.textContent ?? "").replace(/\u200B/g, ""))
      .join("\n");
  }
  return (el.innerText || el.textContent || "").replace(/\u200B/g, "");
}
