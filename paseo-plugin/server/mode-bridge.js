import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { executionModes } from '../shared/mode.js'

export function modeFilePath(agentId) {
  const safeId = String(agentId).replace(/[^a-zA-Z0-9_-]/g, '_')
  return join(tmpdir(), 'paseo-pi-orchestrator-mode', safeId + '.json')
}

export function modeFilePayload(metadata) {
  const value = metadata?.['pi-orchestrator.mode']
  return JSON.stringify({ mode: executionModes.includes(value) ? value : 'auto' })
}
