import type { AnonymizeResult, AssistantDeltaEvent, VaultEntryDto } from "../shared/types.js";
import { LiveMirrorController } from "./mirror.js";

export type ProviderKey = "claude" | "gemini" | "chatgpt" | "unsupported";

export interface AgentProfile {
  key: ProviderKey;
  label: string;
  supported: boolean;
  insertCta: string;
  sanitizeCta: string;
  captureCta: string;
  insertHandoffCta: string;
  composerHint: string;
}

export interface TabContextState {
  tabId: number;
  url: string;
  hostname: string;
  profile: AgentProfile;
  connected: boolean;
  composerFound: boolean;
  assistantMessageCount: number;
  rawInput: string;
  userPrompt: string;
  maskedText: string;
  entities: AnonymizeResult["entities"];
  preservedDatesCount: number;
  reviewMode: "pills" | "text";
  latestCheckpointId: string | null;
  checkpointMeta: string;
  handoffOutput: string;
  mirror: LiveMirrorController;
  lastError: string | null;
  lastSyncedAt: string | null;
}

const HOST_TO_PROVIDER: Record<string, ProviderKey> = {
  "claude.ai": "claude",
  "gemini.google.com": "gemini",
  "chatgpt.com": "chatgpt",
  "chat.openai.com": "chatgpt",
};

export function resolveAgentProfile(url: string | undefined): {
  hostname: string;
  profile: AgentProfile;
} {
  let hostname = "";
  if (url) {
    try {
      hostname = new URL(url).hostname;
    } catch {
      hostname = "";
    }
  }

  const key: ProviderKey = HOST_TO_PROVIDER[hostname] ?? "unsupported";
  switch (key) {
    case "claude":
      return {
        hostname,
        profile: {
          key: "claude",
          label: "Claude",
          supported: true,
          insertCta: "Insert into Claude",
          sanitizeCta: "Sanitize Claude Box",
          captureCta: "Capture Claude Thread",
          insertHandoffCta: "Insert Brief into Claude",
          composerHint: "ProseMirror composer on claude.ai",
        },
      };
    case "gemini":
      return {
        hostname,
        profile: {
          key: "gemini",
          label: "Gemini",
          supported: true,
          insertCta: "Insert into Gemini",
          sanitizeCta: "Sanitize Gemini Box",
          captureCta: "Capture Gemini Thread",
          insertHandoffCta: "Insert Brief into Gemini",
          composerHint: "Rich text composer on gemini.google.com",
        },
      };
    case "chatgpt":
      return {
        hostname,
        profile: {
          key: "chatgpt",
          label: "ChatGPT",
          supported: true,
          insertCta: "Insert into ChatGPT",
          sanitizeCta: "Sanitize ChatGPT Box",
          captureCta: "Capture ChatGPT Thread",
          insertHandoffCta: "Insert Brief into ChatGPT",
          composerHint: "Prompt composer on chatgpt.com",
        },
      };
    default:
      return {
        hostname,
        profile: {
          key: "unsupported",
          label: hostname ? `Unsupported (${hostname})` : "Unsupported Tab",
          supported: false,
          insertCta: "Insert into Chat (Open AI Tab)",
          sanitizeCta: "Sanitize Chat Box",
          captureCta: "Capture Active Thread",
          insertHandoffCta: "Insert Safe Text",
          composerHint: "Open Claude, Gemini, or ChatGPT to interact directly, or use Safe Copy.",
        },
      };
  }
}

/**
 * Maintains strictly isolated per-tab UI & Live Mirror state so switching between
 * Claude, Gemini, ChatGPT, or multiple tabs of the same provider never leaks drafts,
 * masked previews, checkpoints, or live assistant messages across tabs.
 */
export class TabContextStore {
  private readonly tabs = new Map<number, TabContextState>();
  private activeTabId: number | null = null;
  private latestVaultEntries: VaultEntryDto[] = [];

  getActiveTabId(): number | null {
    return this.activeTabId;
  }

  getTab(tabId: number): TabContextState | undefined {
    return this.tabs.get(tabId);
  }

  getOrCreate(tabId: number, url = ""): TabContextState {
    let ctx = this.tabs.get(tabId);
    if (!ctx) {
      const { hostname, profile } = resolveAgentProfile(url);
      const mirror = new LiveMirrorController();
      if (this.latestVaultEntries.length > 0) {
        mirror.setVaultEntries(this.latestVaultEntries);
      }
      ctx = {
        tabId,
        url,
        hostname,
        profile,
        connected: false,
        composerFound: false,
        assistantMessageCount: 0,
        rawInput: "",
        userPrompt: "",
        maskedText: "",
        entities: [],
        preservedDatesCount: 0,
        reviewMode: "pills",
        latestCheckpointId: null,
        checkpointMeta: "No checkpoint captured in this tab yet.",
        handoffOutput: "",
        mirror,
        lastError: null,
        lastSyncedAt: null,
      };
      this.tabs.set(tabId, ctx);
    } else if (url && url !== ctx.url) {
      const prevHost = ctx.hostname;
      const { hostname, profile } = resolveAgentProfile(url);
      ctx.url = url;
      ctx.hostname = hostname;
      ctx.profile = profile;
      // If the tab navigated to a different origin/agent, reset tab-scoped connection & mirror.
      if (prevHost && prevHost !== hostname) {
        ctx.connected = false;
        ctx.composerFound = false;
        ctx.assistantMessageCount = 0;
        ctx.mirror.clear();
        ctx.lastError = null;
      }
    }
    return ctx;
  }

  setActiveTab(tabId: number, url = ""): TabContextState {
    this.activeTabId = tabId;
    return this.getOrCreate(tabId, url);
  }

  getActiveContext(): TabContextState | null {
    if (this.activeTabId === null) return null;
    return this.tabs.get(this.activeTabId) ?? null;
  }

  applyAssistantDelta(tabId: number, event: AssistantDeltaEvent): TabContextState {
    const ctx = this.getOrCreate(tabId);
    ctx.mirror.applyDelta(event);
    ctx.connected = true;
    return ctx;
  }

  setVaultEntries(entries: VaultEntryDto[]): void {
    this.latestVaultEntries = entries;
    for (const ctx of this.tabs.values()) {
      ctx.mirror.setVaultEntries(entries);
    }
  }

  removeTab(tabId: number): void {
    this.tabs.delete(tabId);
    if (this.activeTabId === tabId) {
      this.activeTabId = null;
    }
  }

  clearAll(): void {
    for (const ctx of this.tabs.values()) {
      ctx.rawInput = "";
      ctx.userPrompt = "";
      ctx.maskedText = "";
      ctx.entities = [];
      ctx.preservedDatesCount = 0;
      ctx.latestCheckpointId = null;
      ctx.checkpointMeta = "No checkpoint captured in this tab yet.";
      ctx.handoffOutput = "";
      ctx.mirror.clear();
      ctx.lastError = null;
    }
  }

  listTabIds(): number[] {
    return Array.from(this.tabs.keys());
  }
}
