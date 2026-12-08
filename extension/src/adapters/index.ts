import type { SiteAdapter } from "./base.js";
import { ChatGptAdapter } from "./chatgpt.js";
import { ClaudeAdapter } from "./claude.js";
import { GeminiAdapter } from "./gemini.js";

export type { ObservedAssistantMessage, ProviderId, SiteAdapter } from "./base.js";
export { ChatGptAdapter, ClaudeAdapter, GeminiAdapter };

const ALL_ADAPTERS: SiteAdapter[] = [
  new GeminiAdapter(),
  new ClaudeAdapter(),
  new ChatGptAdapter(),
];

export function resolveAdapterForHost(hostname: string): SiteAdapter | null {
  return ALL_ADAPTERS.find((adapter) => adapter.matchesHost(hostname)) ?? null;
}
