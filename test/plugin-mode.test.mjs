import test from 'node:test'
import assert from 'node:assert/strict'
import { isOrchestratorSelection, modeFromMetadata, metadataPatch } from '../paseo-plugin/client/mode.js'
import { modeFilePayload, modeFilePath } from '../paseo-plugin/server/mode-bridge.js'

test('shows mode control only for Pi orchestrator models', () => {
  assert.equal(isOrchestratorSelection('pi', 'orchestrator/astra-luna'), true)
  assert.equal(isOrchestratorSelection('pi', 'orchestrator/astra-astra'), true)
  assert.equal(isOrchestratorSelection('pi', 'orchestrator/sol-luna'), true)
  assert.equal(isOrchestratorSelection('pi', 'litellm/chatgpt/gpt-6-luna'), false)
  assert.equal(isOrchestratorSelection('codex', 'orchestrator/astra-luna'), false)
})

test('persists the selected mode and defaults unknown metadata to Auto', () => {
  const patch = metadataPatch('parallel')
  assert.deepEqual(patch, { 'pi-orchestrator.mode': 'parallel' })
  assert.equal(modeFromMetadata(patch), 'parallel')
  assert.equal(modeFromMetadata({}), 'auto')
  assert.deepEqual(metadataPatch('auto'), { 'pi-orchestrator.mode': null })
})

test('bridges validated per-agent mode through a safe deterministic file path', () => {
  assert.equal(modeFilePayload({ 'pi-orchestrator.mode': 'sequential' }), '{"mode":"sequential"}')
  assert.equal(modeFilePayload({ 'pi-orchestrator.mode': 'invalid' }), '{"mode":"auto"}')
  assert.equal(modeFilePath('agent/../unsafe').includes('..'), false)
  assert.equal(modeFilePath('agent-123'), modeFilePath('agent-123'))
})
