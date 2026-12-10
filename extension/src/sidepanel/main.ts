import { base64ToBytes, bytesToBase64 } from "../shared/chunking.js";
import type {
  AnonymizeResult,
  AssistantDeltaEvent,
  DroppedFileEvent,
  DroppedFilesEvent,
  HandoffMode,
  RequestEnvelope,
  RequestPayload,
  ResponseEnvelope,
  StreamEvent,
  ThreadTurn,
  VaultEntryDto,
} from "../shared/types.js";
import {
  combineFileAnonymizeResults,
  isSupportedDocumentFile,
  isTextDocument,
  type NamedAnonymizeResult,
} from "./batch.js";
import { LiveMirrorController } from "./mirror.js";

const SESSION_ID = "default-legal-case";
const mirrorController = new LiveMirrorController();
const utf8Decoder = new TextDecoder();

interface BatchProgressContext {
  index: number;
  total: number;
  filename: string;
}

interface QueuedFilePayload {
  filename: string;
  mimeType: string;
  bytes: Uint8Array;
}

let currentMaskedText = "";
let currentEntities: AnonymizeResult["entities"] = [];
let latestCheckpointId: string | null = null;
let reviewMode: "pills" | "text" = "pills";
let activeBatchContext: BatchProgressContext | null = null;
let progressHideTimer: number | null = null;
let toastHideTimer: number | null = null;
let runtimeMessageListener: ((message: unknown) => void) | null = null;
let wiredRoot: HTMLElement | null = null;
const activityLog: string[] = [];
let lastHealthReport: Record<string, unknown> | null = null;

function logActivity(level: "INFO" | "WARN" | "ERR", message: string): void {
  const ts = new Date().toISOString().slice(11, 19);
  activityLog.push(`[${ts}] [${level}] ${message}`);
  if (activityLog.length > 30) {
    activityLog.shift();
  }
  const logEl = document.getElementById("activity-log-output");
  if (logEl) {
    logEl.textContent = activityLog.join("\n");
  }
}

function byId<T extends HTMLElement>(id: string): T {
  const el = document.getElementById(id);
  if (!el) throw new Error(`Missing required element #${id}`);
  return el as T;
}

function showToast(message: string, isError = false): void {
  const toast = byId<HTMLDivElement>("toast");
  if (toastHideTimer !== null) {
    window.clearTimeout(toastHideTimer);
    toastHideTimer = null;
  }
  toast.textContent = message;
  toast.classList.toggle("toast-error", isError);
  toast.classList.remove("hidden");
  toastHideTimer = window.setTimeout(() => {
    toast.classList.add("hidden");
    toastHideTimer = null;
  }, isError ? 6000 : 2800);
}

