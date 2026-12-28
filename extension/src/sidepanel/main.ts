import type { EngineLifecycleState } from "../background.js";
import {
  commitsMatch,
  getBuildCommit,
  getBuildTime,
  isRealCommitSha,
} from "../shared/build-info.js";
import { base64ToBytes, bytesToBase64 } from "../shared/chunking.js";
import {
  StructuredLogger,
  type LogLevel,
  type StructuredLogEntry,
} from "../shared/logger.js";
import type {
  AnonymizeResult,
  AssistantDeltaEvent,
  DroppedFileEvent,
  DroppedFilesEvent,
  HandoffMode,
  HealthPayload,
  RequestEnvelope,
  RequestPayload,
  ResponseEnvelope,
  SessionSummaryDto,
  StreamEvent,
  ThreadCheckpointDto,
  ThreadTurn,
  VaultEntryDto,
} from "../shared/types.js";
import {
  combineFileAnonymizeResults,
  isSupportedDocumentFile,
  isTextDocument,
  type NamedAnonymizeResult,
} from "./batch.js";
import {
  TabContextStore,
  resolveAgentProfile,
  type TabContextState,
} from "./tab_context.js";

const DEFAULT_SESSION_ID = "default-legal-case";
const FALLBACK_TAB_ID = -1;
const utf8Decoder = new TextDecoder();

interface BatchProgressContext {
  index: number;
  total: number;
  filename: string;
  targetTabId?: number;
}

interface QueuedFilePayload {
  filename: string;
  mimeType: string;
  bytes: Uint8Array;
}

let activeSessionId = DEFAULT_SESSION_ID;
let knownSessions: SessionSummaryDto[] = [];
let sharedCheckpoints: ThreadCheckpointDto[] = [];
let sharedCheckpointId: string | null = null;
let sharedCheckpointMeta = "No checkpoint captured in this matter yet.";
let sharedHandoffOutput = "";
let tabStore = new TabContextStore();
let structuredLogger = new StructuredLogger(200);
let logScopeFilter: "tab" | "all" = "tab";
let activeBatchContext: BatchProgressContext | null = null;
let progressHideTimer: number | null = null;
let toastHideTimer: number | null = null;
let runtimeMessageListener:
  | ((message: unknown, sender?: chrome.runtime.MessageSender) => void)
  | null = null;
let tabActivatedListener: ((activeInfo: { tabId: number }) => void) | null = null;
let tabUpdatedListener:
  | ((tabId: number, changeInfo: { url?: string; status?: string }, tab?: chrome.tabs.Tab) => void)
  | null = null;
let tabRemovedListener: ((tabId: number) => void) | null = null;
let wiredRoot: HTMLElement | null = null;
let lastHealthReport: Record<string, unknown> | null = null;
let engineState: EngineLifecycleState = {
  status: "starting",
  connected: false,
  manuallyStopped: false,
  reconnectAttempts: 0,
  lastError: null,
  startedAt: null,
};

function applyEngineStateUi(state: EngineLifecycleState): void {
  engineState = state;
  const pill = document.getElementById("host-status-pill");
  const toggleBtn = document.getElementById("engine-toggle-btn") as HTMLButtonElement | null;
  const hostVersion =
    typeof lastHealthReport?.version === "string" ? lastHealthReport.version : null;

  if (pill) {
    if (state.status === "running") {
      pill.textContent = hostVersion ? `Host Ready (${hostVersion})` : "Engine Running";
      pill.className = "status-pill status-ok";
    } else if (state.status === "starting") {
      pill.textContent = "Starting...";
      pill.className = "status-pill status-warn";
    } else if (state.status === "reconnecting") {
      pill.textContent = "Reconnecting...";
      pill.className = "status-pill status-warn";
    } else if (state.status === "stopped") {
      pill.textContent = "Engine Stopped";
      pill.className = "status-pill status-idle";
    } else {
      pill.textContent = "Host Offline";
      pill.className = "status-pill status-err";
    }
  }

  if (toggleBtn) {
    const isStoppedOrErr = state.status === "stopped" || state.status === "error";
    toggleBtn.textContent = isStoppedOrErr ? "Start Engine" : "Stop";
    toggleBtn.classList.toggle("btn-engine-start", isStoppedOrErr);
    toggleBtn.classList.toggle("btn-engine-stop", !isStoppedOrErr);
    toggleBtn.title = isStoppedOrErr
      ? "Start the local privacy engine in the background"
      : "Stop the local privacy engine to free memory";
  }
}

async function sendEngineControl(
  type: "lps:engine_status" | "lps:engine_start" | "lps:engine_stop" | "lps:engine_restart"
): Promise<EngineLifecycleState | null> {
  if (typeof chrome === "undefined" || !chrome.runtime?.sendMessage) {
    return null;
  }
  try {
    const resp = (await chrome.runtime.sendMessage({ type })) as
      | { ok?: boolean; state?: EngineLifecycleState; error?: string }
      | undefined;
    if (resp?.state) {
      applyEngineStateUi(resp.state);
      return resp.state;
    }
    return null;
  } catch {
    return null;
  }
}

async function bootstrapEngineOnOpen(): Promise<void> {
  const current = await sendEngineControl("lps:engine_status");
  if (current?.manuallyStopped) {
    logEvent("INFO", "engine_kept_stopped", "Engine is manually stopped; click Start Engine to resume");
    return;
  }
  if (current && !current.connected) {
    logEvent("INFO", "engine_autostart", "Auto-starting local privacy engine on extension open");
    await sendEngineControl("lps:engine_start");
  }
  await refreshHealth();
  await refreshSessions();
  await refreshVault();
  await refreshCheckpoints();
}

export function getTabContextStore(): TabContextStore {
  return tabStore;
}

export function getStructuredLogger(): StructuredLogger {
  return structuredLogger;
}

function getExtensionVersion(): string {
  try {
    return chrome.runtime.getManifest?.()?.version ?? "5.3.0";
  } catch {
    return "5.3.0";
  }
}

function updateBuildInfoUi(hostHealth?: HealthPayload): void {
  const extVersion = getExtensionVersion();
  const extCommit = getBuildCommit();
  const extBuilt = getBuildTime();

  const versionBadge = document.getElementById("ext-version-badge");
  if (versionBadge) {
    versionBadge.textContent = `LPS v${extVersion}`;
    const hostLine = hostHealth
      ? `\nHost: v${hostHealth.version} (${hostHealth.build_commit || "legacy"}${hostHealth.build_time ? ` · ${hostHealth.build_time}` : ""})`
      : "\nHost: connecting...";
    versionBadge.title = `Extension: v${extVersion} (${extCommit} · ${extBuilt})${hostLine}`;
  }

  const bar = document.getElementById("build-info-bar");
  if (!bar) return;

  if (!hostHealth) {
    bar.textContent = `Ext v${extVersion} · ${extCommit} (${extBuilt})`;
    bar.className = "build-info-bar build-neutral";
    bar.title = `Extension built ${extBuilt} from commit ${extCommit}. Waiting for host version...`;
    return;
  }

  const hostCommit = (hostHealth.build_commit ?? "").trim();
  const hostLabel = hostCommit || "legacy";
  const versionMismatch = extVersion !== hostHealth.version;
  const commitMismatch =
    isRealCommitSha(extCommit) &&
    isRealCommitSha(hostCommit) &&
    !commitsMatch(extCommit, hostCommit);

  if (versionMismatch || commitMismatch) {
    bar.textContent = `⚠ Mismatch: Ext v${extVersion} (${extCommit}) ≠ Host v${hostHealth.version} (${hostLabel})`;
    bar.className = "build-info-bar build-warn";
    bar.title =
      `Extension (${extCommit}, built ${extBuilt}) and Host (${hostLabel}${hostHealth.build_time ? `, built ${hostHealth.build_time}` : ""}) are out of sync. ` +
      "Run .\\scripts\\update.ps1 or click Reload in chrome://extensions.";
  } else {
    const suffix = isRealCommitSha(extCommit) ? ` · ${extCommit}` : extBuilt !== "dev" ? ` · ${extBuilt}` : "";
    bar.textContent = `✓ Ext v${extVersion}${suffix} · Host v${hostHealth.version} (${hostLabel})`;
    bar.className = "build-info-bar build-ok";
    bar.title =
      `Extension: v${extVersion} (${extCommit} · ${extBuilt})\n` +
      `Host: v${hostHealth.version} (${hostLabel}${hostHealth.build_time ? ` · ${hostHealth.build_time}` : ""})`;
  }
}

