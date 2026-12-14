import type { ThreadTurn } from "../shared/types.js";
import {
  readFromComposerElement,
  writeIntoComposerElement,
  type ObservedAssistantMessage,
  type SiteAdapter,
} from "./base.js";

/**
 * Keep only the innermost matched nodes when a selector matches both an outer
 * streaming wrapper (e.g. `[data-is-streaming]`) and an inner message element
 * (e.g. `.font-claude-message` / `.font-claude-response`).
 */
function deduplicateNestedNodes(nodes: NodeListOf<HTMLElement>): HTMLElement[] {
  const list = Array.from(nodes);
  return list.filter((node) => !list.some((other) => other !== node && node.contains(other)));
}

export class ClaudeAdapter implements SiteAdapter {
  readonly provider = "claude" as const;

  matchesHost(hostname: string): boolean {
    return hostname === "claude.ai";
  }

  readAssistantMessages(doc: Document): ObservedAssistantMessage[] {
    const rawNodes = doc.querySelectorAll<HTMLElement>(
      "[data-is-streaming], .font-claude-message, .font-claude-response, [data-testid='assistant-message']"
    );
    const nodes = deduplicateNestedNodes(rawNodes);
    const results: ObservedAssistantMessage[] = [];
    nodes.forEach((node, idx) => {
      const text = (node.textContent ?? "").trim();
      if (text.length > 0) {
        const id =
          node.getAttribute("data-message-id") ??
          node.closest("[data-message-id]")?.getAttribute("data-message-id") ??
          `claude-msg-${idx}`;
        results.push({ messageId: id, maskedText: text });
      }
    });
    return results;
  }

  readConversationTurns(doc: Document): ThreadTurn[] {
    const rawNodes = doc.querySelectorAll<HTMLElement>(
      "[data-testid='user-message'], [data-testid='assistant-message'], .font-user-message, .font-claude-message, .font-claude-response"
    );
    const nodes = deduplicateNestedNodes(rawNodes);
    const turns: ThreadTurn[] = [];
    nodes.forEach((node) => {
      const content = (node.textContent ?? "").trim();
      if (!content) return;
      const isUser =
        node.getAttribute("data-testid") === "user-message" ||
        node.classList.contains("font-user-message") ||
        node.closest("[data-testid='user-message'], .font-user-message") !== null;
      turns.push({ role: isUser ? "user" : "assistant", content });
    });
    return turns;
  }

  private getComposer(doc: Document): HTMLElement | null {
    return doc.querySelector<HTMLElement>(
      [
        "div.ProseMirror[contenteditable='true']",
        "[data-testid='chat-input'][contenteditable='true']",
        "[data-testid='composer-input'][contenteditable='true']",
        "div[contenteditable='true'][aria-label*='Claude' i]",
        "div[contenteditable='true'][role='textbox']",
        "fieldset div[contenteditable='true']",
        "main div[contenteditable='true']",
        "textarea",
      ].join(", ")
    );
  }

  hasComposer(doc: Document): boolean {
    return this.getComposer(doc) !== null;
  }

  readComposerText(doc: Document): string {
    return readFromComposerElement(this.getComposer(doc));
  }

  insertSafeText(doc: Document, maskedText: string): boolean {
    return writeIntoComposerElement(this.getComposer(doc), maskedText);
  }
}
