import { describe, expect, it, vi } from "vitest";
import { ClaudeAdapter } from "../src/adapters/claude.js";
import { ContentController } from "../src/content.js";
import {
  StructuredLogger,
  formatStructuredLogLine,
  type StructuredLogEntry,
} from "../src/shared/logger.js";

describe("StructuredLogger & ContentController Observability", () => {
  it("buffers structured entries, filters by tabId/level/scope, and formats deterministic lines", () => {
    const logger = new StructuredLogger(5);
    const infoSpy = vi.spyOn(console, "info").mockImplementation(() => {});
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    try {
      const e1 = logger.log("INFO", "sidepanel", "tab_switched", "Switched to Claude", {
        tabId: 10,
        provider: "claude",
      });
      logger.log("WARN", "content", "insert_composer_missing", "Composer missing on Claude", {
        tabId: 10,
        provider: "claude",
      });
      logger.log("ERROR", "background", "native_disconnect", "Host exited unexpectedly", {
        tabId: 20,
        provider: "gemini",
        context: { code: 1 },
      });

      // Deduplicates identical entry IDs
      logger.ingest(e1);
      expect(logger.getEntries()).toHaveLength(3);

      // Filter by tabId
      expect(logger.getEntries({ tabId: 10 })).toHaveLength(2);
      expect(logger.getEntries({ tabId: 20 })).toHaveLength(1);

      // Filter by minimum level
      expect(logger.getEntries({ level: "WARN" })).toHaveLength(2);
      expect(logger.getEntries({ level: "ERROR" })).toHaveLength(1);

      // Filter by scope
      expect(logger.getEntries({ scope: "content" })).toHaveLength(1);

      const line = formatStructuredLogLine(logger.getEntries({ level: "ERROR" })[0]!);
      expect(line).toContain("[ERROR]");
      expect(line).toContain("[background:native_disconnect tab=20 agent=gemini]");
      expect(line).toContain('{"code":1}');

      expect(infoSpy).toHaveBeenCalled();
      expect(warnSpy).toHaveBeenCalled();
      expect(errSpy).toHaveBeenCalled();
    } finally {
      infoSpy.mockRestore();
      warnSpy.mockRestore();
      errSpy.mockRestore();
    }
  });

  it("emits structured warning logs instead of failing silently when Claude composer is missing", () => {
    const doc = document.implementation.createHTMLDocument("Claude");
    doc.body.innerHTML = `<main><div class="font-claude-message">Hello</div></main>`;

    const capturedLogs: StructuredLogEntry[] = [];
    const controller = new ContentController({
      doc,
      adapter: new ClaudeAdapter(),
      sendMessage: () => {},
      onLog: (entry) => capturedLogs.push(entry),
    });

    controller.start();
    const ok = controller.insertSafeText("Masked [[PERSON_1]]");
    expect(ok).toBe(false);

    const missingLog = capturedLogs.find((e) => e.event === "insert_composer_missing");
    expect(missingLog).toBeDefined();
    expect(missingLog?.level).toBe("WARN");
    expect(missingLog?.provider).toBe("claude");

    controller.stop();
  });
});
