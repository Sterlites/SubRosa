import { resolveAdapterForHost, type SiteAdapter } from "./adapters/index.js";
import { bytesToBase64 } from "./shared/chunking.js";
import type {
  AssistantDeltaEvent,
  DroppedFileEvent,
  DroppedFilesEvent,
  ThreadTurn,
} from "./shared/types.js";

export interface ContentControllerDeps {
  doc: Document;
  adapter: SiteAdapter;
  sendMessage: (msg: AssistantDeltaEvent | DroppedFileEvent | DroppedFilesEvent) => void;
}

/**
 * Strictly read-only DOM observer & drag-and-drop shield for host LLM tabs.
 *
 * SECURITY INVARIANTS:
 * 1. NEVER de-anonymizes or injects plaintext PII into `doc.body`.
 * 2. NEVER auto-submits or clicks Send buttons.
 * 3. Intercepts PDF/TXT drops on the host page so raw files never upload to the LLM.
 */
export class ContentController {
  private observer: MutationObserver | null = null;
  private readonly lastSeenText = new Map<string, string>();
  private dragHandler: ((e: DragEvent) => void) | null = null;
  private dropHandler: ((e: DragEvent) => void) | null = null;

  constructor(private readonly deps: ContentControllerDeps) {}

  start(): void {
    this.scanAssistantMessages();
    this.observer = new MutationObserver(() => {
      this.scanAssistantMessages();
    });
    this.observer.observe(this.deps.doc.body, {
      childList: true,
      subtree: true,
      characterData: true,
    });
    this.attachDragDropShield();
  }

  stop(): void {
    if (this.observer) {
      this.observer.disconnect();
      this.observer = null;
    }
    if (this.dragHandler) {
      this.deps.doc.removeEventListener("dragover", this.dragHandler, true);
      this.dragHandler = null;
    }
    if (this.dropHandler) {
      this.deps.doc.removeEventListener("drop", this.dropHandler, true);
      this.dropHandler = null;
    }
  }

  /** Read-only scan of masked assistant messages; emits deltas only when text changes. */
  scanAssistantMessages(): AssistantDeltaEvent[] {
    const messages = this.deps.adapter.readAssistantMessages(this.deps.doc);
    const emitted: AssistantDeltaEvent[] = [];

    for (const msg of messages) {
      if (this.lastSeenText.get(msg.messageId) !== msg.maskedText) {
        this.lastSeenText.set(msg.messageId, msg.maskedText);
        const event: AssistantDeltaEvent = {
          type: "lps:assistant_delta",
          provider: this.deps.adapter.provider,
          messageId: msg.messageId,
          maskedText: msg.maskedText,
          timestamp: Date.now(),
        };
        this.deps.sendMessage(event);
        emitted.push(event);
      }
    }

    return emitted;
  }

  /**
   * Explicit-action insertion of strictly MASKED safe text into the chat composer.
   * Never clicks send or submits the form.
   */
  insertSafeText(maskedText: string): boolean {
    return this.deps.adapter.insertSafeText(this.deps.doc, maskedText);
  }

  hasComposer(): boolean {
    return this.deps.adapter.hasComposer(this.deps.doc);
  }

  getAssistantMessageCount(): number {
    return this.deps.adapter.readAssistantMessages(this.deps.doc).length;
  }

  readComposerText(): string {
    return this.deps.adapter.readComposerText(this.deps.doc);
  }

  captureConversationTurns(): { provider: string; title: string; turns: ThreadTurn[] } {
    return {
      provider: this.deps.adapter.provider,
      title: this.deps.doc.title || `${this.deps.adapter.provider} conversation`,
      turns: this.deps.adapter.readConversationTurns(this.deps.doc),
    };
  }

  /**
   * Capture-phase drag-and-drop isolation: intercepts PDF/TXT drops before host page scripts
   * can receive the file, forwarding bytes to the isolated sidePanel for local masking.
   */
  private attachDragDropShield(): void {
    this.dragHandler = (e: DragEvent) => {
      const types = e.dataTransfer?.types ?? [];
      if (Array.from(types).includes("Files")) {
        e.preventDefault();
        e.stopImmediatePropagation();
      }
    };

    this.dropHandler = (e: DragEvent) => {
      const files = e.dataTransfer?.files;
      if (!files || files.length === 0) return;

      const supported = Array.from(files).filter(
        (file) =>
          file.type === "application/pdf" ||
          file.type === "text/plain" ||
          file.name.toLowerCase().endsWith(".pdf") ||
          file.name.toLowerCase().endsWith(".txt")
      );
      if (supported.length === 0) return;

      // Block host LLM page from seeing any unredacted dropped files.
      e.preventDefault();
      e.stopImmediatePropagation();

      void Promise.all(
        supported.map(async (file) => ({
          filename: file.name,
          mimeType: file.type || "application/octet-stream",
          base64: bytesToBase64(new Uint8Array(await file.arrayBuffer())),
        }))
      )
        .then((encoded) => {
          if (encoded.length === 1) {
            const first = encoded[0]!;
            this.deps.sendMessage({
              type: "lps:dropped_file",
              filename: first.filename,
              mimeType: first.mimeType,
              base64: first.base64,
            });
          } else {
            this.deps.sendMessage({
              type: "lps:dropped_files",
              files: encoded,
            });
          }
        })
        .catch(() => {});
    };

    this.deps.doc.addEventListener("dragover", this.dragHandler, true);
    this.deps.doc.addEventListener("drop", this.dropHandler, true);
  }
}

function initContentScript(): void {
  if (typeof window === "undefined" || typeof chrome === "undefined" || !chrome.runtime?.onMessage) {
    return;
  }

  const globalFlag = window as unknown as { __lpsContentInitialized?: boolean };
  if (globalFlag.__lpsContentInitialized) {
    return;
  }

  const adapter = resolveAdapterForHost(window.location.hostname);
  if (!adapter) {
    return;
  }

  const controller = new ContentController({
    doc: document,
    adapter,
    sendMessage: (msg) => {
      chrome.runtime.sendMessage(msg).catch(() => {});
    },
  });
  globalFlag.__lpsContentInitialized = true;
  controller.start();

  chrome.runtime.onMessage.addListener((message: unknown, _sender, sendResponse) => {
    if (!message || typeof message !== "object" || !("type" in message)) {
      return false;
    }
    const msg = message as Record<string, unknown>;

    if (msg.type === "lps:ping") {
      sendResponse({
        ok: true,
        provider: adapter.provider,
        hostname: window.location.hostname,
        composerFound: controller.hasComposer(),
        assistantMessageCount: controller.getAssistantMessageCount(),
        version: "5.0.0",
      });
      return false;
    }

    if (msg.type === "lps:insert_safe_text" && typeof msg.text === "string") {
      const ok = controller.insertSafeText(msg.text);
      sendResponse({ ok });
      return false;
    }

    if (msg.type === "lps:read_composer") {
      sendResponse({ ok: true, text: controller.readComposerText() });
      return false;
    }

    if (msg.type === "lps:capture_thread") {
      sendResponse({ ok: true, ...controller.captureConversationTurns() });
      return false;
    }

    return false;
  });
}

initContentScript();
