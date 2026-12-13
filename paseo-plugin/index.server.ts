import { mkdir, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import { modeFilePath, modeFilePayload } from "./server/mode-bridge.js";
import { handleSuggestionTurn, suggestionKeys } from "./server/suggestions.js";

async function syncMode(agentId: string, metadata: Readonly<Record<string, unknown>>) {
  const path = modeFilePath(agentId);
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  await writeFile(path, modeFilePayload(metadata), { encoding: "utf8", mode: 0o600 });
}

export default function contribute(server: PluginServerContext) {
  server.addHook("agent.open.before", async ({ request }) => {
    if (request.provider !== "pi") return;
    await syncMode(request.agentId, request.metadata);
    return {
      ...request,
      env: { ...request.env, PI_ORCHESTRATOR_MODE_FILE: modeFilePath(request.agentId) },
    };
  });

  server.addHook("agent.turn.before", async ({ agent }, { paseo }) => {
    if (agent.provider !== "pi") return;
    await syncMode(agent.id, agent.metadata);
    if (!agent.background && agent.metadata[suggestionKeys.enabled] === true) {
      await paseo.agents.ref(agent.id).setMetadata({ [suggestionKeys.suggestion]: null });
    }
  });

  server.addHook("agent.turn.after", async (event, { paseo, signal }) => {
    try {
      await handleSuggestionTurn(event, paseo, { signal });
    } catch {
      console.error("Follow-up suggestion failed.");
    }
  });

  return () => {};
}
