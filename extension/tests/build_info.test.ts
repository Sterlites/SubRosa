import { describe, expect, it } from "vitest";
import { commitsMatch, isRealCommitSha } from "../src/shared/build-info.js";
// @ts-expect-error ESM script without declaration file
import { getBuildInfo } from "../scripts/build-info.mjs";

describe("automatic build version stamping", () => {
  it("distinguishes real commit SHAs from dev/unknown placeholders", () => {
    expect(isRealCommitSha("23a8e98")).toBe(true);
    expect(isRealCommitSha("dev")).toBe(false);
    expect(isRealCommitSha("unknown")).toBe(false);
    expect(isRealCommitSha("")).toBe(false);
    expect(isRealCommitSha(null)).toBe(false);
  });

  it("matches short and full commit SHAs case-insensitively", () => {
    expect(commitsMatch("23a8e98", "23A8E986CFEEEE44")).toBe(true);
    expect(commitsMatch("23a8e98", "63c4a26")).toBe(false);
  });

  it("generates version, commit SHA, UTC build time, and Chrome version_name", () => {
    const info = getBuildInfo();
    expect(info.version).toMatch(/^\d+\.\d+\.\d+$/);
    expect(info.commit.length).toBeGreaterThanOrEqual(3);
    expect(info.builtAt).toMatch(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2} UTC$/);
    expect(info.versionName).toContain(info.version);
    expect(info.versionName).toContain(info.commit);
  });
});