function getCurrentContext(): TabContextState {
  const existing = tabStore.getActiveContext();
  if (existing) return existing;
  return tabStore.setActiveTab(FALLBACK_TAB_ID, "");
}

function renderStructuredLogs(): void {
  const logEl = document.getElementById("activity-log-output");
  if (!logEl) return;
  const activeTabId = tabStore.getActiveTabId();
  const filter =
    logScopeFilter === "tab" && activeTabId !== null && activeTabId !== FALLBACK_TAB_ID
      ? { tabId: activeTabId }
      : undefined;
  logEl.textContent = structuredLogger.formatLines(filter);
}

function logEvent(
  level: LogLevel,
  event: string,
  message: string,
  context?: Record<string, unknown>,
  explicitTabId?: number
): StructuredLogEntry {
  const active = tabStore.getActiveContext();
  const tabId =
    explicitTabId ??
    (active && active.tabId !== FALLBACK_TAB_ID ? active.tabId : undefined);
  const provider =
    explicitTabId !== undefined
      ? tabStore.getTab(explicitTabId)?.profile.key
      : active?.profile.key;
  const entry = structuredLogger.log(level, "sidepanel", event, message, {
    tabId,
    provider,
    context,
  });
  renderStructuredLogs();
  return entry;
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
    session_id: activeSessionId,
    ...payload,
  };

  const reply = (await chrome.runtime.sendMessage({
    type: "lps:native_request",
    request,
  })) as { ok: boolean; response?: ResponseEnvelope; error?: string };

  if (!reply?.ok || !reply.response) {
    const err = reply?.error ?? "Native host request failed";
    logEvent("ERROR", "native_request_error", err, { action: payload.action });
    throw new Error(err);
  }
  if (!reply.response.ok) {
    const err = reply.response.error ?? "Host returned error";
    logEvent("ERROR", "native_host_error", err, { action: payload.action });
    throw new Error(err);
  }
  return reply.response;
}

export function composeFinalSendText(userPrompt: string, maskedText: string): string {
  const prompt = userPrompt.trim();
  const body = maskedText.trim();
  if (!prompt) return maskedText;
  if (!body) return prompt;
  const noticeEnd = body.indexOf("]\n\n");
  if (body.startsWith("[Privacy Notice:") && noticeEnd !== -1) {
    const header = body.slice(0, noticeEnd + 1);
    const rest = body.slice(noticeEnd + 3);
    return `${header}\n\nInstruction: ${prompt}\n\n${rest}`;
  }
  return `Instruction: ${prompt}\n\n${body}`;
}

export function detectSupportedProvider(url: string | undefined): string | null {
  const { profile } = resolveAgentProfile(url);
  return profile.supported ? profile.label : null;
}

function isMissingReceiverError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return (
    msg.includes("Receiving end does not exist") ||
    msg.includes("Could not establish connection")
  );
}

const inFlightInjections = new Map<number, Promise<void>>();

export async function sendToTab<T = unknown>(
  tabId: number,
  tabUrl: string | undefined,
  message: Record<string, unknown>
): Promise<T> {
  if (tabUrl && !resolveAgentProfile(tabUrl).profile.supported) {
    throw new Error(
      "Open Claude, Gemini, or ChatGPT in the active tab to insert or scan directly (or click Safe Copy)."
    );
  }

  try {
    return (await chrome.tabs.sendMessage(tabId, message)) as T;
  } catch (err) {
    if (isMissingReceiverError(err) && chrome.scripting?.executeScript) {
      let injection = inFlightInjections.get(tabId);
      if (!injection) {
        logEvent(
          "WARN",
          "content_auto_inject",
          `Content script missing on tab ${tabId}; injecting dist/content.js`,
          { messageType: message.type },
          tabId
        );
        injection = chrome.scripting
          .executeScript({
            target: { tabId },
            files: ["dist/content.js"],
          })
          .then(() => {
            logEvent(
              "INFO",
              "content_inject_ok",
              `Injected dist/content.js into tab ${tabId}; retrying ${String(message.type ?? "")}`,
              { messageType: message.type },
              tabId
            );
          })
          .finally(() => {
            inFlightInjections.delete(tabId);
          });
        inFlightInjections.set(tabId, injection);
      }
      await injection;
      return (await chrome.tabs.sendMessage(tabId, message)) as T;
    }
    if (isMissingReceiverError(err)) {
      const msg =
        "Tab connection not ready. Refresh the Claude/Gemini/ChatGPT tab once and try again.";
      logEvent("ERROR", "tab_receiver_missing", msg, { messageType: message.type }, tabId);
      throw new Error(msg);
    }
    logEvent(
      "ERROR",
      "tab_message_failed",
      err instanceof Error ? err.message : String(err),
      { messageType: message.type },
      tabId
    );
    throw err;
  }
}

export async function sendToActiveTab<T = unknown>(
  message: Record<string, unknown>
): Promise<T> {
  const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
  const activeTab = tabs[0];
  if (!activeTab || activeTab.id === undefined) {
    throw new Error("No active browser tab found.");
  }
  return sendToTab<T>(activeTab.id, activeTab.url, message);
}

function applyContextualUiForTab(ctx: TabContextState): void {
  const banner = document.getElementById("tab-status-banner");
  const tabLabel = ctx.tabId !== FALLBACK_TAB_ID ? `Tab #${ctx.tabId}` : "Active Tab";

  if (banner) {
    if (!ctx.profile.supported) {
      banner.textContent = `${ctx.profile.label} — Safe Copy only`;
      banner.className = "context-pill context-warn";
      banner.title = ctx.profile.composerHint;
    } else if (ctx.connected && ctx.composerFound) {
      banner.textContent = `${ctx.profile.label} • ${tabLabel} • Ready`;
      banner.className = "context-pill context-ok";
      banner.title = ctx.profile.composerHint;
    } else if (ctx.connected) {
      banner.textContent = `${ctx.profile.label} • ${tabLabel} • Waiting for chat box`;
      banner.className = "context-pill context-warn";
      banner.title = "Content script is connected, but the chat input box is not mounted yet.";
    } else {
      banner.textContent = `${ctx.profile.label} • ${tabLabel} • Connecting...`;
      banner.className = "context-pill context-neutral";
      banner.title = ctx.profile.composerHint;
    }
  }

  const insertBtn = document.getElementById("insert-safe-btn") as HTMLButtonElement | null;
  if (insertBtn) {
    insertBtn.textContent = ctx.profile.insertCta;
    insertBtn.title = ctx.profile.composerHint;
  }

  const sanitizeBtn = document.getElementById("sanitize-chatbox-btn") as HTMLButtonElement | null;
  if (sanitizeBtn) {
    sanitizeBtn.textContent = ctx.profile.sanitizeCta;
    sanitizeBtn.disabled = !ctx.profile.supported;
    sanitizeBtn.title = ctx.profile.supported
      ? `Mask text currently typed in ${ctx.profile.label}'s chat box`
      : ctx.profile.composerHint;
  }

  const captureBtn = document.getElementById("capture-thread-btn") as HTMLButtonElement | null;
  if (captureBtn) {
    captureBtn.textContent = ctx.profile.captureCta;
    captureBtn.disabled = !ctx.profile.supported;
  }

  const insertHandoffBtn = document.getElementById("insert-handoff-btn") as HTMLButtonElement | null;
  if (insertHandoffBtn) {
    insertHandoffBtn.textContent = ctx.profile.insertHandoffCta;
    insertHandoffBtn.disabled = !ctx.profile.supported;
  }

  const mirrorLabel = document.getElementById("mirror-context-label");
  if (mirrorLabel) {
    mirrorLabel.textContent = ctx.profile.supported
      ? `Isolated live mirror for ${ctx.profile.label} (${tabLabel}). Real client names never touch the host LLM DOM.`
      : `No supported AI chat active (${ctx.profile.label}). Switch to a Claude, Gemini, or ChatGPT tab to view its isolated Live Mirror.`;
  }
}

