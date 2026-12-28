import { execSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const EXT_ROOT = path.resolve(__dirname, "..");

function resolveCommitSha() {
  try {
    const out = execSync("git rev-parse --short HEAD", {
      cwd: EXT_ROOT,
      stdio: ["ignore", "pipe", "ignore"],
    })
      .toString("utf8")
      .trim();
    if (out) return out;
  } catch {
    // Fall back to CI env var or "dev" when building outside a git checkout.
  }
  const ghSha = (process.env.GITHUB_SHA ?? "").trim();
  if (ghSha.length >= 7) return ghSha.slice(0, 7);
  return "dev";
}

function formatUtcTimestamp(date) {
  const iso = date.toISOString(); // YYYY-MM-DDTHH:mm:ss.sssZ
  return `${iso.slice(0, 10)} ${iso.slice(11, 16)} UTC`;
}

export function getBuildInfo() {
  const pkg = JSON.parse(
    fs.readFileSync(path.join(EXT_ROOT, "package.json"), "utf8")
  );
  const version = String(pkg.version ?? "5.3.0");
  const commit = resolveCommitSha();
  const epochSec = Number(process.env.SOURCE_DATE_EPOCH);
  const date =
    Number.isFinite(epochSec) && epochSec > 0
      ? new Date(epochSec * 1000)
      : new Date();
  const builtAt = formatUtcTimestamp(date);
  const versionName = `${version} (${commit} · ${builtAt})`;

  return { version, commit, builtAt, versionName };
}
