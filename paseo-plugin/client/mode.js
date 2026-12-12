import { executionModes, orchestratorPairs } from '../shared/mode.js'

export function isOrchestratorSelection(provider, model) {
  if (provider !== 'pi' || typeof model !== 'string') return false
  const id = model.startsWith('orchestrator/') ? model.slice('orchestrator/'.length) : model
  return orchestratorPairs.includes(id)
}

export function modeFromMetadata(metadata) {
  const value = metadata?.['pi-orchestrator.mode']
  return executionModes.includes(value) ? value : 'auto'
}

export function metadataPatch(mode) {
  if (!executionModes.includes(mode)) return null
  return { 'pi-orchestrator.mode': mode === 'auto' ? null : mode }
}
