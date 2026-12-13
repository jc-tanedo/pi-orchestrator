import test from 'node:test'
import assert from 'node:assert/strict'
import {
  buildSuggestionPrompt,
  extractTurnConversation,
  handleSuggestionTurn,
  normalizeSuggestion,
  parseSuggestionModel,
  runPiSuggestion,
  suggestionKeys,
} from '../server/suggestions.js'

const eventFor = (overrides = {}) => ({
  agent: {
    id: 'parent-agent',
    workspaceId: 'workspace-1',
    provider: 'pi',
    background: false,
    metadata: {
      [suggestionKeys.enabled]: true,
      [suggestionKeys.model]: 'pi/litellm/chatgpt/gpt-6-luna',
    },
  },
  turnId: 'turn-1',
  outcome: { kind: 'completed' },
  ...overrides,
})

function mockPaseo({ staleAfter = false, metadataAfterInitial, model = 'orchestrator/astra-luna' } = {}) {
  const calls = { updates: [] }
  let timelineReads = 0
  let refreshes = 0
  const parent = {
    async refresh() {
      refreshes++
      const metadata = refreshes > 1 && metadataAfterInitial ? metadataAfterInitial : eventFor().agent.metadata
      return { agent: { provider: 'pi', model, metadata } }
    },
    timeline: {
      async refetch() {
        timelineReads++
        const turnId = staleAfter && timelineReads > 1 ? 'newer-turn' : 'turn-1'
        return { entries: [
          { turnId, item: { type: 'user_message', text: 'Fix the parser.' } },
          { turnId, item: { type: 'tool_call', name: 'write', text: 'SECRET TOOL DATA' } },
          { turnId, item: { type: 'assistant_message', text: 'The parser fix is ready.' } },
        ] }
      },
    },
    async setMetadata(patch) { calls.updates.push(patch) },
  }
  const paseo = { agents: { ref(id) { assert.equal(id, 'parent-agent'); return parent } } }
  return { paseo, calls }
}

test('extracts only bounded user and assistant text from the completed turn', () => {
  const conversation = extractTurnConversation([
    { type: 'user_message', text: 'A'.repeat(3000) },
    { type: 'tool_call', name: 'read', text: 'must not be included' },
    { type: 'reasoning', text: 'must not be included' },
    { type: 'assistant_message', text: 'B'.repeat(4000) },
  ])
  assert.equal(conversation.user.length, 2400)
  assert.equal(conversation.assistant.length, 3200)
  assert(!conversation.user.includes('must not'))
  assert(!conversation.assistant.includes('must not'))
})

test('keeps only the assistant reply following the latest user message', () => {
  assert.deepEqual(extractTurnConversation([
    { type: 'user_message', text: 'Earlier request.' },
    { type: 'assistant_message', text: 'Earlier reply.' },
    { type: 'user_message', text: 'Latest request.' },
    { type: 'tool_call', text: 'hidden result' },
    { type: 'assistant_message', text: 'Final reply.' },
  ]), { user: 'Latest request.', assistant: 'Final reply.' })
})

test('builds a focused prompt and normalizes one concise suggestion', () => {
  const prompt = buildSuggestionPrompt({ user: 'Fix the parser.', assistant: 'The parser fix is ready.' })
  assert.match(prompt, /Fix the parser/)
  assert.match(prompt, /parser fix is ready/)
  assert.match(prompt, /Return only one concise follow-up prompt/)
  assert.equal(normalizeSuggestion('  "Run tests\nand summarize."  '), 'Run tests and summarize.')
  assert.equal(normalizeSuggestion('x'.repeat(400)).length, 280)
  assert.equal(normalizeSuggestion('   '), '')
})

test('accepts only an explicit Pi provider/model and preserves model-id slashes', () => {
  assert.deepEqual(parseSuggestionModel('pi/litellm/chatgpt/gpt-6-luna'), { provider: 'litellm', model: 'chatgpt/gpt-6-luna' })
  assert.deepEqual(parseSuggestionModel('pi/litellm/GPT (Hybrid)'), { provider: 'litellm', model: 'GPT (Hybrid)' })
  assert.equal(parseSuggestionModel('pi/orchestrator/astra-luna'), null)
  assert.equal(parseSuggestionModel('pi/litellm/'), null)
  assert.equal(parseSuggestionModel('pi//model'), null)
  assert.equal(parseSuggestionModel('pi/litellm/ model '), null)
  assert.equal(parseSuggestionModel('pi/litellm/model\n'), null)
  assert.equal(parseSuggestionModel('litellm/chatgpt/gpt-6-luna'), null)
  assert.equal(parseSuggestionModel(''), null)
})

