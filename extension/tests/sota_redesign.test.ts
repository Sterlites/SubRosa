// @vitest-environment jsdom
import { describe, expect, it, vi } from "vitest";
import { GeminiAdapter } from "../src/adapters/gemini.js";
import { ClaudeAdapter } from "../src/adapters/claude.js";
import { NativeMessagingManager, type NativePortLike } from "../src/background.js";
import { restoreFuzzyPlaceholders } from "../src/shared/fuzzy.js";
import { LiveMirrorController } from "../src/sidepanel/mirror.js";

describe("SOTA redesign regressions", () => {
  it("restores escaped underscores, hyphens, lowercase, multi-word spaces, possessives, and reports unresolved tokens", () => {
    const entries = [
      { token: "[[PERSON_1]]", plaintext: "Rajesh Sharma" },
      { token: "[[IN_PAN_1]]", plaintext: "ABCDE1234F" },
    ];
    const outcome = restoreFuzzyPlaceholders(
      "Draft for [[PERSON\\_1]] and [[person-1]] and [[PERSON_1's]] account ([[IN PAN 1]]). Missing: [[PERSON_9]].",
      entries
    );

    expect(outcome.restoredText).toBe(
      "Draft for Rajesh Sharma and Rajesh Sharma and Rajesh Sharma's account (ABCDE1234F). Missing: [[PERSON_9]]."
    );
    expect(outcome.replacementsMade).toBe(4);
    expect(outcome.fuzzyMatches).toBe(4);
    expect(outcome.unresolvedTokens).toEqual(["[[PERSON_9]]"]);
  });

  it("deduplicates nested Gemini response wrappers and preserves paragraph/list structure without UI chrome", () => {
    const doc = document.implementation.createHTMLDocument("GeminiNested");
    doc.body.innerHTML = `
      <model-response data-message-id="gem-1">
        <div class="model-response-text">
          <div class="markdown">
            <p>Clause 1 summary for [[PERSON_1]].</p>
            <ul>
              <li>Deadline: 31 March 2026</li>
              <li>PAN: [[IN_PAN_1]]</li>
            </ul>
            <button>Copy</button>
          </div>
        </div>
      </model-response>
    `;

    const adapter = new GeminiAdapter();
    const messages = adapter.readAssistantMessages(doc);
    expect(messages).toHaveLength(1);
    expect(messages[0]?.messageId).toBe("gem-1");
    expect(messages[0]?.maskedText).toContain("Clause 1 summary for [[PERSON_1]].");
    expect(messages[0]?.maskedText).toContain("- Deadline: 31 March 2026");
    expect(messages[0]?.maskedText).not.toContain("Copy");
  });

  it("does not inject literal zero-width spaces on empty lines when inserting into composers", () => {
    const doc = document.implementation.createHTMLDocument("ClaudeEmptyLines");
    doc.body.innerHTML = `<div class="ProseMirror" contenteditable="true"></div>`;

    const adapter = new ClaudeAdapter();
    const payload = "Line 1\n\nLine 3";
    expect(adapter.insertSafeText(doc, payload)).toBe(true);
    expect(doc.querySelector(".ProseMirror")!.textContent).not.toContain("\u200B");
    expect(adapter.readComposerText(doc)).toBe(payload);
  });

  it("updates LiveMirror cards incrementally in place and displays unmapped token warnings", () => {
    const container = document.createElement("div");
    const mirror = new LiveMirrorController();
    mirror.setVaultEntries([
      {
        token: "[[PERSON_1]]",
        entity_type: "PERSON",
        plaintext: "Rajesh Sharma",
        created_at: "2026-01-01T00:00:00Z",
        usage_count: 1,
      },
    ]);

    mirror.applyDelta({
      type: "lps:assistant_delta",
      provider: "claude",
      messageId: "m1",
      maskedText: "Draft for [[PERSON_1]] and [[PERSON_9]]",
      timestamp: 1,
    });
    const noop = { onSafeCopyDeanonymized: vi.fn(), onCopyMasked: vi.fn() };
    mirror.render(container, noop);

    const firstCardRef = container.querySelector("article.mirror-card");
    expect(firstCardRef).not.toBeNull();
    expect(container.querySelector(".mirror-warn")?.textContent).toContain("[[PERSON_9]]");

    // Second streaming update must patch the SAME DOM card node in place
    mirror.applyDelta({
      type: "lps:assistant_delta",
      provider: "claude",
      messageId: "m1",
      maskedText: "Draft for [[PERSON_1]] completed.",
      timestamp: 2,
    });
    mirror.render(container, noop);

    const secondCardRef = container.querySelector("article.mirror-card");
    expect(secondCardRef).toBe(firstCardRef);
    expect(container.querySelector(".mirror-warn")).toBeNull();
    expect(container.querySelector(".mirror-card-body")?.textContent).toBe(
      "Draft for Rajesh Sharma completed."
    );
  });

  it("caps native reconnect attempts instead of looping forever", () => {
    const disconnectHandlers: Array<() => void> = [];
    const reconnectQueue: Array<() => void> = [];

    const manager = new NativeMessagingManager({
      connectNative: () => {
        const port: NativePortLike = {
          postMessage: vi.fn(),
          disconnect: vi.fn(),
          onMessage: { addListener: vi.fn() },
          onDisconnect: { addListener: (cb) => disconnectHandlers.push(cb) },
        };
        return port;
      },
      getLastErrorMessage: () => "Specified native messaging host not found.",
      scheduleReconnect: (fn) => reconnectQueue.push(fn),
    });

    manager.start();
    for (let i = 0; i < 10; i++) {
      const handler = disconnectHandlers.pop();
      if (handler) handler();
      const next = reconnectQueue.shift();
      if (next) next();
    }

    expect(manager.getState().status).toBe("error");
    expect(manager.getState().lastError).toContain("stopped retrying");
  });
});
