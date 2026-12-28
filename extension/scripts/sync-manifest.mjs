import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { getBuildInfo } from "./build-info.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const EXT_ROOT = path.resolve(__dirname, "..");
const TEMPLATE_PATH = path.join(EXT_ROOT, "manifest.template.json");
const MANIFEST_PATH = path.join(EXT_ROOT, "manifest.json");

const template = JSON.parse(fs.readFileSync(TEMPLATE_PATH, "utf8"));
const buildInfo = getBuildInfo();
template.version = buildInfo.version;
template.version_name = buildInfo.versionName;

if (fs.existsSync(MANIFEST_PATH)) {
  try {
    const existing = JSON.parse(fs.readFileSync(MANIFEST_PATH, "utf8"));
    if (
      typeof existing.key === "string" &&
      existing.key.length > 0 &&
      existing.key !== "__EXTENSION_PUBLIC_KEY__"
    ) {
      template.key = existing.key;
    }
  } catch (err) {
    console.warn("[sync-manifest] Could not parse existing manifest.json; overwriting from template:", err);
  }
  fs.writeFileSync(MANIFEST_PATH, `${JSON.stringify(template, null, 2)}\n`, "utf8");
  console.log(`[sync-manifest] Synced manifest.json -> ${buildInfo.versionName}`);
} else {
  console.log(
    `[sync-manifest] manifest.template.json is v${template.version} (build ${buildInfo.commit} · ${buildInfo.builtAt}; run scripts/setup.ps1 on Windows to generate manifest.json with your key)`
  );
}
