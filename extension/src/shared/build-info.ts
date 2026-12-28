declare const __SUBROSA_BUILD_SHA__: string | undefined;
declare const __SUBROSA_BUILD_TIME__: string | undefined;

export function getBuildCommit(): string {
  try {
    if (typeof __SUBROSA_BUILD_SHA__ === "string" && __SUBROSA_BUILD_SHA__.trim().length > 0) {
      return __SUBROSA_BUILD_SHA__.trim();
    }
  } catch {
    // Fallback when running directly under Vitest without Vite define injection.
  }
  return "dev";
}

export function getBuildTime(): string {
  try {
    if (typeof __SUBROSA_BUILD_TIME__ === "string" && __SUBROSA_BUILD_TIME__.trim().length > 0) {
      return __SUBROSA_BUILD_TIME__.trim();
    }
  } catch {
    // Fallback when running directly under Vitest without Vite define injection.
  }
  return "dev";
}

export function isRealCommitSha(sha: string | undefined | null): boolean {
  if (!sha) return false;
  const clean = sha.trim().toLowerCase();
  return clean.length >= 6 && clean !== "dev" && clean !== "unknown";
}

export function commitsMatch(a: string, b: string): boolean {
  const ca = a.trim().toLowerCase();
  const cb = b.trim().toLowerCase();
  return ca.startsWith(cb) || cb.startsWith(ca);
}
