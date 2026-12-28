import { resolveAdapterForHost, type SiteAdapter } from "./adapters/index.js";
import { bytesToBase64 } from "./shared/chunking.js";
import { StructuredLogger, type LogLevel, type StructuredLogEntry } from "./shared/logger.js";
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
  onLog?: (entry: StructuredLogEntry) => void;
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
  private scanTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly lastSeenText = new Map<string, string>();
  private dragHandler: ((e: DragEvent) => void) | null = null;
  private dropHandler: ((e: DragEvent) => void) | null = null;
  private readonly logger = new StructuredLogger(50);

  constructor(private readonly deps: ContentControllerDeps) {}

  private emitLog(
    level: LogLevel,
    event: string,
    message: string,
    context?: Record<string, unknown>
  ): void {
    const entry = this.logger.log(level, "content", event, message, {
      provider: this.deps.adapter.provider,
      context,
    });
    this.deps.onLog?.(entry);
  }

  private scheduleScan(): void {
    if (this.scanTimer !== null) {
      return;
    }
    this.scanTimer = setTimeout(() => {
      this.scanTimer = null;
      this.scanAssistantMessages();
    }, 120);
  }

  start(): void {
    this.scanAssistantMessages();
    this.observer = new MutationObserver(() => {
      this.scheduleScan();
    });
    if (this.deps.doc.body) {
      this.observer.observe(this.deps.doc.body, {
        childList: true,
        subtree: true,
        characterData: true,
      });
    } else {
      this.emitLog("WARN", "missing_body", "document.body not mounted when ContentController.start() ran");
    }
    this.attachDragDropShield();
    this.emitLog("INFO", "content_started", `Content shield active on ${this.deps.adapter.provider}`, {
      composerFound: this.hasComposer(),
    });
  }

  stop(): void {
    if (this.scanTimer !== null) {
      clearTimeout(this.scanTimer);
      this.scanTimer = null;
    }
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
   * Re-emit all currently visible masked assistant messages so a newly opened or
   * switched sidePanel populates the Live Mirror immediately without waiting for
   * a new DOM mutation.
   */
  replayAssistantMessages(): AssistantDeltaEvent[] {
    this.lastSeenText.clear();
    return this.scanAssistantMessages();
  }

  /**
   * Explicit-action insertion of strictly MASKED safe text into the chat composer.
   * Never clicks send or submits the form.
   */
  insertSafeText(maskedText: string): boolean {
    const ok = this.deps.adapter.insertSafeText(this.deps.doc, maskedText);
    if (!ok) {
      this.emitLog(
        "WARN",
        "insert_composer_missing",
        `Could not locate composer on ${this.deps.adapter.provider} during insertSafeText`,
        { textLength: maskedText.length }
      );
    } else {
      this.emitLog("INFO", "insert_safe_text", `Inserted masked text into ${this.deps.adapter.provider}`, {
        textLength: maskedText.length,
      });
    }
    return ok;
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
    const turns = this.deps.adapter.readConversationTurns(this.deps.doc);
    this.emitLog("INFO", "capture_thread", `Captured ${turns.length} turns from ${this.deps.adapter.provider}`);
    return {
      provider: this.deps.adapter.provider,
      title: this.deps.doc.title || `${this.deps.adapter.provider} conversation`,
      turns,
    };
  }

  /**
   * Capture-phase drag-and-drop isolation: intercepts file drops before host page scripts
   * can receive unredacted documents, forwarding PDF/TXT bytes to the isolated sidePanel.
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
      if (supported.length === 0) {
        // Block unredacted unsupported file uploads so raw DOCX/CSV/images never leak silently.
        e.preventDefault();
        e.stopImmediatePropagation();
        showNonPiiToast(
          this.deps.doc,
          "Legal Privacy Shield blocked this file drop. Convert to PDF/TXT and drop it in the Side Panel."
        );
        this.emitLog("WARN", "drop_blocked_unsupported", "Blocked unsupported file drop to prevent PII leak");
        return;
      }

      // Block host LLM page from seeing any unredacted dropped files.
      e.preventDefault();
      e.stopImmediatePropagation();

      this.emitLog("INFO", "drop_intercepted", `Intercepted ${supported.length} dropped file(s) before host upload`, {
        filenames: supported.map((f) => f.name),
      });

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
        .catch((err: unknown) => {
          this.emitLog("ERROR", "drop_encode_failed", "Failed to read dropped file bytes", {
            error: err instanceof Error ? err.message : String(err),
          });
        });
    };

    this.deps.doc.addEventListener("dragover", this.dragHandler, true);
    this.deps.doc.addEventListener("drop", this.dropHandler, true);
  }
}

/**
 * Show a strictly non-PII status banner in the host tab when a drop is blocked or the
 * side panel is closed. Never renders document contents or entity plaintext.
 */
function showNonPiiToast(doc: Document, message: string): void {
  if (!doc.body) return;
  const existing = doc.getElementById("lps-shield-toast");
  if (existing) existing.remove();
  const toast = doc.createElement("div");
  toast.id = "lps-shield-toast";
  toast.setAttribute("role", "status");
  toast.textContent = message;
  toast.style.cssText =
    "position:fixed;bottom:20px;right:20px;z-index:2147483647;max-width:360px;padding:10px 14px;border-radius:8px;background:#161b22;color:#e6edf3;border:1px solid #c9a227;font:600 12px/1.4 system-ui,sans-serif;box-shadow:0 8px 24px rgba(0,0,0,.45);";
  doc.body.appendChild(toast);
  setTimeout(() => {
    toast.remove();
  }, 4500);
}

function getExtensionVersion(): string {
  try {
    return chrome.runtime.getManifest?.()?.version ?? "5.3.0";
  } catch {
    return "5.3.0";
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

  const forwardLog = (entry: StructuredLogEntry): void => {
    try {
      const maybePromise = chrome.runtime.sendMessage({ type: "lps:log", entry });
      if (maybePromise && typeof maybePromise.catch === "function") {
        maybePromise.catch(() => {
          // Service worker may be asleep during initial load; entry was already printed to console.
        });
      }
    } catch {
      // Ignore invalidated extension context during reload.
    }
  };

  const controller = new ContentController({
    doc: document,
    adapter,
    onLog: forwardLog,
    sendMessage: (msg) => {
      try {
        const maybePromise = chrome.runtime.sendMessage(msg);
        if (maybePromise && typeof maybePromise.catch === "function") {
          maybePromise.catch((err: unknown) => {
            if (msg.type === "lps:dropped_file" || msg.type === "lps:dropped_files") {
              showNonPiiToast(
                document,
                "Open the Legal Privacy Shield side panel to sanitize the dropped file."
              );
            }
            console.warn("[LPS][WARN][content]", "sendMessage failed (sidepanel may be closed)", {
              type: msg.type,
              error: err instanceof Error ? err.message : String(err),
            });
          });
        }
      } catch (err) {
        if (msg.type === "lps:dropped_file" || msg.type === "lps:dropped_files") {
          showNonPiiToast(
            document,
            "Open the Legal Privacy Shield side panel to sanitize the dropped file."
          );
        }
        console.error("[LPS][ERROR][content]", "sendMessage threw synchronously", {
          type: msg.type,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    },
  });
  globalFlag.__lpsContentInitialized = true;

  // Register message listener before starting DOM observation so immediate lps:ping
  // calls after programmatic injection never race with controller.start().
  chrome.runtime.onMessage.addListener((message: unknown, _sender, sendResponse) => {
    if (!message || typeof message !== "object" || !("type" in message)) {
      return false;
    }
    const msg = message as Record<string, unknown>;

    try {
      if (msg.type === "lps:ping") {
        const composerFound = controller.hasComposer();
        const replayed = controller.replayAssistantMessages();
        sendResponse({
          ok: true,
          provider: adapter.provider,
          hostname: window.location.hostname,
          composerFound,
          assistantMessageCount: replayed.length,
          version: getExtensionVersion(),
        });
        return false;
      }

      if (msg.type === "lps:insert_safe_text" && typeof msg.text === "string") {
        const ok = controller.insertSafeText(msg.text);
        sendResponse({
          ok,
          provider: adapter.provider,
          error: ok ? undefined : `Composer not found on ${adapter.provider} (${window.location.hostname})`,
        });
        return false;
      }

      if (msg.type === "lps:read_composer") {
        const composerFound = controller.hasComposer();
        sendResponse({
          ok: true,
          provider: adapter.provider,
          composerFound,
          text: controller.readComposerText(),
        });
        return false;
      }

      if (msg.type === "lps:capture_thread") {
        sendResponse({ ok: true, ...controller.captureConversationTurns() });
        return false;
      }
    } catch (err) {
      const errorMsg = err instanceof Error ? err.message : String(err);
      forwardLog({
        id: `log-${Date.now()}-err`,
        timestamp: new Date().toISOString(),
        level: "ERROR",
        scope: "content",
        event: "message_handler_error",
        message: `Unhandled error for ${String(msg.type)}: ${errorMsg}`,
        provider: adapter.provider,
      });
      sendResponse({ ok: false, error: errorMsg, provider: adapter.provider });
      return false;
    }

    return false;
  });

  controller.start();
}

initContentScript();
