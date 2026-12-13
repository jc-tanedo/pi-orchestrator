import test from 'node:test'
import assert from 'node:assert/strict'
import { createSuggestionPillManager, subscribeSuggestionPills } from '../client/suggestion-pill.js'
import { suggestionKeys } from '../shared/suggestions.js'

function setup({ onRefresh = () => {} } = {}) {
  const calls = { added: [], removed: [], updated: [], prompt: [], focus: 0, metadata: [], composers: 0 }
  const agents = new Map()
  const drafts = new Map()
  const client = {
    addComposerPill(options) {
      const registration = {
        options,
        update(patch) { calls.updated.push(patch); Object.assign(this.options.button, patch) },
        remove() { calls.removed.push(options.agentId) },
      }
      calls.added.push(registration)
      return registration
    },
    composers({ agentId }) { calls.composers++; return drafts.has(agentId) ? [drafts.get(agentId)] : [] },
    paseo: { agents: { ref(id) { return { async refresh() { onRefresh(); return { agent: agents.get(id) } } } } } },
  }
  return { client, calls, agents, drafts }
}

const agentFor = (suggestion = 'Run the tests.') => ({
  id: 'agent-1',
  workspaceId: 'workspace-1',
  provider: 'pi',
  model: 'orchestrator/astra-luna',
  background: false,
  metadata: {
    [suggestionKeys.enabled]: true,
    [suggestionKeys.model]: 'pi/openai/gpt-5',
    [suggestionKeys.suggestion]: suggestion,
  },
})

const composerFor = (agent, calls, prompt = '') => ({
  prompt,
  agent: { provider: agent.provider, model: agent.model, metadata: agent.metadata },
  setPrompt(text) { calls.prompt.push(text); this.prompt = text },
  async focus() { calls.focus++ },
  async setMetadata(patch) { calls.metadata.push(patch) },
})

test('registers a visible suggestion pill and updates/removes it with agent metadata', () => {
  const { client, calls } = setup()
  const manager = createSuggestionPillManager(client)
  manager.upsert(agentFor())
  assert.equal(calls.added.length, 1)
  assert.equal(calls.added[0].options.agentId, 'agent-1')
  assert.equal(calls.added[0].options.workspaceId, 'workspace-1')
  assert.equal(calls.added[0].options.button.visible, true)
  assert.equal(calls.added[0].options.button.behavior.kind, 'action')
  assert.match(calls.added[0].options.button.label, /Run the tests/)

  manager.upsert(agentFor('Check edge cases.'))
  assert.equal(calls.updated.length, 1)
  assert.match(calls.updated[0].label, /Check edge cases/)

  manager.upsert(agentFor(''))
  assert.deepEqual(calls.removed, ['agent-1'])
  manager.upsert(agentFor())
  const disabled = agentFor()
  disabled.metadata[suggestionKeys.enabled] = false
  manager.upsert(disabled)
  assert.deepEqual(calls.removed, ['agent-1', 'agent-1'])
  manager.dispose()
})

test('subscribes to agent snapshots/updates and releases the source and pills on cleanup', async () => {
  const { client, calls } = setup()
  let observer
  let unsubscribed = 0
  let released = 0
  client.paseo.agents.list = async options => {
    assert.deepEqual(options, { scope: 'active', includeBackground: false, page: { limit: 100 }, subscribe: {} })
    return { subscription: {
      subscribe(value) { observer = value; value.snapshot({ entries: [{ agent: agentFor() }] }); return () => { unsubscribed++ } },
      async release() { released++ },
    } }
  }
  const stop = subscribeSuggestionPills(client)
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(calls.added.length, 1)
  observer.update({ type: 'agent_update', payload: { kind: 'remove', agentId: 'agent-1' } })
  assert.deepEqual(calls.removed, ['agent-1'])
  stop()
  assert.equal(unsubscribed, 1)
  assert.equal(released, 1)
})

test('clicking inserts into an empty draft only while the suggestion is still current', async () => {
  const { client, calls, agents, drafts } = setup()
  const agent = agentFor()
  agents.set(agent.id, agent)
  const draft = composerFor(agent, calls)
  drafts.set(agent.id, draft)
  const manager = createSuggestionPillManager(client)
  manager.upsert(agent)
  await calls.added[0].options.button.behavior.onPress()
  assert.deepEqual(calls.prompt, ['Run the tests.'])
  assert.equal(calls.focus, 1)
  assert.deepEqual(calls.metadata, [{ [suggestionKeys.suggestion]: null }])
})

test('re-resolves the composer after refresh and preserves text typed while checking the agent', async () => {
  let draft
  const { client, calls, agents, drafts } = setup({ onRefresh: () => { draft.prompt = 'typed while checking' } })
  const agent = agentFor()
  agents.set(agent.id, agent)
  draft = composerFor(agent, calls)
  drafts.set(agent.id, draft)
  const manager = createSuggestionPillManager(client)
  manager.upsert(agent)
  await calls.added[0].options.button.behavior.onPress()
  assert.equal(calls.composers, 2)
  assert.equal(calls.prompt.length, 0)
})

test('clicking never overwrites even whitespace drafts and ignores stale agent metadata', async () => {
  const { client, calls, agents, drafts } = setup()
  const agent = agentFor()
  agents.set(agent.id, agent)
  const draft = composerFor(agent, calls, ' ')
  drafts.set(agent.id, draft)
  const manager = createSuggestionPillManager(client)
  manager.upsert(agent)
  await calls.added[0].options.button.behavior.onPress()
  assert.equal(calls.prompt.length, 0)

  draft.prompt = ''
  agents.set(agent.id, agentFor('A newer suggestion.'))
  await calls.added[0].options.button.behavior.onPress()
  assert.equal(calls.prompt.length, 0)
})