async function sendNative(payload: RequestPayload): Promise<ResponseEnvelope> {
  const request: RequestEnvelope = {
    request_id: `req-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    session_id: SESSION_ID,
    ...payload,
  };

  const reply = (await chrome.runtime.sendMessage({
    type: "lps:native_request",
    request,
  })) as { ok: boolean; response?: ResponseEnvelope; error?: string };

  if (!reply?.ok || !reply.response) {
    throw new Error(reply?.error ?? "Native host request failed");
  }
  if (!reply.response.ok) {
    throw new Error(reply.response.error ?? "Host returned error");
  }
  return reply.response;
}

const SUPPORTED_LLM_LABELS: Record<string, string> = {
  "gemini.google.com": "Gemini",
  "claude.ai": "Claude",
  "chatgpt.com": "ChatGPT",
  "chat.openai.com": "ChatGPT",
};

export function detectSupportedProvider(url: string | undefined): string | null {
  if (!url) return null;
  try {
    const host = new URL(url).hostname;
    return SUPPORTED_LLM_LABELS[host] ?? null;
  } catch {
    return null;
  }
}

function isMissingReceiverError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return (
    msg.includes("Receiving end does not exist") ||
    msg.includes("Could not establish connection")
  );
}

export async function sendToActiveTab<T = unknown>(
  message: Record<string, unknown>
): Promise<T> {
  const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
  const activeTab = tabs[0];
  const tabId = activeTab?.id;
  if (tabId === undefined) {
    throw new Error("No active browser tab found.");
  }

  if (activeTab?.url && !detectSupportedProvider(activeTab.url)) {
    throw new Error(
      "Open Claude, Gemini, or ChatGPT in the active tab to insert or scan directly (or click Safe Copy)."
    );
  }

  try {
    return (await chrome.tabs.sendMessage(tabId, message)) as T;
  } catch (err) {
    if (isMissingReceiverError(err) && chrome.scripting?.executeScript) {
      logActivity("WARN", `Content script not loaded on tab ${tabId}; auto-injecting dist/content.js`);
      await chrome.scripting.executeScript({
        target: { tabId },
        files: ["dist/content.js"],
      });
      logActivity("INFO", `Injected dist/content.js into tab ${tabId}; retrying ${String(message.type ?? "")}`);
      return (await chrome.tabs.sendMessage(tabId, message)) as T;
    }
    if (isMissingReceiverError(err)) {
      throw new Error(
        "Tab connection not ready. Refresh the Claude/Gemini/ChatGPT tab once and try again."
      );
    }
    throw err;
  }
}

async function refreshActiveTabStatus(): Promise<void> {
  const banner = document.getElementById("tab-status-banner");
  if (!banner || typeof chrome === "undefined" || !chrome.tabs?.query) return;
  try {
    const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
    const provider = detectSupportedProvider(tabs[0]?.url);
    if (provider) {
      banner.textContent = `Connected to ${provider}`;
      banner.className = "context-pill context-ok";
    } else {
      banner.textContent = "Open Claude, Gemini, or ChatGPT to insert directly";
      banner.className = "context-pill context-warn";
    }
  } catch {
    banner.textContent = "Active tab unavailable";
    banner.className = "context-pill context-neutral";
  }
}

function showProgress(labelText: string, percent: number, autoHide = false): void {
  const box = byId<HTMLDivElement>("progress-box");
  const label = byId<HTMLSpanElement>("progress-label");
  const pct = byId<HTMLSpanElement>("progress-percent");
  const fill = byId<HTMLDivElement>("progress-fill");

  if (progressHideTimer !== null) {
    window.clearTimeout(progressHideTimer);
    progressHideTimer = null;
  }

  const clamped = Math.max(0, Math.min(100, Math.round(percent)));
  box.classList.remove("hidden", "progress-error");
  label.textContent = labelText;
  pct.textContent = `${clamped}%`;
  fill.style.width = `${clamped}%`;

  if (autoHide) {
    progressHideTimer = window.setTimeout(() => {
      box.classList.add("hidden");
      progressHideTimer = null;
    }, 1500);
  }
}

export function failProgress(errorMessage: string): void {
  const box = byId<HTMLDivElement>("progress-box");
  const label = byId<HTMLSpanElement>("progress-label");
  const pct = byId<HTMLSpanElement>("progress-percent");
  const fill = byId<HTMLDivElement>("progress-fill");

  if (progressHideTimer !== null) {
    window.clearTimeout(progressHideTimer);
    progressHideTimer = null;
  }

  box.classList.remove("hidden");
  box.classList.add("progress-error");
  label.textContent = errorMessage;
  pct.textContent = "Failed";
  fill.style.width = "100%";
  logActivity("ERR", errorMessage);
  showToast(errorMessage, true);
}

function updateProgress(event: StreamEvent): void {
  if (activeBatchContext) {
    const { index, total, filename } = activeBatchContext;
    const prefix = `File ${index} of ${total}: ${filename}`;
    const labelText = event.message ? `${prefix} — ${event.message}` : prefix;
    const overallPercent =
      total > 1 ? (((index - 1) + event.percent / 100) / total) * 100 : event.percent;
    showProgress(
      labelText,
      overallPercent,
      total === 1 && event.stage === "complete"
    );
    return;
  }

  showProgress(event.message, event.percent, event.stage === "complete");
}

function renderMaskedReview(): void {
  const pillsEl = byId<HTMLDivElement>("pills-review");
  const textEl = byId<HTMLTextAreaElement>("text-review");

  textEl.value = currentMaskedText;
  pillsEl.innerHTML = "";

  const insertBtn = document.getElementById("insert-safe-btn") as HTMLButtonElement | null;
  const copyBtn = document.getElementById("safe-copy-masked-btn") as HTMLButtonElement | null;
  const hasMasked = currentMaskedText.trim().length > 0;
  if (insertBtn) insertBtn.disabled = !hasMasked;
  if (copyBtn) copyBtn.disabled = !hasMasked;

  const entityBadge = document.getElementById("entity-count-badge");
  if (entityBadge) {
    entityBadge.textContent = `${currentEntities.length} ${currentEntities.length === 1 ? "entity" : "entities"} masked`;
    entityBadge.className = currentEntities.length > 0 ? "meta-badge" : "meta-badge meta-neutral";
  }

  if (!hasMasked) {
    pillsEl.innerHTML =
      '<span class="review-empty-state">Upload a PDF/TXT or paste text in Step 1. Masked tokens like <code>[[PERSON_1]]</code> will appear here for review before anything reaches the AI.</span>';
    pillsEl.classList.toggle("hidden", reviewMode !== "pills");
    textEl.classList.toggle("hidden", reviewMode !== "text");
    return;
  }

  let cursor = 0;
  const sorted = [...currentEntities].sort((a, b) => a.start - b.start);

  for (const ent of sorted) {
    if (ent.start < cursor || ent.end > currentMaskedText.length) continue;
    if (ent.start > cursor) {
      pillsEl.appendChild(
        document.createTextNode(currentMaskedText.slice(cursor, ent.start))
      );
    }

    const pill = document.createElement("button");
    pill.type = "button";
    pill.className = "entity-pill";
    pill.dataset.type = ent.entity_type;
    pill.textContent = ent.token;
    pill.title = `${ent.entity_type} (${Math.round(ent.confidence * 100)}% via ${ent.source}) • Hint: ${ent.preview_hint} — Click to edit or unmask`;
    pill.addEventListener("click", () => {
      void handlePillAction(ent.token, ent.entity_type);
    });

    pillsEl.appendChild(pill);
    cursor = ent.end;
  }

  if (cursor < currentMaskedText.length) {
    pillsEl.appendChild(document.createTextNode(currentMaskedText.slice(cursor)));
  }

  pillsEl.classList.toggle("hidden", reviewMode !== "pills");
  textEl.classList.toggle("hidden", reviewMode !== "text");
}

async function handlePillAction(token: string, entityType: string): Promise<void> {
  const action = window.prompt(
    `Edit vault entry for ${token} (${entityType}).\nType new plaintext value, or leave empty and press OK to unmask & allowlist:`
  );
  if (action === null) return;

  try {
    if (action.trim() === "") {
      await sendNative({
        action: "vault_unmask",
        params: { token, allowlist: true },
      });
      showToast(`Unmasked & allowlisted ${token}`);
    } else {
      await sendNative({
        action: "vault_upsert",
        params: { token, entity_type: entityType, plaintext: action.trim() },
      });
      showToast(`Updated ${token} in encrypted Vault`);
    }
    await refreshVault();
  } catch (err) {
    showToast(err instanceof Error ? err.message : String(err));
  }
}

function applyAnonymizeResult(res: AnonymizeResult): void {
  currentMaskedText = res.masked_text;
  currentEntities = res.entities;
  byId<HTMLSpanElement>("preserved-dates-badge").textContent =
    `${res.preserved_dates_count} dates preserved`;
  renderMaskedReview();
}

export async function processFileBatch(files: QueuedFilePayload[]): Promise<void> {
  if (files.length === 0) return;

  const includeNote = byId<HTMLInputElement>("ai-token-note-toggle").checked;
  const results: NamedAnonymizeResult[] = [];
  let activeFileIndex = 0;
  let activeFilename = files[0]!.filename;

  try {
    for (let i = 0; i < files.length; i++) {
      const file = files[i]!;
      activeFileIndex = i + 1;
      activeFilename = file.filename;
      activeBatchContext = {
        index: activeFileIndex,
        total: files.length,
        filename: file.filename,
      };
      showProgress(
        `File ${activeFileIndex} of ${files.length}: ${file.filename}`,
        (i / files.length) * 100,
        false
      );

      const includeNoteForFile = includeNote && results.length === 0;
      const resp = isTextDocument(file)
        ? await sendNative({
            action: "anonymize_text",
            params: {
              text: utf8Decoder.decode(file.bytes),
              include_ai_token_note: includeNoteForFile,
            },
          })
        : await sendNative({
            action: "anonymize_pdf",
            params: {
              filename: file.filename,
              pdf_base64: bytesToBase64(file.bytes),
              include_ai_token_note: includeNoteForFile,
            },
          });

      if (resp.data?.type === "anonymized") {
        results.push({ filename: file.filename, result: resp.data.value });
      }
    }

    activeBatchContext = null;
    if (results.length > 0) {
      applyAnonymizeResult(combineFileAnonymizeResults(results));
    }
    await refreshVault();

    const summary =
      files.length > 1
        ? `Sanitized ${files.length} files`
        : `Sanitized ${files[0]!.filename}`;
    showProgress(summary, 100, true);
    showToast(summary);
  } catch (err) {
    activeBatchContext = null;
    if (results.length > 0) {
      applyAnonymizeResult(combineFileAnonymizeResults(results));
    }
    const rawMsg = err instanceof Error ? err.message : String(err);
    const errorMsg =
      files.length > 1
        ? `File ${activeFileIndex} of ${files.length} (${activeFilename}): ${rawMsg}`
        : rawMsg;
    failProgress(errorMsg);
  }
}

async function handleSelectedFiles(fileList: FileList | File[] | null | undefined): Promise<void> {
  const allFiles = fileList ? Array.from(fileList) : [];
  if (allFiles.length === 0) return;

  const supported = allFiles.filter(isSupportedDocumentFile);
  if (supported.length === 0) {
    failProgress("Unsupported file type. Select or drop .pdf or .txt files.");
    return;
  }

  if (supported.length < allFiles.length) {
    showToast(
      `Skipped ${allFiles.length - supported.length} unsupported file(s); processing ${supported.length} supported file(s).`
    );
  }

  const payloads: QueuedFilePayload[] = [];
  for (const file of supported) {
    const buf = await file.arrayBuffer();
    payloads.push({
      filename: file.name,
      mimeType: file.type || "application/octet-stream",
      bytes: new Uint8Array(buf),
    });
  }

  await processFileBatch(payloads);
}

function renderMirrorList(): void {
  const container = byId<HTMLDivElement>("mirror-list");
  mirrorController.render(container, {
    onSafeCopyDeanonymized: (msg) => {
      void sendNative({
        action: "safe_copy",
        params: { text: msg.maskedText, deanonymize: true },
      })
        .then(() => showToast("Cloud-Safe Copied de-anonymized reply (History excluded)"))
        .catch((err) => showToast(err instanceof Error ? err.message : String(err)));
    },
    onCopyMasked: (msg) => {
      void navigator.clipboard
        .writeText(msg.maskedText)
        .then(() => showToast("Copied masked reply"));
    },
  });
}

async function refreshVault(query?: string): Promise<void> {
  try {
    const resp = await sendNative({
      action: "vault_list",
      params: { query: query ?? null },
    });
    if (resp.data?.type !== "vault_entries") return;

    const entries: VaultEntryDto[] = resp.data.value.entries;
    mirrorController.setVaultEntries(entries);
    renderMirrorList();

    const listEl = byId<HTMLDivElement>("vault-list");
    listEl.innerHTML = "";

    if (entries.length === 0) {
      listEl.innerHTML = `<p class="muted-note">No mappings stored in this case session.</p>`;
      return;
    }

    for (const entry of entries) {
      const item = document.createElement("div");
      item.className = "vault-item";

      const row = document.createElement("div");
      row.className = "vault-item-row";

      const meta = document.createElement("div");
      meta.innerHTML = `<strong>${entry.token}</strong> <span class="muted-note">(${entry.entity_type} • ${entry.usage_count}x)</span><div>${escapeHtml(entry.plaintext)}</div>`;

      const unmaskBtn = document.createElement("button");
      unmaskBtn.type = "button";
      unmaskBtn.className = "btn btn-secondary";
      unmaskBtn.textContent = "Unmask";
      unmaskBtn.addEventListener("click", () => {
        void sendNative({
          action: "vault_unmask",
          params: { token: entry.token, allowlist: true },
        }).then(() => refreshVault(query));
      });

      row.append(meta, unmaskBtn);
      item.appendChild(row);
      listEl.appendChild(item);
    }
  } catch (err) {
    showToast(err instanceof Error ? err.message : String(err));
  }
}

async function refreshHealth(): Promise<void> {
  const pill = byId<HTMLSpanElement>("host-status-pill");
  const out = byId<HTMLPreElement>("diagnostics-output");
  try {
    const resp = await sendNative({ action: "health" });
    if (resp.data?.type === "health") {
      const h = resp.data.value;
      lastHealthReport = h as unknown as Record<string, unknown>;
      pill.textContent = `Host Ready (${h.version})`;
      pill.className = "status-pill status-ok";
      out.textContent = JSON.stringify(h, null, 2);
      logActivity("INFO", `Host ready v${h.version} (ner=${h.ner_backend}, ocr=${h.ocr_backend})`);
      const ocrBadge = document.getElementById("ocr-status-badge");
      if (ocrBadge) {
        if (h.ocr_backend === "paddleocr_v4_onnx") {
          ocrBadge.textContent = "Local OCR Ready";
          ocrBadge.className = "context-pill context-ok";
        } else {
          ocrBadge.textContent = "OCR Models Missing (Text PDFs only)";
          ocrBadge.className = "context-pill context-warn";
          ocrBadge.title =
            "Place paddleocr_v4_det.onnx and paddleocr_v4_rec.onnx in models/ to scan image-only PDFs.";
        }
      }
    }
  } catch (err) {
    pill.textContent = "Host Offline";
    pill.className = "status-pill status-err";
    out.textContent = err instanceof Error ? err.message : String(err);
  }
}

function escapeHtml(input: string): string {
  return input
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

export function wireUi(): void {
  const root = document.getElementById("host-status-pill");
  if (root && wiredRoot === root) {
    return;
  }
  wiredRoot = root;
  currentMaskedText = "";
  currentEntities = [];
  latestCheckpointId = null;
  reviewMode = "pills";
  activeBatchContext = null;
  if (progressHideTimer !== null) {
    window.clearTimeout(progressHideTimer);
    progressHideTimer = null;
  }
  if (toastHideTimer !== null) {
    window.clearTimeout(toastHideTimer);
    toastHideTimer = null;
  }

  // Tabs
  document.querySelectorAll<HTMLButtonElement>(".tab-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      const tab = btn.dataset.tab;
      if (!tab) return;
      document.querySelectorAll(".tab-btn").forEach((b) => {
        b.classList.toggle("active", b === btn);
        b.setAttribute("aria-selected", String(b === btn));
      });
      document.querySelectorAll(".tab-panel").forEach((panel) => {
        panel.classList.toggle("active", panel.id === `tab-${tab}`);
      });
    });
  });

  // Review mode toggle
  byId<HTMLButtonElement>("mode-pills-btn").addEventListener("click", () => {
    reviewMode = "pills";
    byId("mode-pills-btn").classList.add("active");
    byId("mode-text-btn").classList.remove("active");
    renderMaskedReview();
  });
  byId<HTMLButtonElement>("mode-text-btn").addEventListener("click", () => {
    reviewMode = "text";
    byId("mode-text-btn").classList.add("active");
    byId("mode-pills-btn").classList.remove("active");
    renderMaskedReview();
  });

  // Drop zone & file browser
  const dropZone = byId<HTMLDivElement>("drop-zone");
  const fileInput = byId<HTMLInputElement>("file-input");

  byId<HTMLButtonElement>("browse-file-btn").addEventListener("click", () =>
    fileInput.click()
  );
  fileInput.addEventListener("change", () => {
    const selected = fileInput.files ? Array.from(fileInput.files) : [];
    fileInput.value = "";
    if (selected.length === 0) return;
    void handleSelectedFiles(selected);
  });

  dropZone.addEventListener("dragover", (e) => {
    e.preventDefault();
    dropZone.classList.add("drag-active");
  });
  dropZone.addEventListener("dragleave", () =>
    dropZone.classList.remove("drag-active")
  );
  dropZone.addEventListener("drop", (e) => {
    e.preventDefault();
    dropZone.classList.remove("drag-active");
    void handleSelectedFiles(e.dataTransfer?.files);
  });

  // Mask text
  byId<HTMLButtonElement>("mask-text-btn").addEventListener("click", () => {
    const text = byId<HTMLTextAreaElement>("raw-input").value;
    if (!text.trim()) return;
    const includeNote = byId<HTMLInputElement>("ai-token-note-toggle").checked;
    showProgress("Scanning text...", 0, false);
    void sendNative({
      action: "anonymize_text",
      params: { text, include_ai_token_note: includeNote },
    })
      .then((resp) => {
        if (resp.data?.type === "anonymized") {
          applyAnonymizeResult(resp.data.value);
          return refreshVault();
        }
      })
      .catch((err) => failProgress(err instanceof Error ? err.message : String(err)));
  });

  // Explicit Sanitize Chat Box
  byId<HTMLButtonElement>("sanitize-chatbox-btn").addEventListener("click", () => {
    void sendToActiveTab<{ ok: boolean; text?: string }>({ type: "lps:read_composer" })
      .then(async (res) => {
        const composerText = res.text ?? "";
        if (!composerText.trim()) {
          showToast("Chat box is empty");
          return;
        }
        const includeNote = byId<HTMLInputElement>("ai-token-note-toggle").checked;
        showProgress("Scanning chat box...", 0, false);
        const maskedResp = await sendNative({
          action: "anonymize_text",
          params: { text: composerText, include_ai_token_note: includeNote },
        });
        if (maskedResp.data?.type === "anonymized") {
          applyAnonymizeResult(maskedResp.data.value);
          await sendToActiveTab({
            type: "lps:insert_safe_text",
            text: maskedResp.data.value.masked_text,
          });
          await refreshVault();
          showToast("Sanitized chat box in place (not auto-sent)");
        }
      })
      .catch((err) => failProgress(err instanceof Error ? err.message : String(err)));
  });

  // Explicit Insert Safe Text
  byId<HTMLButtonElement>("insert-safe-btn").addEventListener("click", () => {
    if (!currentMaskedText) return;
    void sendToActiveTab<{ ok?: boolean }>({
      type: "lps:insert_safe_text",
      text: currentMaskedText,
    })
      .then((res) => {
        if (res && res.ok === false) {
          failProgress(
            "Could not find the AI chat input box on this page. Click inside the chat box or use Safe Copy."
          );
          return;
        }
        showToast("Inserted masked safe text into chat box (not auto-sent)");
      })
      .catch((err) => failProgress(err instanceof Error ? err.message : String(err)));
  });

  // Clear preview
  const clearBtn = document.getElementById("clear-review-btn");
  clearBtn?.addEventListener("click", () => {
    currentMaskedText = "";
    currentEntities = [];
    byId<HTMLTextAreaElement>("raw-input").value = "";
    byId<HTMLSpanElement>("preserved-dates-badge").textContent = "0 dates preserved";
    byId<HTMLDivElement>("progress-box").classList.add("hidden");
    renderMaskedReview();
  });

  // Explicit Safe Copy
  byId<HTMLButtonElement>("safe-copy-masked-btn").addEventListener("click", () => {
    if (!currentMaskedText) return;
    void sendNative({
      action: "safe_copy",
      params: { text: currentMaskedText, deanonymize: false },
    })
      .then(() => showToast("Copied via cloud-safe clipboard"))
      .catch((err) => showToast(err instanceof Error ? err.message : String(err)));
  });

  // Port & Restore: Capture Thread
  byId<HTMLButtonElement>("capture-thread-btn").addEventListener("click", () => {
    void sendToActiveTab<{
      ok: boolean;
      provider: string;
      title: string;
      turns: ThreadTurn[];
    }>({ type: "lps:capture_thread" })
      .then(async (captured) => {
        const resp = await sendNative({
          action: "thread_capture",
          params: {
            provider: captured.provider,
            title: captured.title,
            turns: captured.turns,
          },
        });
        if (resp.data?.type === "thread_captured") {
          const dto = resp.data.value;
          latestCheckpointId = dto.checkpoint_id;
          byId<HTMLParagraphElement>("checkpoint-meta").textContent =
            `Checkpoint saved (${dto.turn_count} turns, ${dto.rescan_redactions} firewall redactions)`;
          showToast("Encrypted thread checkpoint saved");
        }
      })
      .catch((err) => showToast(err instanceof Error ? err.message : String(err)));
  });

  byId<HTMLButtonElement>("generate-handoff-btn").addEventListener("click", () => {
    if (!latestCheckpointId) {
      showToast("Capture a thread first");
      return;
    }
    const mode = byId<HTMLSelectElement>("handoff-mode-select").value as HandoffMode;
    void sendNative({
      action: "thread_handoff",
      params: { checkpoint_id: latestCheckpointId, mode },
    })
      .then((resp) => {
        if (resp.data?.type === "thread_handoff_brief") {
          byId<HTMLTextAreaElement>("handoff-output").value = resp.data.value.brief;
          showToast(`Generated ${mode} handoff brief (${resp.data.value.turn_count} turns)`);
        }
      })
      .catch((err) => showToast(err instanceof Error ? err.message : String(err)));
  });

  byId<HTMLButtonElement>("insert-handoff-btn").addEventListener("click", () => {
    const brief = byId<HTMLTextAreaElement>("handoff-output").value;
    if (!brief) return;
    void sendToActiveTab({ type: "lps:insert_safe_text", text: brief })
      .then(() => showToast("Inserted masked handoff brief"))
      .catch((err) => showToast(err instanceof Error ? err.message : String(err)));
  });

  byId<HTMLButtonElement>("copy-handoff-btn").addEventListener("click", () => {
    const brief = byId<HTMLTextAreaElement>("handoff-output").value;
    if (!brief) return;
    void navigator.clipboard
      .writeText(brief)
      .then(() => showToast("Copied masked handoff brief"));
  });

  // Vault controls
  byId<HTMLButtonElement>("refresh-vault-btn").addEventListener("click", () => {
    const q = byId<HTMLInputElement>("vault-search").value;
    void refreshVault(q);
  });
  byId<HTMLInputElement>("vault-search").addEventListener("input", (e) => {
    void refreshVault((e.target as HTMLInputElement).value);
  });
  byId<HTMLFormElement>("custom-term-form").addEventListener("submit", (e) => {
    e.preventDefault();
    const term = byId<HTMLInputElement>("custom-term-input").value.trim();
    const entityType = byId<HTMLSelectElement>("custom-term-type").value;
    if (!term) return;
    void sendNative({
      action: "vault_upsert",
      params: { token: null, entity_type: entityType, plaintext: term },
    }).then(() => {
      byId<HTMLInputElement>("custom-term-input").value = "";
      showToast(`Added ${term} to encrypted Vault`);
      return refreshVault();
    });
  });

  const runDiagnosticsSelfTest = async (): Promise<void> => {
    const out = byId<HTMLPreElement>("diagnostics-output");
    logActivity("INFO", "Running end-to-end diagnostics self-test...");
    await refreshHealth();

    let activeTabUrl = "unknown";
    let detectedProvider: string | null = null;
    try {
      const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
      activeTabUrl = tabs[0]?.url ?? "unavailable";
      detectedProvider = detectSupportedProvider(tabs[0]?.url);
    } catch (err) {
      logActivity("ERR", `tabs.query failed: ${err instanceof Error ? err.message : String(err)}`);
    }

    let contentPing: Record<string, unknown>;
    if (!detectedProvider) {
      contentPing = {
        ok: false,
        reason: "Active tab is not Claude, Gemini, or ChatGPT",
      };
    } else {
      try {
        contentPing = await sendToActiveTab<Record<string, unknown>>({ type: "lps:ping" });
        logActivity(
          "INFO",
          `Content script ping OK on ${detectedProvider} (composerFound=${String(contentPing.composerFound)})`
        );
      } catch (err) {
        const reason = err instanceof Error ? err.message : String(err);
        contentPing = { ok: false, error: reason };
        logActivity("ERR", `Content script ping failed: ${reason}`);
      }
    }

    const report = {
      timestamp: new Date().toISOString(),
      host: lastHealthReport ?? { status: "offline" },
      active_tab: {
        url: activeTabUrl,
        provider: detectedProvider,
      },
      content_script_ping: contentPing,
    };
    out.textContent = JSON.stringify(report, null, 2);
    showToast(
      contentPing.ok ? "Self-test passed (Host + Content Script OK)" : "Self-test complete — see Diagnostics",
      !contentPing.ok
    );
  };

  document.getElementById("run-diagnostics-btn")?.addEventListener("click", () => {
    void runDiagnosticsSelfTest();
  });

  document.getElementById("copy-diagnostics-btn")?.addEventListener("click", () => {
    const diagText = byId<HTMLPreElement>("diagnostics-output").textContent ?? "";
    const logText = activityLog.join("\n");
    const fullReport = `${diagText}\n\n--- Activity Log ---\n${logText}`;
    void navigator.clipboard
      ?.writeText(fullReport)
      .then(() => showToast("Copied diagnostics report to clipboard"));
  });

  byId<HTMLButtonElement>("check-health-btn").addEventListener("click", () => {
    void refreshHealth();
  });

  byId<HTMLButtonElement>("reset-case-btn").addEventListener("click", () => {
    if (!window.confirm("Delete all Vault mappings and checkpoints for this case session?")) {
      return;
    }
    void sendNative({
      action: "session_delete",
      params: { target_session_id: SESSION_ID },
    }).then(() => {
      currentMaskedText = "";
      currentEntities = [];
      latestCheckpointId = null;
      mirrorController.clear();
      renderMaskedReview();
      renderMirrorList();
      void refreshVault();
      showToast("Case session wiped from SQLCipher vault");
    });
  });

  // Listen to background push events (streaming progress, live assistant deltas, isolated file drops)
  if (typeof chrome !== "undefined" && chrome.runtime?.onMessage) {
    if (runtimeMessageListener && chrome.runtime.onMessage.removeListener) {
      chrome.runtime.onMessage.removeListener(runtimeMessageListener);
    }
    runtimeMessageListener = (message: unknown) => {
      if (!message || typeof message !== "object" || !("type" in message)) return;
      const msg = message as Record<string, unknown>;

      if (msg.type === "lps:stream" && msg.event) {
        updateProgress(msg.event as StreamEvent);
      } else if (msg.type === "lps:assistant_delta") {
        mirrorController.applyDelta(msg as unknown as AssistantDeltaEvent);
        renderMirrorList();
      } else if (msg.type === "lps:dropped_file") {
        const dropped = msg as unknown as DroppedFileEvent;
        void processFileBatch([
          {
            filename: dropped.filename,
            mimeType: dropped.mimeType,
            bytes: base64ToBytes(dropped.base64),
          },
        ]);
      } else if (msg.type === "lps:dropped_files") {
        const dropped = msg as unknown as DroppedFilesEvent;
        void processFileBatch(
          dropped.files.map((f) => ({
            filename: f.filename,
            mimeType: f.mimeType,
            bytes: base64ToBytes(f.base64),
          }))
        );
      }
    };
    chrome.runtime.onMessage.addListener(runtimeMessageListener);
  }

  renderMaskedReview();
  renderMirrorList();
  void refreshHealth();
  void refreshVault();
  void refreshActiveTabStatus();

  if (typeof chrome !== "undefined" && chrome.tabs?.onActivated) {
    chrome.tabs.onActivated.addListener(() => {
      void refreshActiveTabStatus();
    });
  }
  if (typeof chrome !== "undefined" && chrome.tabs?.onUpdated) {
    chrome.tabs.onUpdated.addListener((_tabId, changeInfo) => {
      if (changeInfo.url || changeInfo.status === "complete") {
        void refreshActiveTabStatus();
      }
    });
  }
}

if (typeof document !== "undefined" && document.getElementById("host-status-pill")) {
  wireUi();
}
