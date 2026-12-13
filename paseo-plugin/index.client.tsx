import { useEffect, useState } from "react";
import { useComposer, usePaseo, type PluginClientContext } from "@getpaseo/plugin/client";
import { Select, Toggle } from "@getpaseo/plugin/client/ui";
import { isOrchestratorSelection, metadataPatch, modeFromMetadata } from "./client/mode.js";
import { followupEnabledPatch, followupModelPatch, followupSettings, isDirectPiSuggestionModel, modelOptionsFromSnapshot } from "./client/suggestions.js";
import { subscribeSuggestionPills } from "./client/suggestion-pill.js";

type ProviderSnapshot = Awaited<ReturnType<ReturnType<typeof usePaseo>["providers"]["waitForReady"]>>;

function ExecutionMode() {
  const composer = useComposer();
  const { provider, model, metadata } = composer.agent;
  if (!isOrchestratorSelection(provider, model)) return null;

  return (
    <Select
      title="Execution"
      icon="Workflow"
      value={modeFromMetadata(metadata)}
      options={[
        { value: "auto", label: "Auto", description: "Use workers when tasks are independent" },
        { value: "sequential", label: "Sequential", description: "Use one executor at a time" },
        { value: "parallel", label: "Parallel", description: "Run independent work in parallel (max 5)" },
      ]}
      onValueChange={({ value }) => {
        const patch = metadataPatch(value);
        return patch ? composer.setMetadata(patch) : undefined;
      }}
    />
  );
}

function FollowupModel() {
  const composer = useComposer();
  const paseo = usePaseo();
  const { model, metadata, provider } = composer.agent;
  const [snapshot, setSnapshot] = useState<ProviderSnapshot | null>(null);
  const selected = followupSettings(metadata).model;
  useEffect(() => {
    let mounted = true;
    paseo.providers.waitForReady({ timeoutMs: 10000 }).then(value => {
      if (mounted) setSnapshot(value);
    }).catch(() => {});
    return () => { mounted = false; };
  }, [paseo]);
  if (!isOrchestratorSelection(provider, model)) return null;

  return (
    <Select
      title="Suggestion model"
      icon="Sparkles"
      value={selected}
      options={modelOptionsFromSnapshot(snapshot, selected)}
      disabled={!snapshot}
      onValueChange={({ value }) => composer.setMetadata(followupModelPatch(value))}
    />
  );
}

function FollowupToggle() {
  const composer = useComposer();
  const { model, metadata, provider } = composer.agent;
  const settings = followupSettings(metadata);
  if (!isOrchestratorSelection(provider, model)) return null;

  return (
    <Toggle
      title="Auto follow-up"
      icon="MessageCircleReply"
      value={settings.enabled}
      disabled={!isDirectPiSuggestionModel(settings.model)}
      onValueChange={({ value }) => composer.setMetadata(followupEnabledPatch(value))}
    />
  );
}

export default function contribute(client: PluginClientContext) {
  client.addComposerItem({ id: "pi-orchestrator-mode", Component: ExecutionMode });
  client.addComposerItem({ id: "pi-orchestrator-followup-model", Component: FollowupModel });
  client.addComposerItem({ id: "pi-orchestrator-followup-toggle", Component: FollowupToggle });
  return subscribeSuggestionPills(client);
}