test('runs Pi as a one-shot text-only subprocess with isolated prompt/config flags', async () => {
  let invocation
  const signal = new AbortController().signal
  const suggestion = await runPiSuggestion({ provider: 'litellm', model: 'chatgpt/gpt-6-luna' }, 'Generate a next prompt.', { signal, runExec: (command, args, options, callback) => {
    invocation = { command, args, options }
    const child = { stdin: { on() { return this }, end(text) { invocation.input = text } } }
    callback(null, '  "Run the tests."  ', '')
    return child
  } })
  assert.equal(suggestion, 'Run the tests.')
  assert.equal(invocation.command, 'pi')
  for (const flag of ['--no-session', '--no-tools', '--no-extensions', '--no-mcp', '--no-skills', '--no-context-files', '--no-prompt-templates', '--no-themes', '--print']) {
    assert(invocation.args.includes(flag), flag)
  }
  assert.deepEqual(invocation.args.slice(invocation.args.indexOf('--provider'), invocation.args.indexOf('--provider') + 2), ['--provider', 'litellm'])
  assert.deepEqual(invocation.args.slice(invocation.args.indexOf('--model'), invocation.args.indexOf('--model') + 2), ['--model', 'chatgpt/gpt-6-luna'])
  assert.equal(invocation.options.cwd, '/')
  assert.equal(invocation.options.signal, signal)
  assert.equal(invocation.options.timeout, 18_000)
  assert.equal(invocation.input, 'Generate a next prompt.')
  assert(!invocation.args.includes('Generate a next prompt.'))
})

test('rejects a failed Pi process without logging or retaining the input', async () => {
  await assert.rejects(runPiSuggestion({ provider: 'litellm', model: 'chatgpt/gpt-6-luna' }, 'Do not leak this prompt.', { runExec: (_command, _args, _options, callback) => {
    callback(new Error('provider unavailable'), '', '')
    return { stdin: { on() { return this }, end() {} } }
  } }), /provider unavailable/)
})

test('uses the chosen Pi model and stores only a fresh, validated suggestion', async () => {
  const { paseo, calls } = mockPaseo()
  const generated = []
  await handleSuggestionTurn(eventFor(), paseo, { runModel: async (model, prompt) => {
    generated.push({ model, prompt })
    return 'Run the targeted tests and summarize failures.'
  } })
  assert.equal(generated.length, 1)
  assert.deepEqual(generated[0].model, { provider: 'litellm', model: 'chatgpt/gpt-6-luna' })
  assert.match(generated[0].prompt, /Fix the parser/)
  assert.match(generated[0].prompt, /parser fix is ready/)
  assert(!generated[0].prompt.includes('SECRET TOOL DATA'))
  assert.deepEqual(calls.updates, [{ [suggestionKeys.suggestion]: 'Run the targeted tests and summarize failures.' }])
})

test('does not generate for disabled, canceled, background, non-orchestrator, or unselected models', async () => {
  for (const event of [
    eventFor({ agent: { ...eventFor().agent, metadata: { [suggestionKeys.enabled]: false } } }),
    eventFor({ outcome: { kind: 'canceled', reason: 'user' } }),
    eventFor({ agent: { ...eventFor().agent, background: true } }),
    eventFor({ agent: { ...eventFor().agent, provider: 'codex' } }),
    eventFor({ agent: { ...eventFor().agent, metadata: { [suggestionKeys.enabled]: true } } }),
    eventFor({ agent: { ...eventFor().agent, metadata: { [suggestionKeys.enabled]: true, [suggestionKeys.model]: 'litellm/chatgpt/gpt-5' } } }),
  ]) {
    const { paseo, calls } = mockPaseo()
    let invoked = false
    await handleSuggestionTurn(event, paseo, { runModel: async () => { invoked = true; return 'suggestion' } })
    assert.equal(invoked, false)
    assert.equal(calls.updates.length, 0)
  }
})

test('does not publish stale turns, changed settings, or empty model output', async () => {
  const stale = mockPaseo({ staleAfter: true })
  await handleSuggestionTurn(eventFor(), stale.paseo, { runModel: async () => 'Run tests.' })
  assert.equal(stale.calls.updates.length, 0)

  const disabledWhileGenerating = mockPaseo({ metadataAfterInitial: { [suggestionKeys.enabled]: false } })
  await handleSuggestionTurn(eventFor(), disabledWhileGenerating.paseo, { runModel: async () => 'Run tests.' })
  assert.equal(disabledWhileGenerating.calls.updates.length, 0)

  const empty = mockPaseo()
  await handleSuggestionTurn(eventFor(), empty.paseo, { runModel: async () => '' })
  assert.equal(empty.calls.updates.length, 0)
})
