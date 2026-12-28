import type { ThreadTurn } from "../shared/types.js";
import {
  deduplicateNestedNodes,
  extractStructuredText,
  readFromComposerElement,
  writeIntoComposerElement,
  type ObservedAssistantMessage,
  type SiteAdapter,
} from "./base.js";

export class ChatGptAdapter implements SiteAdapter {
  readonly provider = "chatgpt" as const;

  matchesHost(hostname: string): boolean {
    return hostname === "chatgpt.com" || hostname === "chat.openai.com";
  }

  readAssistantMessages(doc: Document): ObservedAssistantMessage[] {
    const rawNodes = doc.querySelectorAll<HTMLElement>(
      "[data-message-author-role='assistant'] .markdown, [data-message-author-role='assistant']"
    );
    const nodes = deduplicateNestedNodes(rawNodes);
    const seen = new Set<string>();
    const results: ObservedAssistantMessage[] = [];
    nodes.forEach((node, idx) => {
      const container =
        node.closest<HTMLElement>("[data-message-author-role='assistant']") ?? node;
      const id = container.getAttribute("data-message-id") ?? `chatgpt-msg-${idx}`;
      if (seen.has(id)) return;
      seen.add(id);
      const text = extractStructuredText(node);
      if (text.length > 0) {
        results.push({ messageId: id, maskedText: text });
      }
    });
    return results;
  }

  readConversationTurns(doc: Document): ThreadTurn[] {
    const nodes = deduplicateNestedNodes(
      doc.querySelectorAll<HTMLElement>("[data-message-author-role]")
    );
    const turns: ThreadTurn[] = [];
    nodes.forEach((node) => {
      const role = node.getAttribute("data-message-author-role") ?? "assistant";
      const content = extractStructuredText(node);
      if (content) {
        turns.push({ role: role === "user" ? "user" : "assistant", content });
      }
    });
    return turns;
  }

  private getComposer(doc: Document): HTMLElement | null {
    return doc.querySelector<HTMLElement>(
      "#prompt-textarea, div#prompt-textarea[contenteditable='true'], div.ProseMirror[contenteditable='true'], textarea[data-id='root']"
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
