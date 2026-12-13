import type { PluginAgentSnapshot } from "@getpaseo/plugin";
import type { PluginClientContext } from "@getpaseo/plugin/client";

export function subscribeSuggestionPills(client: PluginClientContext): () => void;

export function createSuggestionPillManager(client: PluginClientContext): {
  upsert(agent: PluginAgentSnapshot): void;
  remove(agentId: string): void;
  dispose(): void;
};
