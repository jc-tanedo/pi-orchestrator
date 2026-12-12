import { useComposer, type PluginClientContext } from "@getpaseo/plugin/client";
import { Select } from "@getpaseo/plugin/client/ui";
import { isOrchestratorSelection, metadataPatch, modeFromMetadata } from "./client/mode.js";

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

export default function contribute(client: PluginClientContext) {
  client.addComposerItem({ id: "pi-orchestrator-mode", Component: ExecutionMode });
  return () => {};
}
