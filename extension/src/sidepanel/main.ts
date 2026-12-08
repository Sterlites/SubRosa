import { bytesToBase64 } from "../shared/chunking.js";
import type {
  AnonymizeResult,
  AssistantDeltaEvent,
  DroppedFileEvent,
  HandoffMode,
  RequestEnvelope,
  RequestPayload,
  ResponseEnvelope,
  StreamEvent,
  ThreadTurn,
  VaultEntryDto,
} from "../shared/types.js";
import { LiveMirrorController } from "./mirror.js";

const SESSION_ID = "default-legal-case";
const mirrorController = new LiveMirrorController();

let currentMaskedText = "";
let currentEntities: AnonymizeResult["entities"] = [];
let latestCheckpointId: string | null = null;
let reviewMode: "pills" | "text" = "pills";

function byId<T extends HTMLElement>(id: string): T {
  const el = document.getElementById(id);
  if (!el) throw new Error(`Missing required element #${id}`);
  return el as T;
}

function showToast(message: string): void {
  const toast = byId<HTMLDivElement>("toast");
  toast.textContent = message;
  toast.classList.remove("hidden");
  window.setTimeout(() => toast.classList.add("hidden"), 2800);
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

async function sendToActiveTab<T = unknown>(message: Record<string, unknown>): Promise<T> {
  const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
  const tabId = tabs[0]?.id;
  if (tabId === undefined) {
    throw new Error("No active browser tab found");
  }
  return (await chrome.tabs.sendMessage(tabId, message)) as T;
}

function updateProgress(event: StreamEvent): void {
  const box = byId<HTMLDivElement>("progress-box");
  const label = byId<HTMLSpanElement>("progress-label");
  const pct = byId<HTMLSpanElement>("progress-percent");
  const fill = byId<HTMLDivElement>("progress-fill");

  box.classList.remove("hidden");
  label.textContent = event.message;
  pct.textContent = `${event.percent}%`;
  fill.style.width = `${event.percent}%`;

  if (event.stage === "complete") {
    window.setTimeout(() => box.classList.add("hidden"), 1500);
  }
}

function renderMaskedReview(): void {
  const pillsEl = byId<HTMLDivElement>("pills-review");
  const textEl = byId<HTMLTextAreaElement>("text-review");

  textEl.value = currentMaskedText;
  pillsEl.innerHTML = "";

  if (!currentMaskedText) {
    pillsEl.textContent = "Masked preview will appear here after scanning.";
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

async function handleFilePayload(filename: string, mimeType: string, base64: string): Promise<void> {
  const includeNote = byId<HTMLInputElement>("ai-token-note-toggle").checked;
  try {
    if (mimeType === "text/plain" || filename.toLowerCase().endsWith(".txt")) {
      const decoded = atob(base64);
      const resp = await sendNative({
        action: "anonymize_text",
        params: { text: decoded, include_ai_token_note: includeNote },
      });
      if (resp.data?.type === "anonymized") {
        applyAnonymizeResult(resp.data.value);
      }
    } else {
      const resp = await sendNative({
        action: "anonymize_pdf",
        params: { filename, pdf_base64: base64, include_ai_token_note: includeNote },
      });
      if (resp.data?.type === "anonymized") {
        applyAnonymizeResult(resp.data.value);
      }
    }
    await refreshVault();
    showToast(`Sanitized ${filename}`);
  } catch (err) {
    showToast(err instanceof Error ? err.message : String(err));
  }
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
      pill.textContent = `Host Ready (${h.version})`;
      pill.className = "status-pill status-ok";
      out.textContent = JSON.stringify(h, null, 2);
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

function wireUi(): void {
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
    const file = fileInput.files?.[0];
    if (!file) return;
    void file.arrayBuffer().then((buf) =>
      handleFilePayload(file.name, file.type, bytesToBase64(new Uint8Array(buf)))
    );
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
    const file = e.dataTransfer?.files?.[0];
    if (!file) return;
    void file.arrayBuffer().then((buf) =>
      handleFilePayload(file.name, file.type, bytesToBase64(new Uint8Array(buf)))
    );
  });

  // Mask text
  byId<HTMLButtonElement>("mask-text-btn").addEventListener("click", () => {
    const text = byId<HTMLTextAreaElement>("raw-input").value;
    if (!text.trim()) return;
    const includeNote = byId<HTMLInputElement>("ai-token-note-toggle").checked;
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
      .catch((err) => showToast(err instanceof Error ? err.message : String(err)));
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
      .catch((err) => showToast(err instanceof Error ? err.message : String(err)));
  });

  // Explicit Insert Safe Text
  byId<HTMLButtonElement>("insert-safe-btn").addEventListener("click", () => {
    if (!currentMaskedText) return;
    void sendToActiveTab({ type: "lps:insert_safe_text", text: currentMaskedText })
      .then(() => showToast("Inserted masked safe text into chat box"))
      .catch((err) => showToast(err instanceof Error ? err.message : String(err)));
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
    chrome.runtime.onMessage.addListener((message: unknown) => {
      if (!message || typeof message !== "object" || !("type" in message)) return;
      const msg = message as Record<string, unknown>;

      if (msg.type === "lps:stream" && msg.event) {
        updateProgress(msg.event as StreamEvent);
      } else if (msg.type === "lps:assistant_delta") {
        mirrorController.applyDelta(msg as unknown as AssistantDeltaEvent);
        renderMirrorList();
      } else if (msg.type === "lps:dropped_file") {
        const dropped = msg as unknown as DroppedFileEvent;
        void handleFilePayload(dropped.filename, dropped.mimeType, dropped.base64);
      }
    });
  }

  renderMaskedReview();
  renderMirrorList();
  void refreshHealth();
  void refreshVault();
}

wireUi();
