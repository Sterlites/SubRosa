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
 * Keep only the innermost matched nodes when a selector matches both an outer
 * wrapper (e.g. `<model-response>` or `[data-is-streaming]`) and an inner content element.
 */
export function deduplicateNestedNodes(nodes: NodeListOf<HTMLElement>): HTMLElement[] {
  const list = Array.from(nodes);
  return list.filter((node) => !list.some((other) => other !== node && node.contains(other)));
}

const SKIP_CHROME_SELECTOR =
  "button, [role='button'], svg, [aria-hidden='true'], .sr-only, [data-testid*='action-button'], [data-testid*='copy-button']";

const BLOCK_TAGS = new Set([
  "P",
  "DIV",
  "LI",
  "H1",
  "H2",
  "H3",
  "H4",
  "H5",
  "H6",
  "PRE",
  "BLOCKQUOTE",
  "TR",
  "SECTION",
  "ARTICLE",
]);

/**
 * Extract readable plain text from an assistant/user DOM node while preserving paragraph
 * breaks, list items, table rows, and code blocks — and skipping UI chrome like Copy buttons.
 */
export function extractStructuredText(root: HTMLElement): string {
  const parts: string[] = [];

  const walk = (node: Node): void => {
    if (node.nodeType === 3 /* TEXT_NODE */) {
      parts.push(node.nodeValue ?? "");
      return;
    }
    if (node.nodeType !== 1 /* ELEMENT_NODE */) {
      return;
    }
    const el = node as HTMLElement;
    if (el.matches?.(SKIP_CHROME_SELECTOR)) {
      return;
    }
    const tag = el.tagName.toUpperCase();
    if (tag === "BR") {
      parts.push("\n");
      return;
    }
    const isBlock = BLOCK_TAGS.has(tag);
    if (isBlock && parts.length > 0 && !parts[parts.length - 1]!.endsWith("\n")) {
      parts.push(tag === "LI" ? "\n- " : "\n");
    } else if (tag === "LI" && parts.length === 0) {
      parts.push("- ");
    }
    if (tag === "TD" || tag === "TH") {
      if (parts.length > 0 && !parts[parts.length - 1]!.endsWith("\n")) {
        parts.push(" | ");
      }
    }
    for (const child of Array.from(el.childNodes)) {
      walk(child);
    }
    if (isBlock && parts.length > 0 && !parts[parts.length - 1]!.endsWith("\n")) {
      parts.push(tag === "P" || tag.startsWith("H") || tag === "PRE" ? "\n\n" : "\n");
    }
  };

  walk(root);
  return parts
    .join("")
    .replace(/\u200B/g, "")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/**
 * Helper to cleanly replace text inside a `textarea` or `contenteditable` composer
 * (ProseMirror / Quill / Lexical / React) without triggering submission, injecting
 * zero-width spaces, or duplicating prior content.
 */
export function writeIntoComposerElement(
  el: HTMLElement | null,
  maskedText: string
): boolean {
  if (!el) return false;
  if (el instanceof HTMLTextAreaElement || el instanceof HTMLInputElement) {
    el.focus();
    const proto =
      el instanceof HTMLTextAreaElement
        ? HTMLTextAreaElement.prototype
        : HTMLInputElement.prototype;
    const nativeSetter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
    if (nativeSetter) {
      nativeSetter.call(el, maskedText);
    } else {
      el.value = maskedText;
    }
    el.dispatchEvent(new Event("input", { bubbles: true }));
    el.dispatchEvent(new Event("change", { bubbles: true }));
    return true;
  }
  if (el.isContentEditable || el.getAttribute("contenteditable") === "true") {
    el.focus();
    const doc = el.ownerDocument;
    const win = doc.defaultView;

    // Preferred path in real Chromium: native execCommand('insertText') keeps ProseMirror,
    // Quill, and Lexical internal editor state synchronized without duplicating content.
    if (typeof doc.execCommand === "function" && win?.getSelection) {
      try {
        const range = doc.createRange();
        range.selectNodeContents(el);
        const sel = win.getSelection();
        if (sel) {
          sel.removeAllRanges();
          sel.addRange(range);
        }
        const ok = doc.execCommand("insertText", false, maskedText);
        if (ok) {
          el.dispatchEvent(new Event("change", { bubbles: true }));
          return true;
        }
      } catch {
        // Fall through to structured DOM replacement when execCommand is unavailable.
      }
    }

    // Fallback for environments without execCommand (e.g. jsdom unit tests):
    // Replace children cleanly in one pass without dispatching beforeinput (which causes
    // ProseMirror to duplicate text) and without inserting literal U+200B characters.
    el.innerHTML = "";
    const lines = maskedText.split("\n");
    for (const line of lines) {
      const p = doc.createElement("p");
      if (line.length > 0) {
        p.textContent = line;
      } else {
        p.appendChild(doc.createElement("br"));
      }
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
