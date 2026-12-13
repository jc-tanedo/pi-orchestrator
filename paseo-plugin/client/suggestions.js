import { isOrchestratorSelection } from './mode.js'
import { suggestionKeys } from '../shared/suggestions.js'

export function followupSettings(metadata) {
  return {
    enabled: metadata?.[suggestionKeys.enabled] === true,
    model: typeof metadata?.[suggestionKeys.model] === 'string' ? metadata[suggestionKeys.model] : '',
    suggestion: typeof metadata?.[suggestionKeys.suggestion] === 'string' ? metadata[suggestionKeys.suggestion] : '',
  }
}

export function followupEnabledPatch(enabled) {
  return {
    [suggestionKeys.enabled]: enabled ? true : null,
    [suggestionKeys.suggestion]: null,
  }
}

export function isDirectPiSuggestionModel(value) {
  if (typeof value !== 'string' || value.length > 256 || !value.startsWith('pi/')) return false
  const selectedId = value.slice(3)
  const separator = selectedId.indexOf('/')
  if (separator <= 0 || separator === selectedId.length - 1) return false
  const provider = selectedId.slice(0, separator)
  const model = selectedId.slice(separator + 1)
  return provider !== 'orchestrator' && /^[A-Za-z0-9_-]+$/.test(provider) && model.length <= 192 && model.trim() === model && !/[\u0000-\u001f\u007f]/.test(model)
}

export function followupModelPatch(model) {
  return {
    [suggestionKeys.model]: model || null,
    [suggestionKeys.suggestion]: null,
  }
}

export function modelOptionsFromSnapshot(snapshot, selectedModel = '') {
  const models = (snapshot?.entries ?? []).filter(entry => entry.provider === 'pi' && entry.enabled !== false).flatMap(entry => (entry.models ?? [])
    .filter(model => model.isSelectable !== false && !isOrchestratorSelection(entry.provider, model.id))
    .map(model => ({ value: entry.provider + '/' + model.id, label: model.label + ' (' + entry.provider + ')' })))
  const seen = new Set()
  const options = [{ value: '', label: 'Choose model...' }]
  for (const option of models) {
    if (!seen.has(option.value)) {
      seen.add(option.value)
      options.push(option)
    }
  }
  if (selectedModel && !seen.has(selectedModel)) {
    options.push({ value: selectedModel, label: 'Unavailable: ' + selectedModel })
  }
  return options
}