function syncDomFromContext(ctx: TabContextState): void {
  const rawInputEl = document.getElementById("raw-input") as HTMLTextAreaElement | null;
  if (rawInputEl && rawInputEl.value !== ctx.rawInput) {
    rawInputEl.value = ctx.rawInput;
  }
  const promptEl = document.getElementById("user-prompt-input") as HTMLInputElement | null;
  if (promptEl && promptEl.value !== ctx.userPrompt) {
    promptEl.value = ctx.userPrompt;
  }

  const datesBadge = document.getElementById("preserved-dates-badge");
  if (datesBadge) {
    datesBadge.textContent = `${ctx.preservedDatesCount} dates preserved`;
  }

  const pillsBtn = document.getElementById("mode-pills-btn");
  const textBtn = document.getElementById("mode-text-btn");
  pillsBtn?.classList.toggle("active", ctx.reviewMode === "pills");
  textBtn?.classList.toggle("active", ctx.reviewMode === "text");

  const checkpointMeta = document.getElementById("checkpoint-meta");
  if (checkpointMeta) {
    checkpointMeta.textContent = sharedCheckpointMeta;
  }

  const handoffOutput = document.getElementById("handoff-output") as HTMLTextAreaElement | null;
  if (handoffOutput) {
    handoffOutput.value = sharedHandoffOutput;
  }

  applyContextualUiForTab(ctx);
  renderMaskedReview();
  renderMirrorList();
  renderStructuredLogs();
}

