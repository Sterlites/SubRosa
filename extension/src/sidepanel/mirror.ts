import { restoreFuzzyPlaceholders } from "../shared/fuzzy.js";
import type { AssistantDeltaEvent, VaultEntryDto } from "../shared/types.js";

export interface MirroredMessage {
  messageId: string;
  provider: AssistantDeltaEvent["provider"];
  maskedText: string;
  restoredText: string;
  replacementsMade: number;
  fuzzyMatches: number;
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
   * Render all mirrored messages into `container` inside the isolated sidePanel DOM.
   */
  render(
    container: HTMLElement,
    handlers: {
      onSafeCopyDeanonymized: (msg: MirroredMessage) => void;
      onCopyMasked: (msg: MirroredMessage) => void;
    }
  ): void {
    container.innerHTML = "";
    const items = this.listMessages();
    if (items.length === 0) {
      const empty = container.ownerDocument.createElement("p");
      empty.className = "muted-note";
      empty.textContent =
        "Waiting for masked assistant replies from Gemini, Claude, or ChatGPT...";
      container.appendChild(empty);
      return;
    }

    for (const msg of items) {
      const card = container.ownerDocument.createElement("article");
      card.className = "mirror-card";
      card.dataset.messageId = msg.messageId;

      const header = container.ownerDocument.createElement("div");
      header.className = "mirror-card-header";
      header.textContent = `${msg.provider.toUpperCase()} • ${msg.replacementsMade} restored${
        msg.fuzzyMatches > 0 ? ` (${msg.fuzzyMatches} fuzzy)` : ""
      }`;

      const body = container.ownerDocument.createElement("pre");
      body.className = "mirror-card-body";
      body.textContent = msg.restoredText;

      const actions = container.ownerDocument.createElement("div");
      actions.className = "button-row";

      const safeCopyBtn = container.ownerDocument.createElement("button");
      safeCopyBtn.className = "btn btn-primary";
      safeCopyBtn.type = "button";
      safeCopyBtn.textContent = "Cloud-Safe Copy (De-Anonymized)";
      safeCopyBtn.addEventListener("click", () => handlers.onSafeCopyDeanonymized(msg));

      const copyMaskedBtn = container.ownerDocument.createElement("button");
      copyMaskedBtn.className = "btn btn-secondary";
      copyMaskedBtn.type = "button";
      copyMaskedBtn.textContent = "Copy Masked";
      copyMaskedBtn.addEventListener("click", () => handlers.onCopyMasked(msg));

      actions.append(safeCopyBtn, copyMaskedBtn);
      card.append(header, body, actions);
      container.appendChild(card);
    }
  }
}
