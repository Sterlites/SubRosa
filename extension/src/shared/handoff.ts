import type { HandoffMode, ThreadTurn } from "./types.js";

/**
 * Select turns for cross-LLM Context Handoff:
 * - `full`: all turns in chronological order.
 * - `compact`: first 2 turns + last 6 turns (or all turns if <= 8).
 */
export function selectHandoffTurns(
  turns: readonly ThreadTurn[],
  mode: HandoffMode
): ThreadTurn[] {
  if (mode === "full" || turns.length <= 8) {
    return turns.map((t) => ({ role: t.role, content: t.content }));
  }
  return [
    ...turns.slice(0, 2).map((t) => ({ role: t.role, content: t.content })),
    ...turns.slice(-6).map((t) => ({ role: t.role, content: t.content })),
  ];
}

/**
 * Format a strictly masked cross-LLM Context Handoff Brief.
 */
export function buildHandoffBrief(
  provider: string,
  title: string,
  turns: readonly ThreadTurn[],
  mode: HandoffMode
): { brief: string; includedTurns: number; omittedTurns: number } {
  const selected = selectHandoffTurns(turns, mode);
  const omittedTurns = Math.max(0, turns.length - selected.length);
  const modeLabel =
    mode === "full" ? "Full" : "Compact (First 2 + Last 6 Turns)";

  const lines: string[] = [
    `=== Legal Privacy Shield v5 — Context Handoff Brief (${modeLabel}) ===`,
    `Source Provider: ${provider}`,
    `Matter Title: ${title}`,
    `Included Turns: ${selected.length} of ${turns.length}`,
    "Instruction: All sensitive identifiers are masked with deterministic [[LABEL_N]] tokens. Preserve these tokens verbatim.",
    "",
  ];

  selected.forEach((turn, idx) => {
    if (mode === "compact" && omittedTurns > 0 && idx === 2) {
      lines.push(`[... ${omittedTurns} intermediate turns omitted in Compact mode ...]`, "");
    }
    lines.push(`[${turn.role.toUpperCase()}]: ${turn.content}`, "");
  });

  return {
    brief: lines.join("\n").trimEnd(),
    includedTurns: selected.length,
    omittedTurns,
  };
}