export async function refreshActiveTabContext(): Promise<TabContextState | null> {
  if (typeof chrome === "undefined" || !chrome.tabs?.query) {
    return getCurrentContext();
  }

  try {
    const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
    const activeTab = tabs[0];
    if (!activeTab || activeTab.id === undefined) {
      return getCurrentContext();
    }

    const prevTabId = tabStore.getActiveTabId();
    const ctx = tabStore.setActiveTab(activeTab.id, activeTab.url ?? "");
    if (prevTabId !== null && prevTabId !== activeTab.id) {
      logEvent(
        "INFO",
        "tab_switched",
        `Switched context to ${ctx.profile.label} (tab ${activeTab.id})`,
        { previousTabId: prevTabId, hostname: ctx.hostname },
        activeTab.id
      );
    }

    syncDomFromContext(ctx);

    if (ctx.profile.supported) {
      try {
        const ping = await sendToTab<{
          ok?: boolean;
          provider?: string;
          composerFound?: boolean;
          assistantMessageCount?: number;
        }>(activeTab.id, activeTab.url, { type: "lps:ping" });

        ctx.connected = Boolean(ping?.ok);
        ctx.composerFound = Boolean(ping?.composerFound);
        ctx.assistantMessageCount = Number(ping?.assistantMessageCount ?? 0);
        ctx.lastError = null;
        ctx.lastSyncedAt = new Date().toISOString();
      } catch (err) {
        ctx.connected = false;
        ctx.composerFound = false;
        ctx.lastError = err instanceof Error ? err.message : String(err);
      }

      if (tabStore.getActiveTabId() === activeTab.id) {
        applyContextualUiForTab(ctx);
      }
    }

    return ctx;
  } catch (err) {
    logEvent(
      "ERROR",
      "tab_query_failed",
      err instanceof Error ? err.message : String(err)
    );
    return getCurrentContext();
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
  getCurrentContext().lastError = errorMessage;
  logEvent("ERROR", "ui_action_failed", errorMessage);
  showToast(errorMessage, true);
}

function updateProgress(event: StreamEvent): void {
  if (activeBatchContext) {
    if (
      activeBatchContext.targetTabId !== undefined &&
      tabStore.getActiveTabId() !== null &&
      activeBatchContext.targetTabId !== tabStore.getActiveTabId()
    ) {
      return;
    }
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
  const ctx = getCurrentContext();
  const pillsEl = byId<HTMLDivElement>("pills-review");
  const textEl = byId<HTMLTextAreaElement>("text-review");

  textEl.value = ctx.maskedText;
  pillsEl.innerHTML = "";

  const insertBtn = document.getElementById("insert-safe-btn") as HTMLButtonElement | null;
  const copyBtn = document.getElementById("safe-copy-masked-btn") as HTMLButtonElement | null;
  const hasMasked = ctx.maskedText.trim().length > 0;
  if (insertBtn) insertBtn.disabled = !hasMasked || !ctx.profile.supported;
  if (copyBtn) copyBtn.disabled = !hasMasked;

  const entityBadge = document.getElementById("entity-count-badge");
  if (entityBadge) {
    entityBadge.textContent = `${ctx.entities.length} ${ctx.entities.length === 1 ? "entity" : "entities"} masked`;
    entityBadge.className = ctx.entities.length > 0 ? "meta-badge" : "meta-badge meta-neutral";
  }

  if (!hasMasked) {
    pillsEl.innerHTML =
      '<span class="review-empty-state">Upload a PDF/TXT or paste text in Step 1. Masked tokens like <code>[[PERSON_1]]</code> will appear here for review before anything reaches the AI.</span>';
    pillsEl.classList.toggle("hidden", ctx.reviewMode !== "pills");
    textEl.classList.toggle("hidden", ctx.reviewMode !== "text");
    return;
  }

  let cursor = 0;
  const sorted = [...ctx.entities].sort((a, b) => a.start - b.start);

  for (const ent of sorted) {
    if (ent.start < cursor || ent.end > ctx.maskedText.length) continue;
    if (ent.start > cursor) {
      pillsEl.appendChild(
        document.createTextNode(ctx.maskedText.slice(cursor, ent.start))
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

  if (cursor < ctx.maskedText.length) {
    pillsEl.appendChild(document.createTextNode(ctx.maskedText.slice(cursor)));
  }

  pillsEl.classList.toggle("hidden", ctx.reviewMode !== "pills");
  textEl.classList.toggle("hidden", ctx.reviewMode !== "text");
}

function restoreTokenInPreview(ctx: TabContextState, token: string, plaintext: string): void {
  if (!ctx.maskedText.includes(token)) return;
  let nextText = "";
  let cursor = 0;
  let shift = 0;
  const nextEntities: AnonymizeResult["entities"] = [];
  const sorted = [...ctx.entities].sort((a, b) => a.start - b.start);

  for (const ent of sorted) {
    if (ent.start < cursor || ent.end > ctx.maskedText.length) continue;
    const prefix = ctx.maskedText.slice(cursor, ent.start);
    nextText += prefix;
    if (ent.token === token) {
      nextText += plaintext;
      shift += plaintext.length - (ent.end - ent.start);
    } else {
      nextText += ctx.maskedText.slice(ent.start, ent.end);
      nextEntities.push({
        ...ent,
        start: ent.start + shift,
        end: ent.end + shift,
      });
    }
    cursor = ent.end;
  }
  nextText += ctx.maskedText.slice(cursor);
  // Also replace any occurrences not tracked in entity pills.
  ctx.maskedText = nextText.split(token).join(plaintext);
  ctx.entities = nextEntities;
  renderMaskedReview();
}

async function handlePillAction(token: string, entityType: string): Promise<void> {
  const action = window.prompt(
    `Edit vault entry for ${token} (${entityType}).\nType new plaintext value, or leave empty and press OK to unmask & allowlist:`
  );
  if (action === null) return;

  try {
    if (action.trim() === "") {
      const resp = await sendNative({
        action: "vault_unmask",
        params: { token, allowlist: true },
      });
      if (resp.data?.type === "vault_unmasked") {
        restoreTokenInPreview(getCurrentContext(), token, resp.data.value.plaintext);
      }
      logEvent("INFO", "vault_unmask", `Unmasked and allowlisted ${token}`);
      showToast(`Unmasked & allowlisted ${token}`);
    } else {
      await sendNative({
        action: "vault_upsert",
        params: { token, entity_type: entityType, plaintext: action.trim() },
      });
      logEvent("INFO", "vault_upsert", `Updated ${token} in encrypted Vault`);
      showToast(`Updated ${token} in encrypted Vault`);
    }
    await refreshVault();
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    logEvent("ERROR", "pill_action_failed", msg);
    showToast(msg, true);
  }
}

function applyAnonymizeResult(res: AnonymizeResult, targetTabId?: number): void {
  const ctx =
    targetTabId !== undefined ? tabStore.getOrCreate(targetTabId) : getCurrentContext();
  ctx.maskedText = res.masked_text;
  ctx.entities = res.entities;
  ctx.preservedDatesCount = res.preserved_dates_count;
  ctx.lastError = null;

  if (tabStore.getActiveTabId() === ctx.tabId || targetTabId === undefined) {
    byId<HTMLSpanElement>("preserved-dates-badge").textContent =
      `${res.preserved_dates_count} dates preserved`;
    renderMaskedReview();
  }
}

export async function processFileBatch(
  files: QueuedFilePayload[],
  targetTabId?: number
): Promise<void> {
  if (files.length === 0) return;

  const includeNote = byId<HTMLInputElement>("ai-token-note-toggle").checked;
  const results: NamedAnonymizeResult[] = [];
  let activeFileIndex = 0;
  let activeFilename = files[0]!.filename;

  logEvent(
    "INFO",
    "file_batch_start",
    `Processing ${files.length} file(s): ${files.map((f) => f.filename).join(", ")}`,
    { fileCount: files.length },
    targetTabId
  );

  try {
    for (let i = 0; i < files.length; i++) {
      const file = files[i]!;
      activeFileIndex = i + 1;
      activeFilename = file.filename;
      activeBatchContext = {
        index: activeFileIndex,
        total: files.length,
        filename: file.filename,
        targetTabId,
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

      if (resp.data?.type !== "anonymized") {
        throw new Error(
          `Unexpected response from native host while sanitizing ${file.filename}`
        );
      }
      results.push({ filename: file.filename, result: resp.data.value });
    }

    activeBatchContext = null;
    if (results.length === 0) {
      throw new Error("No files produced sanitized output.");
    }
    const combined = combineFileAnonymizeResults(results);
    if (combined.masked_text.trim().length === 0) {
      throw new Error(
        "No extractable text was found in the selected file(s). For scanned PDFs, ensure local OCR models are provisioned."
      );
    }
    applyAnonymizeResult(combined, targetTabId);
    await refreshVault();

    const summary =
      files.length > 1
        ? `Sanitized ${files.length} files`
        : `Sanitized ${files[0]!.filename}`;
    logEvent("INFO", "file_batch_complete", summary, { fileCount: files.length }, targetTabId);
    showProgress(summary, 100, true);
    showToast(summary);
  } catch (err) {
    activeBatchContext = null;
    if (results.length > 0) {
      applyAnonymizeResult(combineFileAnonymizeResults(results), targetTabId);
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
  const ctx = getCurrentContext();
  ctx.mirror.render(container, {
    onSafeCopyDeanonymized: (msg) => {
      void sendNative({
        action: "safe_copy",
        params: { text: msg.maskedText, deanonymize: true },
      })
        .then(() => showToast("Cloud-Safe Copied de-anonymized reply (History excluded)"))
        .catch((err) => {
          const m = err instanceof Error ? err.message : String(err);
          logEvent("ERROR", "mirror_safe_copy_failed", m);
          showToast(m, true);
        });
    },
    onCopyMasked: (msg) => {
      void navigator.clipboard
        ?.writeText(msg.maskedText)
        .then(() => showToast("Copied masked reply"))
        .catch((err) => showToast(err instanceof Error ? err.message : "Clipboard copy failed", true));
    },
  });
}

function renderSessionSelector(): void {
  const sel = document.getElementById("session-select") as HTMLSelectElement | null;
  if (!sel) return;
  const ids = new Set<string>([DEFAULT_SESSION_ID, activeSessionId]);
  for (const s of knownSessions) {
    ids.add(s.session_id);
  }
  sel.innerHTML = "";
  for (const id of ids) {
    const opt = document.createElement("option");
    opt.value = id;
    const summary = knownSessions.find((s) => s.session_id === id);
    opt.textContent = summary
      ? `${id} (${summary.mapping_count} tokens)`
      : id;
    opt.selected = id === activeSessionId;
    sel.appendChild(opt);
  }
}

async function refreshSessions(): Promise<void> {
  try {
    const resp = await sendNative({ action: "session_list" });
    if (resp.data?.type === "sessions") {
      knownSessions = resp.data.value.sessions;
      renderSessionSelector();
    }
  } catch {
    renderSessionSelector();
  }
}

function renderCheckpointSelector(): void {
  const sel = document.getElementById("checkpoint-select") as HTMLSelectElement | null;
  if (!sel) return;
  sel.innerHTML = "";
  if (sharedCheckpoints.length === 0) {
    const empty = document.createElement("option");
    empty.value = "";
    empty.textContent = "No checkpoints saved yet";
    sel.appendChild(empty);
    return;
  }
  for (const cp of sharedCheckpoints) {
    const opt = document.createElement("option");
    opt.value = cp.checkpoint_id;
    const shortTitle = cp.title.length > 42 ? `${cp.title.slice(0, 42)}…` : cp.title;
    opt.textContent = `[${cp.provider.toUpperCase()}] ${shortTitle} (${cp.turn_count} turns)`;
    opt.selected = cp.checkpoint_id === sharedCheckpointId;
    sel.appendChild(opt);
  }
}

async function refreshCheckpoints(): Promise<void> {
  try {
    const resp = await sendNative({ action: "thread_list" });
    if (resp.data?.type === "thread_checkpoints") {
      sharedCheckpoints = resp.data.value.checkpoints;
      if (!sharedCheckpointId && sharedCheckpoints.length > 0) {
        const latest = sharedCheckpoints[0]!;
        sharedCheckpointId = latest.checkpoint_id;
        sharedCheckpointMeta = `Latest checkpoint from ${latest.provider.toUpperCase()} (${latest.turn_count} turns, ${latest.rescan_redactions} redactions)`;
      }
      renderCheckpointSelector();
      const metaEl = document.getElementById("checkpoint-meta");
      if (metaEl) metaEl.textContent = sharedCheckpointMeta;
    }
  } catch {
    // Non-fatal if host is offline or older binary lacks thread_list.
  }
}

function renderChipList(
  containerId: string,
  items: string[],
  emptyLabel: string,
  onRemove: (value: string) => void
): void {
  const el = document.getElementById(containerId);
  if (!el) return;
  el.innerHTML = "";
  if (items.length === 0) {
    const note = document.createElement("span");
    note.className = "muted-note";
    note.textContent = emptyLabel;
    el.appendChild(note);
    return;
  }
  for (const value of items) {
    const chip = document.createElement("span");
    chip.className = "term-chip";
    const label = document.createElement("span");
    label.textContent = value;
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "term-chip-remove";
    btn.textContent = "×";
    btn.title = `Remove ${value}`;
    btn.addEventListener("click", () => onRemove(value));
    chip.append(label, btn);
    el.appendChild(chip);
  }
}

async function refreshVault(query?: string): Promise<void> {
  try {
    const resp = await sendNative({
      action: "vault_list",
      params: { query: query ?? null },
    });
    if (resp.data?.type !== "vault_entries") return;

    const entries: VaultEntryDto[] = resp.data.value.entries;
    const customTerms: string[] = resp.data.value.custom_terms ?? [];
    const allowlisted: string[] = resp.data.value.allowlisted ?? [];
    tabStore.setVaultEntries(entries);
    renderMirrorList();

    renderChipList("custom-terms-list", customTerms, "None yet.", (term) => {
      void sendNative({ action: "custom_term_delete", params: { term } })
        .then(() => {
          showToast(`Removed custom term "${term}"`);
          return refreshVault(query);
        })
        .catch((err) => showToast(err instanceof Error ? err.message : String(err), true));
    });
    renderChipList("allowlist-list", allowlisted, "None yet.", (value) => {
      void sendNative({ action: "allowlist_remove", params: { value } })
        .then(() => {
          showToast(`Removed "${value}" from allowlist`);
          return refreshVault(query);
        })
        .catch((err) => showToast(err instanceof Error ? err.message : String(err), true));
    });

    const listEl = byId<HTMLDivElement>("vault-list");
    listEl.innerHTML = "";

    if (entries.length === 0) {
      const empty = document.createElement("p");
      empty.className = "muted-note";
      empty.textContent = "No mappings stored in this case session.";
      listEl.appendChild(empty);
      return;
    }

    for (const entry of entries) {
      const item = document.createElement("div");
      item.className = "vault-item";

      const row = document.createElement("div");
      row.className = "vault-item-row";

      const meta = document.createElement("div");
      const tokStrong = document.createElement("strong");
      tokStrong.textContent = entry.token;
      const typeSpan = document.createElement("span");
      typeSpan.className = "muted-note";
      typeSpan.textContent = ` (${entry.entity_type} • ${entry.usage_count}x)`;
      const plainDiv = document.createElement("div");
      plainDiv.textContent = entry.plaintext;
      meta.append(tokStrong, typeSpan, plainDiv);

      const unmaskBtn = document.createElement("button");
      unmaskBtn.type = "button";
      unmaskBtn.className = "btn btn-secondary";
      unmaskBtn.textContent = "Unmask";
      unmaskBtn.addEventListener("click", () => {
        void sendNative({
          action: "vault_unmask",
          params: { token: entry.token, allowlist: true },
        })
          .then((res) => {
            if (res.data?.type === "vault_unmasked") {
              restoreTokenInPreview(getCurrentContext(), entry.token, res.data.value.plaintext);
            }
            return refreshVault(query);
          })
          .catch((err) => showToast(err instanceof Error ? err.message : String(err), true));
      });

      row.append(meta, unmaskBtn);
      item.appendChild(row);
      listEl.appendChild(item);
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    logEvent("ERROR", "vault_refresh_failed", msg);
    showToast(msg, true);
  }
}

async function refreshHealth(): Promise<boolean> {
  const out = byId<HTMLPreElement>("diagnostics-output");
  try {
    const resp = await sendNative({ action: "health" });
    if (resp.data?.type === "health") {
      const h = resp.data.value;
      lastHealthReport = h as unknown as Record<string, unknown>;
      applyEngineStateUi({
        ...engineState,
        status: "running",
        connected: true,
        manuallyStopped: false,
        lastError: null,
      });
      updateBuildInfoUi(h);
      out.textContent = JSON.stringify(
        {
          extension_version: getExtensionVersion(),
          extension_build_commit: getBuildCommit(),
          extension_build_time: getBuildTime(),
          host: h,
        },
        null,
        2
      );
      logEvent(
        "INFO",
        "host_health_ok",
        `Host ready v${h.version}${h.build_commit ? ` (${h.build_commit})` : ""}`,
        {
          ner: h.ner_backend,
          ocr: h.ocr_backend,
          host_commit: h.build_commit || undefined,
          ext_commit: getBuildCommit(),
        }
      );

      const nerBadge = document.getElementById("ner-status-badge");
      if (nerBadge) {
        const isFallback =
          h.ner_is_fallback === true || h.ner_backend === "gliner_heuristic_fallback";
        if (isFallback) {
          nerBadge.textContent = "NER: Regex Fallback (Run download_models.ps1)";
          nerBadge.className = "context-pill context-warn";
          nerBadge.title =
            "GLiNER ONNX model is not installed in models/. Plain names/orgs without honorifics or suffixes may be missed until gliner_multi_pii_int8.onnx and tokenizer.json are provisioned.";
        } else {
          nerBadge.textContent = `NER: ${h.ner_backend}`;
          nerBadge.className = "context-pill context-ok";
          nerBadge.title = "Local GLiNER INT8 ONNX model is loaded and active.";
        }
      }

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
      return true;
    }
    return false;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    applyEngineStateUi({
      ...engineState,
      status: engineState.manuallyStopped ? "stopped" : "error",
      connected: false,
      lastError: msg,
    });
    out.textContent = msg;
    logEvent("ERROR", "host_health_failed", msg);
    return false;
  }
}

async function syncBackgroundLogs(): Promise<void> {
  if (typeof chrome === "undefined" || !chrome.runtime?.sendMessage) return;
  try {
    const resp = (await chrome.runtime.sendMessage({
      type: "lps:get_logs",
    })) as { ok?: boolean; entries?: StructuredLogEntry[] } | undefined;
    if (resp?.ok && Array.isArray(resp.entries)) {
      for (const entry of resp.entries) {
        structuredLogger.ingest(entry);
      }
      renderStructuredLogs();
    }
  } catch {
    // Service worker may not expose lps:get_logs in mocked unit tests.
  }
}

export function wireUi(): void {
  const root = document.getElementById("host-status-pill");
  if (root && wiredRoot === root) {
    return;
  }
  wiredRoot = root;
  activeSessionId = DEFAULT_SESSION_ID;
  knownSessions = [];
  sharedCheckpoints = [];
  sharedCheckpointId = null;
  sharedCheckpointMeta = "No checkpoint captured in this matter yet.";
  sharedHandoffOutput = "";
  tabStore = new TabContextStore();
  structuredLogger = new StructuredLogger(200);
  logScopeFilter = "tab";
  activeBatchContext = null;
  if (progressHideTimer !== null) {
    window.clearTimeout(progressHideTimer);
    progressHideTimer = null;
  }
  if (toastHideTimer !== null) {
    window.clearTimeout(toastHideTimer);
    toastHideTimer = null;
  }

  // Stamp live manifest version and build commit into header badge & build bar.
  updateBuildInfoUi();

  // Matter / Session switcher (isolates Vault namespaces across different clients/cases)
  const switchSession = async (nextSessionId: string): Promise<void> => {
    const clean = nextSessionId.trim();
    if (!clean) return;
    activeSessionId = clean;
    sharedCheckpointId = null;
    sharedCheckpoints = [];
    sharedHandoffOutput = "";
    sharedCheckpointMeta = "No checkpoint captured in this matter yet.";
    tabStore.clearAll();
    renderSessionSelector();
    syncDomFromContext(getCurrentContext());
    await refreshVault();
    await refreshCheckpoints();
    logEvent("INFO", "session_switched", `Switched active matter to ${activeSessionId}`);
    showToast(`Active matter: ${activeSessionId}`);
  };

  document.getElementById("session-select")?.addEventListener("change", (e) => {
    const selected = (e.target as HTMLSelectElement).value;
    void switchSession(selected);
  });

  document.getElementById("new-session-btn")?.addEventListener("click", () => {
    const name = window.prompt(
      "Create a new isolated matter/case session (e.g. acme-merger-2026):"
    );
    if (!name) return;
    const slug = name
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9_-]+/g, "-")
      .replace(/^-+|-+$/g, "");
    if (!slug) {
      showToast("Matter name must contain letters or numbers", true);
      return;
    }
    void switchSession(slug);
  });

  // Manual Paste-to-Restore (uses Rust deanonymize_text directly)
  let lastPasteMasked = "";
  const pasteRestoreBtn = document.getElementById("paste-restore-btn");
  const pasteRestoreCopyBtn = document.getElementById(
    "paste-restore-safe-copy-btn"
  ) as HTMLButtonElement | null;
  pasteRestoreBtn?.addEventListener("click", () => {
    const inputEl = document.getElementById("paste-restore-input") as HTMLTextAreaElement | null;
    const outputEl = document.getElementById("paste-restore-output");
    const statusEl = document.getElementById("paste-restore-status");
    const text = inputEl?.value ?? "";
    if (!text.trim()) {
      showToast("Paste masked AI output first");
      return;
    }
    void sendNative({ action: "deanonymize_text", params: { text } })
      .then((resp) => {
        if (resp.data?.type !== "deanonymized") return;
        lastPasteMasked = text;
        const res = resp.data.value;
        if (outputEl) {
          outputEl.textContent = res.restored_text;
          outputEl.classList.remove("hidden");
        }
        if (pasteRestoreCopyBtn) {
          pasteRestoreCopyBtn.disabled = false;
        }
        const unresolved = res.unresolved_tokens ?? [];
        if (statusEl) {
          statusEl.textContent = `${res.replacements_made} restored${
            res.fuzzy_matches > 0 ? ` (${res.fuzzy_matches} fuzzy)` : ""
          }${unresolved.length > 0 ? ` • Unmapped: ${unresolved.join(", ")}` : ""}`;
        }
        showToast(
          unresolved.length > 0
            ? `Restored ${res.replacements_made}; ${unresolved.length} unmapped token(s)`
            : `Restored ${res.replacements_made} placeholder(s) locally`,
          unresolved.length > 0
        );
      })
      .catch((err) => showToast(err instanceof Error ? err.message : String(err), true));
  });
  pasteRestoreCopyBtn?.addEventListener("click", () => {
    if (!lastPasteMasked) return;
    void sendNative({
      action: "safe_copy",
      params: { text: lastPasteMasked, deanonymize: true },
    })
      .then(() => showToast("Cloud-Safe Copied restored text (History excluded)"))
      .catch((err) => showToast(err instanceof Error ? err.message : String(err), true));
  });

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

  // Persist raw input & optional AI instruction per active tab as the user types.
  byId<HTMLTextAreaElement>("raw-input").addEventListener("input", (e) => {
    getCurrentContext().rawInput = (e.target as HTMLTextAreaElement).value;
  });
  document.getElementById("user-prompt-input")?.addEventListener("input", (e) => {
    getCurrentContext().userPrompt = (e.target as HTMLInputElement).value;
  });

  // Review mode toggle (per tab)
  byId<HTMLButtonElement>("mode-pills-btn").addEventListener("click", () => {
    getCurrentContext().reviewMode = "pills";
    byId("mode-pills-btn").classList.add("active");
    byId("mode-text-btn").classList.remove("active");
    renderMaskedReview();
  });
  byId<HTMLButtonElement>("mode-text-btn").addEventListener("click", () => {
    getCurrentContext().reviewMode = "text";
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
    const ctx = getCurrentContext();
    const text = byId<HTMLTextAreaElement>("raw-input").value;
    ctx.rawInput = text;
    if (!text.trim()) return;
    const includeNote = byId<HTMLInputElement>("ai-token-note-toggle").checked;
    showProgress("Scanning text...", 0, false);
    const targetTabId = ctx.tabId;
    void sendNative({
      action: "anonymize_text",
      params: { text, include_ai_token_note: includeNote },
    })
      .then((resp) => {
        if (resp.data?.type === "anonymized") {
          applyAnonymizeResult(resp.data.value, targetTabId);
          logEvent(
            "INFO",
            "mask_text_ok",
            `Masked ${resp.data.value.entities.length} entity(ies)`,
            undefined,
            targetTabId
          );
          return refreshVault();
        }
      })
      .catch((err) => failProgress(err instanceof Error ? err.message : String(err)));
  });

  // Explicit Sanitize Chat Box (pins target tab so switching tabs mid-scan never writes to wrong tab)
  byId<HTMLButtonElement>("sanitize-chatbox-btn").addEventListener("click", () => {
    void (async () => {
      try {
        const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
        const targetTab = tabs[0];
        if (!targetTab || targetTab.id === undefined) {
          throw new Error("No active browser tab found.");
        }
        const pinnedTabId = targetTab.id;
        const pinnedTabUrl = targetTab.url;
        const ctx = tabStore.getOrCreate(pinnedTabId, pinnedTabUrl ?? "");

        const res = await sendToTab<{ ok: boolean; text?: string; provider?: string }>(
          pinnedTabId,
          pinnedTabUrl,
          { type: "lps:read_composer" }
        );
        const composerText = res.text ?? "";
        if (!composerText.trim()) {
          showToast("Chat box is empty");
          return;
        }
        const includeNote = byId<HTMLInputElement>("ai-token-note-toggle").checked;
        showProgress(`Scanning ${ctx.profile.label} chat box...`, 0, false);
        const maskedResp = await sendNative({
          action: "anonymize_text",
          params: { text: composerText, include_ai_token_note: includeNote },
        });
        if (maskedResp.data?.type === "anonymized") {
          applyAnonymizeResult(maskedResp.data.value, pinnedTabId);
          const insertRes = await sendToTab<{ ok?: boolean; error?: string }>(
            pinnedTabId,
            pinnedTabUrl,
            {
              type: "lps:insert_safe_text",
              text: maskedResp.data.value.masked_text,
            }
          );
          if (insertRes && insertRes.ok === false) {
            throw new Error(insertRes.error ?? "Could not write sanitized text back into chat box.");
          }
          await refreshVault();
          logEvent("INFO", "sanitize_chatbox_ok", `Sanitized ${ctx.profile.label} chat box in place`, undefined, pinnedTabId);
          showToast(`Sanitized ${ctx.profile.label} chat box in place (not auto-sent)`);
        }
      } catch (err) {
        failProgress(err instanceof Error ? err.message : String(err));
      }
    })();
  });

  // Explicit Insert Safe Text (combines optional user instruction + masked document)
  byId<HTMLButtonElement>("insert-safe-btn").addEventListener("click", () => {
    const ctx = getCurrentContext();
    if (!ctx.maskedText) return;
    const finalText = composeFinalSendText(ctx.userPrompt, ctx.maskedText);
    void sendToActiveTab<{ ok?: boolean; error?: string }>({
      type: "lps:insert_safe_text",
      text: finalText,
    })
      .then((res) => {
        if (res && res.ok === false) {
          failProgress(
            res.error ??
              `Could not find the ${ctx.profile.label} chat input box on this page. Click inside the chat box or use Safe Copy.`
          );
          return;
        }
        logEvent("INFO", "insert_safe_ok", `Inserted masked text into ${ctx.profile.label}`);
        showToast(`Inserted masked safe text into ${ctx.profile.label} (not auto-sent)`);
      })
      .catch((err) => failProgress(err instanceof Error ? err.message : String(err)));
  });

  // Clear preview (only for current tab)
  const clearBtn = document.getElementById("clear-review-btn");
  clearBtn?.addEventListener("click", () => {
    const ctx = getCurrentContext();
    ctx.rawInput = "";
    ctx.userPrompt = "";
    ctx.maskedText = "";
    ctx.entities = [];
    ctx.preservedDatesCount = 0;
    byId<HTMLTextAreaElement>("raw-input").value = "";
    const promptEl = document.getElementById("user-prompt-input") as HTMLInputElement | null;
    if (promptEl) promptEl.value = "";
    byId<HTMLSpanElement>("preserved-dates-badge").textContent = "0 dates preserved";
    byId<HTMLDivElement>("progress-box").classList.add("hidden");
    renderMaskedReview();
  });

  // Explicit Safe Copy
  byId<HTMLButtonElement>("safe-copy-masked-btn").addEventListener("click", () => {
    const ctx = getCurrentContext();
    if (!ctx.maskedText) return;
    const finalText = composeFinalSendText(ctx.userPrompt, ctx.maskedText);
    void sendNative({
      action: "safe_copy",
      params: { text: finalText, deanonymize: false },
    })
      .then(() => showToast("Copied via cloud-safe clipboard"))
      .catch((err) => showToast(err instanceof Error ? err.message : String(err), true));
  });

  // Port & Restore: Capture Thread (stored at active matter/session level for cross-LLM handoff)
  document.getElementById("checkpoint-select")?.addEventListener("change", (e) => {
    const selectedId = (e.target as HTMLSelectElement).value;
    sharedCheckpointId = selectedId || null;
    const found = sharedCheckpoints.find((c) => c.checkpoint_id === sharedCheckpointId);
    if (found) {
      sharedCheckpointMeta = `Selected ${found.provider.toUpperCase()} checkpoint (${found.turn_count} turns, ${found.rescan_redactions} redactions)`;
      byId<HTMLParagraphElement>("checkpoint-meta").textContent = sharedCheckpointMeta;
    }
  });

  byId<HTMLButtonElement>("capture-thread-btn").addEventListener("click", () => {
    const ctx = getCurrentContext();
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
          sharedCheckpointId = dto.checkpoint_id;
          ctx.latestCheckpointId = dto.checkpoint_id;
          sharedCheckpointMeta = `Checkpoint saved from ${dto.provider.toUpperCase()} (${dto.turn_count} turns, ${dto.rescan_redactions} firewall redactions)`;
          byId<HTMLParagraphElement>("checkpoint-meta").textContent = sharedCheckpointMeta;
          await refreshCheckpoints();
          logEvent("INFO", "thread_captured", sharedCheckpointMeta);
          showToast("Encrypted thread checkpoint saved — switch to any AI tab to insert brief");
        }
      })
      .catch((err) => {
        const m = err instanceof Error ? err.message : String(err);
        logEvent("ERROR", "thread_capture_failed", m);
        showToast(m, true);
      });
  });

  byId<HTMLButtonElement>("generate-handoff-btn").addEventListener("click", () => {
    const selectedId =
      sharedCheckpointId ??
      (document.getElementById("checkpoint-select") as HTMLSelectElement | null)?.value ??
      "";
    if (!selectedId) {
      showToast("Capture a thread first");
      return;
    }
    const mode = byId<HTMLSelectElement>("handoff-mode-select").value as HandoffMode;
    const templateEl = document.getElementById(
      "handoff-template-select"
    ) as HTMLSelectElement | null;
    const taskTemplate = (templateEl?.value ?? "continue") as
      | "continue"
      | "critique"
      | "verify"
      | "synthesize";
    void sendNative({
      action: "thread_handoff",
      params: {
        checkpoint_id: selectedId,
        mode,
        task_template: taskTemplate,
      },
    })
      .then((resp) => {
        if (resp.data?.type === "thread_handoff_brief") {
          sharedHandoffOutput = resp.data.value.brief;
          getCurrentContext().handoffOutput = sharedHandoffOutput;
          byId<HTMLTextAreaElement>("handoff-output").value = sharedHandoffOutput;
          logEvent(
            "INFO",
            "handoff_generated",
            `Generated ${mode} (${taskTemplate}) brief (${resp.data.value.turn_count} turns)`
          );
          showToast(`Generated ${mode} handoff brief (${resp.data.value.turn_count} turns)`);
        }
      })
      .catch((err) => showToast(err instanceof Error ? err.message : String(err), true));
  });

  byId<HTMLButtonElement>("insert-handoff-btn").addEventListener("click", () => {
    const ctx = getCurrentContext();
    const brief = byId<HTMLTextAreaElement>("handoff-output").value;
    if (!brief) return;
    void sendToActiveTab<{ ok?: boolean; error?: string }>({
      type: "lps:insert_safe_text",
      text: brief,
    })
      .then((res) => {
        if (res && res.ok === false) {
          throw new Error(
            res.error ?? `Could not find ${ctx.profile.label} chat composer.`
          );
        }
        showToast(`Inserted masked handoff brief into ${ctx.profile.label} (not auto-sent)`);
      })
      .catch((err) => showToast(err instanceof Error ? err.message : String(err), true));
  });

  byId<HTMLButtonElement>("copy-handoff-btn").addEventListener("click", () => {
    const brief = byId<HTMLTextAreaElement>("handoff-output").value;
    if (!brief) return;
    void navigator.clipboard
      ?.writeText(brief)
      .then(() => showToast("Copied masked handoff brief"))
      .catch((err) =>
        showToast(err instanceof Error ? err.message : "Clipboard copy failed", true)
      );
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
      action: "custom_term_add",
      params: { term, entity_type: entityType },
    })
      .then(() => {
        byId<HTMLInputElement>("custom-term-input").value = "";
        showToast(`Added "${term}" (${entityType}) to protected terms`);
        return refreshVault();
      })
      .catch((err) => showToast(err instanceof Error ? err.message : String(err), true));
  });

  // Structured log controls
  document.getElementById("log-scope-filter")?.addEventListener("change", (e) => {
    logScopeFilter = (e.target as HTMLSelectElement).value === "all" ? "all" : "tab";
    renderStructuredLogs();
  });

  document.getElementById("clear-logs-btn")?.addEventListener("click", () => {
    structuredLogger.clear();
    renderStructuredLogs();
    if (typeof chrome !== "undefined" && chrome.runtime?.sendMessage) {
      void chrome.runtime.sendMessage({ type: "lps:clear_logs" }).catch(() => {});
    }
    showToast("Cleared structured logs");
  });

  const runDiagnosticsSelfTest = async (): Promise<void> => {
    const out = byId<HTMLPreElement>("diagnostics-output");
    logEvent("INFO", "self_test_start", "Running end-to-end diagnostics self-test");
    await refreshHealth();
    await syncBackgroundLogs();

    let activeTabId: number | null = null;
    let activeTabUrl = "unknown";
    let detectedProvider: string | null = null;
    try {
      const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
      activeTabId = tabs[0]?.id ?? null;
      activeTabUrl = tabs[0]?.url ?? "unavailable";
      detectedProvider = detectSupportedProvider(tabs[0]?.url);
    } catch (err) {
      logEvent(
        "ERROR",
        "self_test_tabs_failed",
        err instanceof Error ? err.message : String(err)
      );
    }

    let contentPing: Record<string, unknown>;
    if (!detectedProvider || activeTabId === null) {
      contentPing = {
        ok: false,
        reason: "Active tab is not Claude, Gemini, or ChatGPT",
      };
    } else {
      try {
        contentPing = await sendToTab<Record<string, unknown>>(activeTabId, activeTabUrl, {
          type: "lps:ping",
        });
        logEvent("INFO", "self_test_ping_ok", `Content script ping OK on ${detectedProvider}`, {
          composerFound: contentPing.composerFound,
          assistantMessageCount: contentPing.assistantMessageCount,
        });
      } catch (err) {
        const reason = err instanceof Error ? err.message : String(err);
        contentPing = { ok: false, error: reason };
        logEvent("ERROR", "self_test_ping_failed", reason);
      }
    }

    const report = {
      timestamp: new Date().toISOString(),
      extension_version: getExtensionVersion(),
      active_session: activeSessionId,
      tracked_tabs: tabStore.listTabIds(),
      host: lastHealthReport ?? { status: "offline" },
      active_tab: {
        id: activeTabId,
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
    const logJson = JSON.stringify(structuredLogger.getEntries(), null, 2);
    const fullReport = `${diagText}\n\n--- Structured Logs ---\n${logJson}`;
    void navigator.clipboard
      ?.writeText(fullReport)
      .then(() => showToast("Copied diagnostics + structured logs to clipboard"))
      .catch((err) =>
        showToast(err instanceof Error ? err.message : "Clipboard copy failed", true)
      );
  });

  document.getElementById("engine-toggle-btn")?.addEventListener("click", () => {
    const isStoppedOrErr = engineState.status === "stopped" || engineState.status === "error";
    if (isStoppedOrErr) {
      logEvent("INFO", "engine_start_click", "User clicked Start Engine");
      void sendEngineControl("lps:engine_start").then(async () => {
        const ok = await refreshHealth();
        if (ok) {
          await refreshSessions();
          await refreshVault();
          await refreshCheckpoints();
          showToast("Local privacy engine started");
        } else {
          showToast("Engine failed to start — check Diagnostics", true);
        }
      });
    } else {
      logEvent("INFO", "engine_stop_click", "User clicked Stop Engine");
      void sendEngineControl("lps:engine_stop").then(() => {
        showToast("Local privacy engine stopped");
      });
    }
  });

  document.getElementById("restart-engine-btn")?.addEventListener("click", () => {
    logEvent("INFO", "engine_restart_click", "User clicked Restart Engine");
    void sendEngineControl("lps:engine_restart").then(async () => {
      const ok = await refreshHealth();
      if (ok) {
        await refreshSessions();
        await refreshVault();
        await refreshCheckpoints();
        showToast("Local privacy engine restarted");
      } else {
        showToast("Engine failed to restart — check Diagnostics", true);
      }
    });
  });

  byId<HTMLButtonElement>("check-health-btn").addEventListener("click", () => {
    void refreshHealth();
  });

  byId<HTMLButtonElement>("reset-case-btn").addEventListener("click", () => {
    if (
      !window.confirm(
        `Delete all Vault mappings, custom terms, allowlist entries, and checkpoints for "${activeSessionId}"?`
      )
    ) {
      return;
    }
    void sendNative({
      action: "session_delete",
      params: { target_session_id: activeSessionId },
    })
      .then(() => {
        sharedCheckpointId = null;
        sharedCheckpoints = [];
        sharedHandoffOutput = "";
        sharedCheckpointMeta = "No checkpoint captured in this matter yet.";
        tabStore.clearAll();
        syncDomFromContext(getCurrentContext());
        renderCheckpointSelector();
        void refreshSessions();
        void refreshVault();
        logEvent("INFO", "session_reset", `Case session "${activeSessionId}" wiped from SQLCipher vault`);
        showToast(`Case session "${activeSessionId}" wiped from SQLCipher vault`);
      })
      .catch((err) => showToast(err instanceof Error ? err.message : String(err), true));
  });

  // Listen to background & content script push events with strict per-tab isolation
  if (typeof chrome !== "undefined" && chrome.runtime?.onMessage) {
    if (runtimeMessageListener && chrome.runtime.onMessage.removeListener) {
      chrome.runtime.onMessage.removeListener(runtimeMessageListener);
    }
    runtimeMessageListener = (
      message: unknown,
      sender?: chrome.runtime.MessageSender
    ) => {
      if (!message || typeof message !== "object" || !("type" in message)) return;
      const msg = message as Record<string, unknown>;
      const senderTabId = sender?.tab?.id;

      if (msg.type === "lps:stream" && msg.event) {
        updateProgress(msg.event as StreamEvent);
      } else if (msg.type === "lps:engine_state" && msg.state && typeof msg.state === "object") {
        applyEngineStateUi(msg.state as EngineLifecycleState);
      } else if (msg.type === "lps:log_entry" && msg.entry && typeof msg.entry === "object") {
        structuredLogger.ingest(msg.entry as StructuredLogEntry);
        renderStructuredLogs();
      } else if (msg.type === "lps:assistant_delta") {
        const targetTabId =
          senderTabId ?? tabStore.getActiveTabId() ?? FALLBACK_TAB_ID;
        tabStore.applyAssistantDelta(
          targetTabId,
          msg as unknown as AssistantDeltaEvent
        );
        if (tabStore.getActiveTabId() === targetTabId) {
          renderMirrorList();
        }
      } else if (msg.type === "lps:dropped_file") {
        const dropped = msg as unknown as DroppedFileEvent;
        void processFileBatch(
          [
            {
              filename: dropped.filename,
              mimeType: dropped.mimeType,
              bytes: base64ToBytes(dropped.base64),
            },
          ],
          senderTabId
        );
      } else if (msg.type === "lps:dropped_files") {
        const dropped = msg as unknown as DroppedFilesEvent;
        void processFileBatch(
          dropped.files.map((f) => ({
            filename: f.filename,
            mimeType: f.mimeType,
            bytes: base64ToBytes(f.base64),
          })),
          senderTabId
        );
      }
    };
    chrome.runtime.onMessage.addListener(runtimeMessageListener);
  }

  // Tab lifecycle listeners for contextual adaptation and per-tab isolation
  if (typeof chrome !== "undefined" && chrome.tabs) {
    if (tabActivatedListener && chrome.tabs.onActivated?.removeListener) {
      chrome.tabs.onActivated.removeListener(tabActivatedListener);
    }
    if (chrome.tabs.onActivated) {
      tabActivatedListener = () => {
        void refreshActiveTabContext();
      };
      chrome.tabs.onActivated.addListener(tabActivatedListener);
    }

    if (tabUpdatedListener && chrome.tabs.onUpdated?.removeListener) {
      chrome.tabs.onUpdated.removeListener(tabUpdatedListener);
    }
    if (chrome.tabs.onUpdated) {
      tabUpdatedListener = (tabId, changeInfo) => {
        if (changeInfo.url || changeInfo.status === "complete") {
          if (tabId === tabStore.getActiveTabId()) {
            void refreshActiveTabContext();
          } else if (changeInfo.url) {
            tabStore.getOrCreate(tabId, changeInfo.url);
          }
        }
      };
      chrome.tabs.onUpdated.addListener(tabUpdatedListener);
    }

    if (tabRemovedListener && chrome.tabs.onRemoved?.removeListener) {
      chrome.tabs.onRemoved.removeListener(tabRemovedListener);
    }
    if (chrome.tabs.onRemoved) {
      tabRemovedListener = (tabId) => {
        tabStore.removeTab(tabId);
        logEvent("INFO", "tab_closed", `Cleaned up isolated context for closed tab ${tabId}`);
      };
      chrome.tabs.onRemoved.addListener(tabRemovedListener);
    }
  }

  engineState = {
    status: "starting",
    connected: false,
    manuallyStopped: false,
    reconnectAttempts: 0,
    lastError: null,
    startedAt: null,
  };
  applyEngineStateUi(engineState);
  renderMaskedReview();
  renderMirrorList();
  renderStructuredLogs();
  void bootstrapEngineOnOpen();
  void syncBackgroundLogs();
  void refreshActiveTabContext();
}

if (typeof document !== "undefined" && document.getElementById("host-status-pill")) {
  wireUi();
}
