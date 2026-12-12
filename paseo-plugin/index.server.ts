import { mkdir, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import { modeFilePath, modeFilePayload } from "./server/mode-bridge.js";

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

  server.addHook("agent.turn.before", async ({ agent }) => {
    if (agent.provider === "pi") await syncMode(agent.id, agent.metadata);
  });

  return () => {};
}
