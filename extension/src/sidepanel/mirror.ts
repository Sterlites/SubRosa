import { restoreFuzzyPlaceholders } from "../shared/fuzzy.js";
import type { AssistantDeltaEvent, VaultEntryDto } from "../shared/types.js";

export interface MirroredMessage {
  messageId: string;
  provider: AssistantDeltaEvent["provider"];
  maskedText: string;
  restoredText: string;
  replacementsMade: number;
  fuzzyMatches: number;
  unresolvedTokens: string[];
  updatedAt: number;
}

/**
 * Isolated Live Mirror state & DOM renderer running strictly inside `chrome.sidePanel`
 * (`chrome-extension://` origin).
 */
export class LiveMirrorController {
  private readonly messages = new Map<string, MirroredMessage>();
  private vaultEntries: VaultEntryDto[] = [];

  setVaultEntries(entries: VaultEntryDto[]): void {
    this.vaultEntries = entries;
    // Re-hydrate existing mirrored messages whenever the Vault changes.
    for (const [id, msg] of this.messages.entries()) {
      const restored = restoreFuzzyPlaceholders(msg.maskedText, this.vaultEntries);
      this.messages.set(id, {
        ...msg,
        restoredText: restored.restoredText,
        replacementsMade: restored.replacementsMade,
        fuzzyMatches: restored.fuzzyMatches,
        unresolvedTokens: restored.unresolvedTokens,
      });
    }
  }

  applyDelta(delta: AssistantDeltaEvent): MirroredMessage {
    const restored = restoreFuzzyPlaceholders(delta.maskedText, this.vaultEntries);
    const record: MirroredMessage = {
      messageId: delta.messageId,
      provider: delta.provider,
      maskedText: delta.maskedText,
      restoredText: restored.restoredText,
      replacementsMade: restored.replacementsMade,
      fuzzyMatches: restored.fuzzyMatches,
      unresolvedTokens: restored.unresolvedTokens,
      updatedAt: delta.timestamp,
    };
    this.messages.set(delta.messageId, record);
    return record;
  }

  listMessages(): MirroredMessage[] {
    return Array.from(this.messages.values());
  }

  clear(): void {
    this.messages.clear();
  }

  /**
   * Incrementally render mirrored messages into `container` inside the isolated sidePanel DOM
   * so streaming updates preserve text selection and scroll position.
   */
  render(
    container: HTMLElement,
    handlers: {
      onSafeCopyDeanonymized: (msg: MirroredMessage) => void;
      onCopyMasked: (msg: MirroredMessage) => void;
    }
  ): void {
    const items = this.listMessages();
    if (items.length === 0) {
      container.innerHTML = "";
      const empty = container.ownerDocument.createElement("p");
      empty.className = "muted-note";
      empty.textContent =
        "Waiting for masked assistant replies from Gemini, Claude, or ChatGPT...";
      container.appendChild(empty);
      return;
    }

    // Remove empty-state placeholder if transitioning to populated state.
    const emptyNote = container.querySelector(":scope > p.muted-note");
    if (emptyNote) emptyNote.remove();

    const activeIds = new Set(items.map((m) => m.messageId));
    const existingCards = new Map<string, HTMLElement>();
    container.querySelectorAll<HTMLElement>(":scope > article.mirror-card").forEach((el) => {
      const id = el.dataset.messageId ?? "";
      if (!activeIds.has(id)) {
        el.remove();
      } else {
        existingCards.set(id, el);
      }
    });

    for (const msg of items) {
      const headerText = `${msg.provider.toUpperCase()} • ${msg.replacementsMade} restored${
        msg.fuzzyMatches > 0 ? ` (${msg.fuzzyMatches} fuzzy)` : ""
      }`;
      const existing = existingCards.get(msg.messageId);
      if (existing) {
        const headerEl = existing.querySelector<HTMLElement>(".mirror-card-header");
        if (headerEl && headerEl.textContent !== headerText) {
          headerEl.textContent = headerText;
        }
        const warnEl = existing.querySelector<HTMLElement>(".mirror-warn");
        if (msg.unresolvedTokens.length > 0) {
          const warnText = `Unmapped tokens: ${msg.unresolvedTokens.join(", ")}`;
          if (warnEl) {
            warnEl.textContent = warnText;
          } else {
            const w = container.ownerDocument.createElement("div");
            w.className = "mirror-warn";
            w.textContent = warnText;
            const bodyEl = existing.querySelector(".mirror-card-body");
            existing.insertBefore(w, bodyEl);
          }
        } else if (warnEl) {
          warnEl.remove();
        }
        const bodyEl = existing.querySelector<HTMLElement>(".mirror-card-body");
        if (bodyEl && bodyEl.textContent !== msg.restoredText) {
          bodyEl.textContent = msg.restoredText;
        }
        continue;
      }

      const card = container.ownerDocument.createElement("article");
      card.className = "mirror-card";
      card.dataset.messageId = msg.messageId;

      const header = container.ownerDocument.createElement("div");
      header.className = "mirror-card-header";
      header.textContent = headerText;

      const body = container.ownerDocument.createElement("pre");
      body.className = "mirror-card-body";
      body.textContent = msg.restoredText;

      const actions = container.ownerDocument.createElement("div");
      actions.className = "button-row";

      const safeCopyBtn = container.ownerDocument.createElement("button");
      safeCopyBtn.className = "btn btn-primary";
      safeCopyBtn.type = "button";
      safeCopyBtn.textContent = "Cloud-Safe Copy (De-Anonymized)";
      safeCopyBtn.addEventListener("click", () => {
        const latest = this.messages.get(msg.messageId) ?? msg;
        handlers.onSafeCopyDeanonymized(latest);
      });

      const copyMaskedBtn = container.ownerDocument.createElement("button");
      copyMaskedBtn.className = "btn btn-secondary";
      copyMaskedBtn.type = "button";
      copyMaskedBtn.textContent = "Copy Masked";
      copyMaskedBtn.addEventListener("click", () => {
        const latest = this.messages.get(msg.messageId) ?? msg;
        handlers.onCopyMasked(latest);
      });

      actions.append(safeCopyBtn, copyMaskedBtn);
      card.append(header);
      if (msg.unresolvedTokens.length > 0) {
        const warn = container.ownerDocument.createElement("div");
        warn.className = "mirror-warn";
        warn.textContent = `Unmapped tokens: ${msg.unresolvedTokens.join(", ")}`;
        card.append(warn);
      }
      card.append(body, actions);
      container.appendChild(card);
    }
  }
}
