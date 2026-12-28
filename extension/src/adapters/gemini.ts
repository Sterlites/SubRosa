import type { ThreadTurn } from "../shared/types.js";
import {
  deduplicateNestedNodes,
  extractStructuredText,
  readFromComposerElement,
  writeIntoComposerElement,
  type ObservedAssistantMessage,
  type SiteAdapter,
} from "./base.js";

export class GeminiAdapter implements SiteAdapter {
  readonly provider = "gemini" as const;

  matchesHost(hostname: string): boolean {
    return hostname === "gemini.google.com";
  }

  readAssistantMessages(doc: Document): ObservedAssistantMessage[] {
    const rawNodes = doc.querySelectorAll<HTMLElement>(
      "model-response .markdown, [data-test-id='model-response'], .model-response-text"
    );
    const nodes = deduplicateNestedNodes(rawNodes);
    const results: ObservedAssistantMessage[] = [];
    nodes.forEach((node, idx) => {
      const text = extractStructuredText(node);
      if (text.length > 0) {
        const id =
          node.getAttribute("data-message-id") ??
          node.closest("[data-message-id]")?.getAttribute("data-message-id") ??
          `gemini-msg-${idx}`;
        results.push({ messageId: id, maskedText: text });
      }
    });
    return results;
  }

  readConversationTurns(doc: Document): ThreadTurn[] {
    const rawNodes = doc.querySelectorAll<HTMLElement>(
      "user-query, [data-test-id='user-query'], model-response, [data-test-id='model-response']"
    );
    const nodes = deduplicateNestedNodes(rawNodes);
    const turns: ThreadTurn[] = [];
    nodes.forEach((node) => {
      const content = extractStructuredText(node);
      if (!content) return;
      const tag = node.tagName.toLowerCase();
      const testId = node.getAttribute("data-test-id") ?? "";
      const role =
        tag === "user-query" ||
        testId === "user-query" ||
        node.closest("user-query, [data-test-id='user-query']") !== null
          ? "user"
          : "assistant";
      turns.push({ role, content });
    });
    return turns;
  }

  private getComposer(doc: Document): HTMLElement | null {
    return doc.querySelector<HTMLElement>(
      "rich-textarea div[contenteditable='true'], div.ql-editor[contenteditable='true'], textarea[aria-label*='prompt' i]"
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
