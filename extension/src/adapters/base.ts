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
  /** Read current text in the chat composer for explicit `Sanitize Chat Box`. */
  readComposerText(doc: Document): string;
  /**
   * Insert strictly MASKED safe text into the chat input upon explicit user click.
   * NEVER clicks send or dispatches Enter submission events.
   */
  insertSafeText(doc: Document, maskedText: string): boolean;
}

/**
 * Helper to write text into a `textarea` or `contenteditable` composer without triggering submission.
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
    return true;
  }
  if (el.isContentEditable || el.getAttribute("contenteditable") === "true") {
    el.focus();
    el.textContent = maskedText;
    el.dispatchEvent(new Event("input", { bubbles: true }));
    return true;
  }
  return false;
}

export function readFromComposerElement(el: HTMLElement | null): string {
  if (!el) return "";
  if (el instanceof HTMLTextAreaElement || el instanceof HTMLInputElement) {
    return el.value;
  }
  return el.textContent ?? "";
}
