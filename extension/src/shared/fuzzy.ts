import type { VaultEntryDto } from "./types.js";

/**
 * Matches canonical `[[PERSON_1]]` AND LLM-drifted variants such as
 * `[PERSON 1]`, `[PERSON_1]`, `[[PERSON 1]]`, `[[ ORG_2 ]]`.
 */
const FUZZY_TOKEN_RE = /\[{1,2}\s*([A-Z][A-Z0-9_]{1,24})[\s_]+([0-9]{1,6})\s*\]{1,2}/g;

export interface FuzzyRestoreOutcome {
  restoredText: string;
  replacementsMade: number;
  fuzzyMatches: number;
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

  const restoredText = maskedText.replace(
    FUZZY_TOKEN_RE,
    (fullMatch, rawLabel: string, rawIndex: string) => {
      const label = rawLabel.toUpperCase();
      const canonical = `[[${label}_${rawIndex}]]`;
      const plaintext = canonicalLookup.get(canonical);
      if (plaintext === undefined) {
        return fullMatch;
      }
      replacementsMade += 1;
      if (fullMatch !== canonical) {
        fuzzyMatches += 1;
      }
      return plaintext;
    }
  );

  return {
    restoredText,
    replacementsMade,
    fuzzyMatches,
  };
}
