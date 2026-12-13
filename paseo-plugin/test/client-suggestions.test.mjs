import test from 'node:test'
import assert from 'node:assert/strict'
import {
  followupEnabledPatch,
  followupModelPatch,
  followupSettings,
  isDirectPiSuggestionModel,
  modelOptionsFromSnapshot,
} from '../client/suggestions.js'
import { suggestionKeys } from '../shared/suggestions.js'

test('follow-up suggestions are opt-in and read model/text from per-agent metadata', () => {
  assert.deepEqual(followupSettings({}), { enabled: false, model: '', suggestion: '' })
  assert.deepEqual(followupSettings({
    [suggestionKeys.enabled]: true,
    [suggestionKeys.model]: 'pi/openai/gpt-5',
    [suggestionKeys.suggestion]: 'Run the focused tests.',
  }), { enabled: true, model: 'pi/openai/gpt-5', suggestion: 'Run the focused tests.' })
})

test('only direct Pi models can power a follow-up suggestion', () => {
  assert.equal(isDirectPiSuggestionModel('pi/openai/gpt-5'), true)
  assert.equal(isDirectPiSuggestionModel('pi/orchestrator/astra-luna'), false)
  assert.equal(isDirectPiSuggestionModel('pi//model'), false)
  assert.equal(isDirectPiSuggestionModel('pi/litellm/ model '), false)
  assert.equal(isDirectPiSuggestionModel('pi/litellm/model\n'), false)
  assert.equal(isDirectPiSuggestionModel('litellm/chatgpt/gpt-5'), false)
  assert.equal(isDirectPiSuggestionModel(''), false)
})

test('changing enablement or model clears an old suggestion', () => {
  assert.deepEqual(followupEnabledPatch(true), { [suggestionKeys.enabled]: true, [suggestionKeys.suggestion]: null })
  assert.deepEqual(followupEnabledPatch(false), { [suggestionKeys.enabled]: null, [suggestionKeys.suggestion]: null })
  assert.deepEqual(followupModelPatch('pi/openai/gpt-5'), { [suggestionKeys.model]: 'pi/openai/gpt-5', [suggestionKeys.suggestion]: null })
  assert.deepEqual(followupModelPatch(''), { [suggestionKeys.model]: null, [suggestionKeys.suggestion]: null })
})

test('model choices include direct Pi models only and exclude recursive orchestrators', () => {
  const options = modelOptionsFromSnapshot({ entries: [
    { provider: 'litellm', models: [
      { id: 'chatgpt/gpt-6-luna', label: 'Luna 6', isSelectable: true },
      { id: 'secret-preview', label: 'Preview', isSelectable: false },
    ] },
    { provider: 'pi', models: [
      { id: 'orchestrator/astra-luna', label: 'Orchestrator', isSelectable: true },
      { id: 'litellm/chatgpt/gpt-6-luna', label: 'GPT 6 Luna', isSelectable: true },
      { id: 'openai/gpt-5', label: 'GPT 5', isSelectable: true },
    ] },
    { provider: 'claude', enabled: false, models: [{ id: 'sonnet', label: 'Sonnet', isSelectable: true }] },
  ] })
  assert.deepEqual(options, [
    { value: '', label: 'Choose model...' },
    { value: 'pi/litellm/chatgpt/gpt-6-luna', label: 'GPT 6 Luna (pi)' },
    { value: 'pi/openai/gpt-5', label: 'GPT 5 (pi)' },
  ])
})

test('a previously selected model remains visible when it is absent from discovery', () => {
  assert.deepEqual(modelOptionsFromSnapshot({ entries: [] }, 'pi/openai/gpt-5'), [
    { value: '', label: 'Choose model...' },
    { value: 'pi/openai/gpt-5', label: 'Unavailable: pi/openai/gpt-5' },
  ])
})
