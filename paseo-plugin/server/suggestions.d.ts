import type { PluginHandlerContext, PluginHookEvents } from "@getpaseo/plugin/server";

export { suggestionKeys } from "../shared/suggestions.js";

export function extractTurnConversation(items: readonly unknown[]): {
  user: string;
  assistant: string;
};
export function buildSuggestionPrompt(conversation: { user: string; assistant: string }): string;
export function normalizeSuggestion(text: unknown): string;
export function parseSuggestionModel(value: unknown): { provider: "pi"; model: string } | null;
export function runPiSuggestion(
  selection: { provider: string; model: string },
  prompt: string,
  options?: { runExec?: Function; signal?: AbortSignal },
): Promise<string>;
export function handleSuggestionTurn(
  event: PluginHookEvents["agent.turn.after"],
  paseo: PluginHandlerContext["paseo"],
  options?: { runModel?: typeof runPiSuggestion; signal?: AbortSignal },
): Promise<void>;
