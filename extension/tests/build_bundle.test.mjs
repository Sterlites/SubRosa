import { execSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import vm from "node:vm";
import { describe, expect, it } from "vitest";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const EXT_ROOT = path.resolve(__dirname, "..");
const CONTENT_BUNDLE = path.join(EXT_ROOT, "dist", "content.js");
const BACKGROUND_BUNDLE = path.join(EXT_ROOT, "dist", "background.js");
const SIDEPANEL_HTML = path.join(EXT_ROOT, "dist", "src", "sidepanel", "index.html");
const MANIFEST_TEMPLATE = path.join(EXT_ROOT, "manifest.template.json");
const PACKAGE_JSON = path.join(EXT_ROOT, "package.json");

function ensureBuiltBundles() {
  if (!fs.existsSync(CONTENT_BUNDLE) || !fs.existsSync(BACKGROUND_BUNDLE)) {
    execSync("npm run build", { cwd: EXT_ROOT, stdio: "pipe" });
  }
}

describe("Production MV3 Bundle Verification (dist/content.js classic script)", () => {
  it("keeps manifest.template.json and package.json versions synchronized", () => {
    const manifest = JSON.parse(fs.readFileSync(MANIFEST_TEMPLATE, "utf8"));
    const pkg = JSON.parse(fs.readFileSync(PACKAGE_JSON, "utf8"));
    expect(manifest.version).toBe(pkg.version);
    expect(manifest.version).toMatch(/^\d+\.\d+\.\d+$/);
  });

  it("parses dist/content.js as a classic non-module script with zero ES import/export statements", () => {
    ensureBuiltBundles();
    expect(fs.existsSync(CONTENT_BUNDLE)).toBe(true);
    expect(fs.existsSync(BACKGROUND_BUNDLE)).toBe(true);
    expect(fs.existsSync(SIDEPANEL_HTML)).toBe(true);

    const code = fs.readFileSync(CONTENT_BUNDLE, "utf8");
    expect(code.length).toBeGreaterThan(200);

    // Chrome MV3 executes content scripts as classic scripts; any top-level `import` throws SyntaxError.
    expect(code).not.toMatch(/(?:^|[;\n])\s*import[\s{"']/);
    expect(code).not.toMatch(/(?:^|[;\n])\s*export[\s{]/);

    // Node's vm.Script parses strictly as a classic (non-module) script, matching Chrome MV3.
    expect(() => new vm.Script(code, { filename: "dist/content.js" })).not.toThrow();
  });

  it.each([
    {
      name: "Claude",
      hostname: "claude.ai",
      expectedProvider: "claude",
      bodyHtml: `
        <main>
          <div data-testid="user-message">User masked turn</div>
          <div class="font-claude-message" data-message-id="c1">Assistant [[PERSON_1]] reply</div>
          <div class="ProseMirror" contenteditable="true"></div>
          <button type="submit">Send</button>
        </main>`,
      composerSelector: ".ProseMirror",
    },
    {
      name: "Gemini",
      hostname: "gemini.google.com",
      expectedProvider: "gemini",
      bodyHtml: `
        <main>
          <user-query>User masked turn</user-query>
          <model-response><div class="markdown" data-message-id="g1">Assistant [[PERSON_1]] reply</div></model-response>
          <rich-textarea><div contenteditable="true" class="ql-editor"></div></rich-textarea>
          <button type="submit">Send</button>
        </main>`,
      composerSelector: ".ql-editor",
    },
    {
      name: "ChatGPT",
      hostname: "chatgpt.com",
      expectedProvider: "chatgpt",
      bodyHtml: `
        <main>
          <div data-message-author-role="user" data-message-id="u1">User masked turn</div>
          <div data-message-author-role="assistant" data-message-id="a1"><div class="markdown">Assistant [[PERSON_1]] reply</div></div>
          <div id="prompt-textarea" contenteditable="true"></div>
          <button type="submit">Send</button>
        </main>`,
      composerSelector: "#prompt-textarea",
    },
  ])(
    "executes built dist/content.js end-to-end on $name ($hostname) and responds to ping, insert, read & capture",
    ({ hostname, expectedProvider, bodyHtml, composerSelector }) => {
      ensureBuiltBundles();
      const manifest = JSON.parse(fs.readFileSync(MANIFEST_TEMPLATE, "utf8"));
      const code = fs.readFileSync(CONTENT_BUNDLE, "utf8");

      const hostDoc = document.implementation.createHTMLDocument(hostname);
      hostDoc.body.innerHTML = bodyHtml;

      const sentEvents = [];
      let messageListener = null;

      const mockWindow = {
        location: { hostname },
        document: hostDoc,
      };
      const sandbox = vm.createContext({
        window: mockWindow,
        document: hostDoc,
        MutationObserver,
        Event,
        InputEvent: typeof InputEvent !== "undefined" ? InputEvent : Event,
        HTMLTextAreaElement,
        HTMLInputElement,
        HTMLElement,
        TextEncoder,
        TextDecoder,
        Uint8Array,
        Array,
        Promise,
        Map,
        Set,
        Date,
        setTimeout,
        clearTimeout,
        console,
        btoa,
        atob,
        chrome: {
          runtime: {
            getManifest: () => ({ version: manifest.version }),
            sendMessage: async (msg) => {
              sentEvents.push(msg);
            },
            onMessage: {
              addListener: (fn) => {
                messageListener = fn;
              },
            },
          },
        },
      });

      new vm.Script(code, { filename: "dist/content.js" }).runInContext(sandbox);

      expect(messageListener).not.toBeNull();
      expect(sentEvents.some((e) => e.type === "lps:log")).toBe(true);

      // 1. Live diagnostic ping reports live manifest version
      let pingResp;
      messageListener({ type: "lps:ping" }, {}, (r) => {
        pingResp = r;
      });
      expect(pingResp).toMatchObject({
        ok: true,
        provider: expectedProvider,
        hostname,
        composerFound: true,
        assistantMessageCount: 1,
        version: manifest.version,
      });

      // 2. Insert masked safe text into composer
      let insertResp;
      messageListener(
        { type: "lps:insert_safe_text", text: "Line 1 [[PERSON_1]]\nLine 2 [[IN_PAN_1]]" },
        {},
        (r) => {
          insertResp = r;
        }
      );
      expect(insertResp).toMatchObject({ ok: true, provider: expectedProvider });
      const composer = hostDoc.querySelector(composerSelector);
      expect(composer.textContent).toContain("[[PERSON_1]]");
      expect(composer.textContent).toContain("[[IN_PAN_1]]");

      // 3. Read composer text back
      let readResp;
      messageListener({ type: "lps:read_composer" }, {}, (r) => {
        readResp = r;
      });
      expect(readResp).toMatchObject({
        ok: true,
        provider: expectedProvider,
        composerFound: true,
        text: "Line 1 [[PERSON_1]]\nLine 2 [[IN_PAN_1]]",
      });

      // 4. Capture conversation turns
      let captureResp;
      messageListener({ type: "lps:capture_thread" }, {}, (r) => {
        captureResp = r;
      });
      expect(captureResp).toMatchObject({
        ok: true,
        provider: expectedProvider,
      });
      expect(captureResp.turns.length).toBeGreaterThanOrEqual(2);
    }
  );
});
