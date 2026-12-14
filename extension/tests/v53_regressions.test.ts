// @vitest-environment jsdom
import { describe, expect, it, vi } from "vitest";
import { ClaudeAdapter } from "../src/adapters/claude.js";
import { ContentController } from "../src/content.js";
import type { AssistantDeltaEvent } from "../src/shared/types.js";

describe("v5.3 regressions: Claude DOM deduplication, Live Mirror replay, and injection lock", () => {
  it("deduplicates nested Claude streaming wrapper and inner message nodes", () => {
    document.body.innerHTML = `
      <div data-is-streaming="false" data-message-id="msg-42">
        <div class="font-claude-message">Reviewing [[PERSON_1]] under Section 138.</div>
      </div>
      <div data-testid="assistant-message" data-message-id="msg-43">
        <div class="font-claude-response">Filed on behalf of [[ORG_1]].</div>
      </div>
    `;

    const adapter = new ClaudeAdapter();
    const messages = adapter.readAssistantMessages(document);

    expect(messages).toHaveLength(2);
    expect(messages[0]).toEqual({
      messageId: "msg-42",
      maskedText: "Reviewing [[PERSON_1]] under Section 138.",
    });
    expect(messages[1]).toEqual({
      messageId: "msg-43",
      maskedText: "Filed on behalf of [[ORG_1]].",
    });
  });

  it("replays existing masked assistant messages on replayAssistantMessages()", () => {
    document.body.innerHTML = `
      <div class="font-claude-response" data-message-id="msg-1">
        Notice issued to [[PERSON_1]].
      </div>
    `;

    const emitted: AssistantDeltaEvent[] = [];
    const controller = new ContentController({
      doc: document,
      adapter: new ClaudeAdapter(),
      sendMessage: (msg) => {
        if (msg.type === "lps:assistant_delta") {
          emitted.push(msg);
        }
      },
    });

    // Initial scan emits once; second scan is a no-op since text did not change.
    expect(controller.scanAssistantMessages()).toHaveLength(1);
    expect(controller.scanAssistantMessages()).toHaveLength(0);
    expect(emitted).toHaveLength(1);

    // Replay (triggered by lps:ping on tab switch / sidepanel open) re-emits immediately.
    const replayed = controller.replayAssistantMessages();
    expect(replayed).toHaveLength(1);
    expect(emitted).toHaveLength(2);
    expect(emitted[1]?.maskedText).toBe("Notice issued to [[PERSON_1]].");
  });

  it("deduplicates concurrent chrome.scripting.executeScript calls per tab in sendToTab()", async () => {
    let injected = false;
    let resolveInject!: () => void;
    const injectStarted = new Promise<void>((r) => {
      resolveInject = r;
    });

    const executeScript = vi.fn(async () => {
      await injectStarted;
      injected = true;
    });

    const sendMessage = vi.fn(async (_tabId: number, msg: Record<string, unknown>) => {
      if (!injected) {
        throw new Error("Could not establish connection. Receiving end does not exist.");
      }
      return { ok: true, echoed: msg.type };
    });

    const prevChrome = (globalThis as unknown as { chrome?: unknown }).chrome;
    (globalThis as unknown as { chrome: unknown }).chrome = {
      tabs: { sendMessage },
      scripting: { executeScript },
      runtime: { sendMessage: vi.fn(async () => undefined) },
    };

    try {
      const { sendToTab } = await import("../src/sidepanel/main.js");
      const p1 = sendToTab<{ ok: boolean }>(9001, "https://claude.ai/chat/1", {
        type: "lps:ping",
      });
      const p2 = sendToTab<{ ok: boolean }>(9001, "https://claude.ai/chat/1", {
        type: "lps:ping",
      });

      await Promise.resolve();
      await Promise.resolve();
      resolveInject();

      const [r1, r2] = await Promise.all([p1, p2]);
      expect(r1.ok).toBe(true);
      expect(r2.ok).toBe(true);
      expect(executeScript).toHaveBeenCalledTimes(1);
    } finally {
      (globalThis as unknown as { chrome?: unknown }).chrome = prevChrome;
    }
  });
});
