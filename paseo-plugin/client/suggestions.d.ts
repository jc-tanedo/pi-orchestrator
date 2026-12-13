export function followupSettings(metadata: Readonly<Record<string, unknown>>): {
  enabled: boolean;
  model: string;
  suggestion: string;
};
export function followupEnabledPatch(enabled: boolean): Record<string, boolean | null>;
export function isDirectPiSuggestionModel(model: unknown): boolean;
export function followupModelPatch(model: string): Record<string, string | null>;
export function modelOptionsFromSnapshot(
  snapshot: {
    entries: readonly {
      provider: string;
      enabled?: boolean;
      models?: readonly { id: string; label: string; isSelectable?: boolean }[];
    }[];
  } | null,
  selectedModel?: string,
): { value: string; label: string }[];
