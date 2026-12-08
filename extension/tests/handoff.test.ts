import { describe, expect, it } from "vitest";
import { buildHandoffBrief, selectHandoffTurns } from "../src/shared/handoff.js";
import type { ThreadTurn } from "../src/shared/types.js";

describe("Cross-LLM Context Handoff Brief (Full vs Compact 2+6)", () => {
  const turns: ThreadTurn[] = Array.from({ length: 12 }, (_, idx) => ({
    role: idx % 2 === 0 ? "user" : "assistant",
    content: `Masked turn ${idx + 1} referencing [[PERSON_1]] and [[ORG_1]].`,
  }));

  it("includes every turn in Full mode", () => {
    const selected = selectHandoffTurns(turns, "full");
    expect(selected).toHaveLength(12);

    const { brief, includedTurns, omittedTurns } = buildHandoffBrief(
      "gemini",
      "Arbitration Matter",
      turns,
      "full"
    );
    expect(includedTurns).toBe(12);
    expect(omittedTurns).toBe(0);
    expect(brief).toContain("Context Handoff Brief (Full)");
    expect(brief).toContain("Masked turn 1 ");
    expect(brief).toContain("Masked turn 6 ");
    expect(brief).toContain("Masked turn 12 ");
  });

  it("selects strictly first 2 + last 6 turns in Compact mode", () => {
    const selected = selectHandoffTurns(turns, "compact");
    expect(selected).toHaveLength(8);
    expect(selected[0]?.content).toContain("Masked turn 1 ");
    expect(selected[1]?.content).toContain("Masked turn 2 ");
    expect(selected[2]?.content).toContain("Masked turn 7 ");
    expect(selected[7]?.content).toContain("Masked turn 12 ");

    const { brief, includedTurns, omittedTurns } = buildHandoffBrief(
      "claude",
      "Arbitration Matter",
      turns,
      "compact"
    );
    expect(includedTurns).toBe(8);
    expect(omittedTurns).toBe(4);
    expect(brief).toContain("4 intermediate turns omitted in Compact mode");
    expect(brief).not.toContain("Masked turn 4 ");
    expect(brief).toContain("Masked turn 7 ");
  });
});
