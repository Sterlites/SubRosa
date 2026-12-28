import type { VaultEntryDto } from "./types.js";

/**
 * Matches canonical `[[PERSON_1]]` AND LLM-drifted variants such as
 * `[PERSON 1]`, `[PERSON_1]`, `[[PERSON 1]]`, `[[ ORG_2 ]]`, `[[PERSON\_1]]`,
 * `[[person-1]]`, `[[IN PAN 1]]`, and possessives like `[[PERSON_1's]]`.
 */
const FUZZY_TOKEN_RE =
  /\[{1,2}\s*([a-z][a-z0-9]*(?:(?:\\?[\s_\-])[a-z0-9]+){0,3})(?:\\?[\s_\-]+)([0-9]{1,6})\s*(['’]s)?\s*\]{1,2}/gi;

function normalizeFuzzyLabel(raw: string): string {
  return raw
    .replace(/\\/g, "")
    .trim()
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "");
}

export interface FuzzyRestoreOutcome {
  restoredText: string;
  replacementsMade: number;
  fuzzyMatches: number;
  unresolvedTokens: string[];
}

/**
 * Restore masked text inside the isolated `chrome.sidePanel` using the session vault map.
 * Never call this from `content.ts` or write its output into any host LLM DOM!
 */
export function restoreFuzzyPlaceholders(
  maskedText: string,
  vaultEntries: ReadonlyArray<Pick<VaultEntryDto, "token" | "plaintext">>
): FuzzyRestoreOutcome {
  const canonicalLookup = new Map<string, string>();
  for (const entry of vaultEntries) {
    canonicalLookup.set(entry.token.toUpperCase(), entry.plaintext);
  }

  let replacementsMade = 0;
  let fuzzyMatches = 0;
  const unresolvedSet = new Set<string>();

  const restoredText = maskedText.replace(
    FUZZY_TOKEN_RE,
    (fullMatch, rawLabel: string, rawIndex: string, rawPossessive?: string) => {
      const label = normalizeFuzzyLabel(rawLabel);
      const canonical = `[[${label}_${rawIndex}]]`;
      const possessive = rawPossessive ?? "";
      const plaintext = canonicalLookup.get(canonical);
      if (plaintext === undefined) {
        if (fullMatch.startsWith("[[") && fullMatch.endsWith("]]")) {
          unresolvedSet.add(canonical);
        }
        return fullMatch;
      }
      replacementsMade += 1;
      if (fullMatch !== canonical || possessive.length > 0) {
        fuzzyMatches += 1;
      }
      return `${plaintext}${possessive}`;
    }
  );

  return {
    restoredText,
    replacementsMade,
    fuzzyMatches,
    unresolvedTokens: Array.from(unresolvedSet).sort(),
  };
}
