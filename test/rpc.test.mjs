import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { createInterface } from 'node:readline'

function session(t, script = [], mode = 'auto', maxAttempts, options = {}) {
  const home = options.home ?? mkdtempSync(join(tmpdir(), 'orchestrator-test-'))
  if (script.some(action => action?.args?.path === 'large.txt')) writeFileSync(join(home, 'large.txt'), 'start' + 'x'.repeat(16000) + 'end')
  if (script.some(action => action?.args?.command === 'node --test')) {
    writeFileSync(join(home, 'sample.js'), 'export const value = 1\n')
    execFileSync('git', ['init', '-q'], { cwd: home })
    execFileSync('git', ['add', '--', 'sample.js'], { cwd: home })
  }
  const modeFile = join(home, 'execution-mode.json')
  writeFileSync(modeFile, JSON.stringify({ mode }))
  const child = spawn('pi', ['--mode', 'rpc', '--no-session', '--tools', '+codemode', '-ne', '-e', 'builtin:codemode', '-e', resolve('index.js'), '-e', resolve('test/models.js')], {
    cwd: home, timeout: 20000, stdio: ['pipe', 'pipe', 'inherit'],
    env: { EXTRA_PROVIDER: options.extra ? '1' : '', SCRIPT: JSON.stringify(script), PATH: process.env.PATH, HOME: home, PI_CODING_AGENT_DIR: join(home, 'agent'), PI_ORCHESTRATOR_MODE_FILE: modeFile, PI_SKIP_VERSION_CHECK: '1', ...(maxAttempts === undefined ? {} : { PI_ORCHESTRATOR_MAX_ATTEMPTS: String(maxAttempts) }) },
  })
  t.after(() => child.stdin.end())
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]()
  const messages = []
  const notifications = []
  return async (type, params = {}) => {
    child.stdin.write(JSON.stringify({ type, ...params }) + '\n')
    while (true) {
      const line = await lines.next()
      assert(!line.done, 'Pi exited before replying to ' + type)
      const event = JSON.parse(line.value)
      if (event.type === 'extension_ui_request' && event.method === 'notify') {
        notifications.push(event.message)
        options.notify?.(event.message)
      }
      if (event.type === 'extension_ui_request' && ['select', 'input', 'confirm'].includes(event.method)) {
        const value = options.dialog(event)
        child.stdin.write(JSON.stringify({ type: 'extension_ui_response', id: event.id, value, confirmed: value === true, cancelled: value == null }) + '\n')
      }
      if (event.type === 'message_end') messages.push(event.message)
      if (type === 'prompt') {
        if (event.type === 'agent_settled') return messages.splice(0)
        if (params.message === '/orchestrator-stats json' && event.command === 'prompt') {
          assert.equal(event.data?.disposition, 'handled')
          return JSON.parse(notifications.at(-1))
        }
        if (event.command === 'prompt' && event.success && event.data?.disposition === 'handled') return { handled: true }
        if (event.success === true) continue
      }
      if (event.command !== type) continue
      assert(event.success, event.error)
      return event.data
    }
  }
}

test('a routine inspection error does not require executor handoff for a later small edit', async t => {
  const rpc = session(t, [
    { name: 'bash', args: { command: 'cat missing-routine-inspection.txt' } },
    { name: 'write', args: { path: 'note.txt', content: 'small direct edit' } },
  ])
  await rpc('set_model', { provider: 'orchestrator', modelId: 'astra-luna' })
  const messages = await rpc('prompt', { message: 'Make a tiny note after checking the status.' })
  const write = messages.find(m => m.toolName === 'write')
  assert.equal(write?.isError, false, write?.content[0]?.text)
  assert(!messages.some(m => m.provider === 'litellm' && m.model.endsWith('-luna')))
})

test('approval preserves feature complexity and routes implementation through executor and reviewer', async t => {
  const blockedWrite = { name: 'write', args: { path: 'planner.txt', content: 'planner must delegate' } }
  const plan = { name: 'orchestrator_handoff', args: { report: 'Implement the approved feature with tests and report verification.' } }
  const implementation = { name: 'write', args: { path: 'feature.txt', content: 'implemented by executor' } }
  const complete = { name: 'orchestrator_handoff', args: { report: 'Implemented and verified.', complete: true,
    evidence: { changes: ['feature.txt', 'test'], acceptanceCriteria: ['feature works'], verification: ['tests passed'], unverified: [], risks: [], blockers: [], routine: false } } }
  const rpc = session(t, [
    { answer: 'I propose implementing this feature with tests. Shall I proceed?' },
    blockedWrite, plan, implementation, complete,
  ])
  await rpc('set_model', { provider: 'orchestrator', modelId: 'astra-luna' })
  await rpc('prompt', { message: 'Can you add a feature to support custom workflows?' })
  const messages = await rpc('prompt', { message: "That works, let's do it" })
  const writeResults = messages.filter(m => m.toolName === 'write')
  assert.equal(writeResults.length, 2)
  assert.equal(writeResults[0].isError, true, 'planner must not implement the substantial task')
  assert.match(writeResults[0].content[0].text, /executor|write not found/i)
  assert.equal(writeResults[1].isError, false, 'executor must implement the task')
  const firstBlockedWrite = messages.indexOf(writeResults[0])
  const nextPlannerReply = messages.slice(firstBlockedWrite + 1).find(message => message.role === 'assistant')
  assert.equal(JSON.parse(nextPlannerReply.content[0].text).effort, 'medium', 'policy denials must not raise reasoning effort')
  const calls = messages.filter(m => m.role === 'assistant')
  assert(calls.some(m => m.provider === 'litellm' && m.model.endsWith('-luna')), 'executor must implement')
  assert(calls.at(-1).provider === 'litellm' && calls.at(-1).model.endsWith('-astra'), 'planner must independently review')
})

test('Paseo can list and select all four orchestrators via Pi RPC', async t => {
  const rpc = session(t)
  const provider = 'orchestrator'
  const { commands } = await rpc('get_commands')
  assert(commands.some(command => command.name === 'orchestrator-refresh'))
  assert(commands.some(command => command.name === 'orchestrator-mode'))
  assert(commands.some(command => command.name === 'orchestrator-limit'))
  const { models } = await rpc('get_available_models')
  const orchestrators = models.filter(m => m.provider === provider)
  const ids = orchestrators.map(m => m.id).sort()
  assert.deepEqual(ids, ['astra-astra', 'astra-luna', 'astra-sol', 'sol-luna'])
  assert.equal(orchestrators.find(model => model.id === 'astra-luna').name, 'Orchestrator (Astra 6.10 → Luna 6)')
  assert.equal(orchestrators.find(model => model.id === 'astra-astra').name, 'Orchestrator (Astra 6.10 → Astra 6.10)')
  for (const modelId of ids) {
    await rpc('set_model', { provider, modelId })
    const { model } = await rpc('get_state')
    assert.equal(model.provider, provider)
    assert.equal(model.id, modelId)
    await rpc('set_thinking_level', { level: modelId === 'astra-astra' ? 'medium' : 'high' })
    const { levels } = await rpc('get_available_thinking_levels')
    assert.deepEqual(levels, modelId === 'astra-astra' ? ['low', 'medium', 'high'] : ['low', 'medium', 'high', 'xhigh', 'max'])
  }
  assert.deepEqual(await rpc('prompt', { message: '/orchestrator-refresh' }), { handled: true })
})

const customPlanner = 'other/chatgpt/gpt-6.3-astra'
const customExecutor = 'litellm/chatgpt/gpt-6-luna'

test('custom pair selects physical models across providers and routes after restart', async t => {
  const home = mkdtempSync(join(tmpdir(), 'pair-test-'))
  const answers = [customPlanner, customExecutor, 'My Team']
  const rpc = session(t, [], 'auto', undefined, { home, extra: true, dialog(event) {
    if (event.method === 'select') {
      assert(!event.options.some(id => id.startsWith('orchestrator/')))
      assert(event.options.includes(answers[0]))
    }
    return answers.shift()
  } })
  assert((await rpc('get_commands')).commands.some(c => c.name === 'orchestrator-create'))
  await rpc('prompt', { message: '/orchestrator-create' })
  const pair = (await rpc('get_available_models')).models.find(m => m.provider === 'orchestrator' && m.id === 'my-team')
  assert.match(pair?.name, /My Team/)
  const again = session(t, [handoff], 'auto', undefined, { home, extra: true })
  await again('set_model', { provider: 'orchestrator', modelId: pair.id })
  const messages = await again('prompt', { message: 'Test task' })
  assert.deepEqual(messages.filter(m => m.role === 'assistant').map(m => m.provider + '/' + m.model),
    [customPlanner, customExecutor, customPlanner])
})

test('custom pair management identifies unavailable models and repairs a pair with the same model in both roles', async t => {
  const home = mkdtempSync(join(tmpdir(), 'pair-test-'))
  const answers = [customPlanner, customExecutor, 'Team']
  const rpc = session(t, [], 'auto', undefined, { home, extra: true, dialog: () => answers.shift() })
  await rpc('prompt', { message: '/orchestrator-create' })
  const updated = [customExecutor, customExecutor, true]
  const repair = session(t, [], 'auto', undefined, { home, dialog(event) {
    if (event.options?.[0]?.includes('Team')) {
      assert.match(event.options[0], /unavailable/i)
      return event.options[0]
    }
    return updated.shift()
  } })
  assert((await repair('get_commands')).commands.some(c => c.name === 'orchestrator-pairs'))
  await repair('prompt', { message: '/orchestrator-pairs' })
  const again = session(t, [handoff], 'auto', undefined, { home })
  await again('set_model', { provider: 'orchestrator', modelId: 'team' })
  const messages = await again('prompt', { message: 'Test task' })
  assert.deepEqual(messages.filter(m => m.role === 'assistant').map(m => m.provider + '/' + m.model),
    Array(3).fill(customExecutor))
})

test('custom pair creation rejects collisions and unavailable models; cancellation has no effect', async t => {
  const notices = []
  const answers = [customExecutor, customExecutor, 'Astra Luna', customExecutor, customExecutor, 'Team',
    customExecutor, customExecutor, 'TEAM', customPlanner, customExecutor, 'Missing', null]
  const rpc = session(t, [], 'auto', undefined, { dialog: () => answers.shift(), notify: msg => notices.push(msg) })
  for (let i = 0; i < 5; i++) await rpc('prompt', { message: '/orchestrator-create' })
  assert.equal(notices.filter(msg => msg.includes('already in use')).length, 2)
  assert(notices.some(msg => msg.includes('unavailable')))
  assert.equal((await rpc('get_available_models')).models.filter(m => m.provider === 'orchestrator').length, 5)
})

async function run(t, modelId, script, effort = 'high', mode = 'auto') {
  const rpc = session(t, script, mode)
  await rpc('set_model', { provider: 'orchestrator', modelId })
  await rpc('set_thinking_level', { level: effort })
  const messages = await rpc('prompt', { message: 'Test task' })
  assert.equal((await rpc('get_state')).model.id, modelId)
  const replies = messages.filter(m => m.role === 'assistant')
  for (const m of replies) {
    assert(!m.errorMessage, m.errorMessage)
    const priorFailure = messages.slice(0, messages.indexOf(m)).some(message => message.role === 'toolResult' && message.isError)
    if (!priorFailure) assert.equal(JSON.parse(m.content[0].text).effort, effort)
    else assert(['low', 'medium', 'high', 'xhigh', 'max'].includes(JSON.parse(m.content[0].text).effort))
  }
  return { messages, routes: replies.map(m => m.model.split('-').at(-1)), modelIds: replies.map(m => JSON.parse(m.content[0].text).model) }
}

test('model versions stay pinned until the explicit refresh command', async t => {
  const rpc = session(t, [null, null])
  await rpc('set_model', { provider: 'orchestrator', modelId: 'astra-luna' })
  assert.deepEqual(await rpc('prompt', { message: '/test-add-new-model' }), { handled: true })
  const beforeRefresh = await rpc('prompt', { message: 'Use the pinned model' })
  assert.equal(JSON.parse(beforeRefresh.find(m => m.role === 'assistant').content[0].text).model, 'chatgpt/gpt-6.10-astra')
  assert.deepEqual(await rpc('prompt', { message: '/orchestrator-refresh' }), { handled: true })
  const { models } = await rpc('get_available_models')
  assert.equal(models.find(m => m.provider === 'orchestrator' && m.id === 'astra-luna').name, 'Orchestrator (Astra 6.20 → Luna 6)')
  const afterRefresh = await rpc('prompt', { message: 'Use the refreshed model' })
  assert.equal(JSON.parse(afterRefresh.find(m => m.role === 'assistant').content[0].text).model, 'chatgpt/gpt-6.20-astra')
})

test('each pair routes planner, executor and reviewer to the newest stable family models', async t => {
  const expected = {
    'astra-luna': ['chatgpt/gpt-6.10-astra', 'chatgpt/gpt-6-luna', 'chatgpt/gpt-6.10-astra'],
    'sol-luna': ['chatgpt/gpt-6.10-sol', 'chatgpt/gpt-6-luna', 'chatgpt/gpt-6.10-sol'],
    'astra-sol': ['chatgpt/gpt-6.10-astra', 'chatgpt/gpt-6.10-sol', 'chatgpt/gpt-6.10-astra'],
  }
  for (const [pair, modelIds] of Object.entries(expected)) {
    const { modelIds: routed } = await run(t, pair, [handoff])
    assert.deepEqual(routed, modelIds)
  }
})

const astraPresets = [['low', 'high'], ['medium', 'xhigh'], ['high', 'max']]
for (const [level, planner] of [[undefined, 'xhigh'], ...astraPresets]) {
  test(`Astra/Astra ${level ?? 'default'} routes plan, execution, and review`, async t => {
    const rpc = session(t, [handoff, handoff])
    await rpc('set_model', { provider: 'orchestrator', modelId: 'astra-astra' })
    if (level) await rpc('set_thinking_level', { level })
    const messages = await rpc('prompt', { message: 'Test task' })
    const replies = messages.filter(m => m.role === 'assistant').map(m => JSON.parse(m.content[0].text))
    assert.deepEqual(replies.map(reply => reply.model), Array(3).fill('chatgpt/gpt-6.10-astra'))
    assert.deepEqual(replies.map(reply => reply.effort), [planner, level ?? 'medium', planner])
  })
}

test('parallel workers use distinct stable cache session ids across their tool rounds', async t => {
  const dispatch = { name: 'orchestrator_parallel', args: { tasks: [
    { name: 'one', task: 'Inspect one', readOnly: true },
    { name: 'two', task: 'Inspect two', readOnly: true },
  ] } }
  const list = { name: 'ls', args: { path: '.' } }
  const rpc = session(t, [dispatch, list, list, null, null, null])
  await rpc('set_model', { provider: 'orchestrator', modelId: 'astra-astra' })
  await rpc('set_thinking_level', { level: 'medium' })
  const messages = await rpc('prompt', { message: 'Review this task' })
  const result = messages.find(message => message.role === 'toolResult' && message.toolName === 'orchestrator_parallel')
  assert.equal(result.isError, false)

  const workerReplies = result.content.flatMap(item => item.text.split('\n')).filter(line => line.startsWith('{')).map(JSON.parse)
  const parentReplies = messages.filter(message => message.role === 'assistant').map(message => JSON.parse(message.content[0].text))
  assert.equal(workerReplies.length, 2)
  assert.deepEqual(workerReplies.map(reply => reply.user), [['Inspect one'], ['Inspect two']])
  assert(workerReplies.every(reply => typeof reply.sessionLabel === 'string'))
  assert(workerReplies.every(reply => reply.previousSessionLabel === reply.sessionLabel))
  const workerIds = new Set(workerReplies.map(reply => reply.sessionLabel))
  assert.equal(workerIds.size, 2)
  assert(!parentReplies.some(reply => workerIds.has(reply.sessionLabel)))
})

test('Astra/Astra parallel workers use the execution effort in both roles', async t => {
  const dispatch = { name: 'orchestrator_parallel', args: { tasks: [
    { name: 'one', task: 'Inspect one', readOnly: true },
    { name: 'two', task: 'Inspect two', readOnly: true },
  ] } }
  for (const [level] of astraPresets) {
    const rpc = session(t, [dispatch, null, null, handoff, dispatch])
    await rpc('set_model', { provider: 'orchestrator', modelId: 'astra-astra' })
    await rpc('set_thinking_level', { level })
    const messages = await rpc('prompt', { message: 'Review this task' })
    const results = messages.filter(m => m.role === 'toolResult' && m.toolName === 'orchestrator_parallel')
    assert.equal(results.length, 2)
    for (const result of results) {
      assert.equal(result.isError, false)
      const replies = result.content.flatMap(item => item.text.split('\n')).filter(line => line.startsWith('{')).map(JSON.parse)
      assert.deepEqual(replies.map(reply => reply.effort), [level, level])
    }
  }
})

test('planner gets all host tools while reviewer stays read-only', async t => {
  const { messages } = await run(t, 'astra-luna', [handoff])
  const prompts = messages.filter(m => m.role === 'assistant').map(m => JSON.parse(m.content[0].text).system)
  const [planner, executor, reviewer] = prompts
  for (const prompt of prompts) {
    assert.match(prompt, /Speak as one assistant/)
    assert.equal(prompt.match(/You are the (planner|executor|reviewer)/g)?.length, 1)
  }
  assert.match(planner, /You are the planner/)
  assert.match(planner, /all tools exposed by the host/)
  assert.doesNotMatch(planner, /Bash and Codemode.*read-only/)
  assert.match(reviewer, /Bash and Codemode.*read-only/)
  assert.doesNotMatch(reviewer, /^- (write:|edit:|Use (edit|write) )/m)
  assert.match(planner, /complexity/)
  assert.match(executor, /You are the executor/)
  assert.match(executor, /routine implementation/)
  assert.match(executor, /authorization/)
  assert.match(reviewer, /You are the reviewer/)
  assert.match(reviewer, /original user request/)
  assert.match(reviewer, /Reuse.*evidence/)
})

test('completion hands evidence to review while a blocker returns to planning', async t => {
  const complete = { name: handoff.name, args: { report: 'Three checks passed', complete: true } }
  const { messages } = await run(t, 'astra-luna', [handoff, handoff, handoff, complete])
  const replies = messages.filter(m => m.role === 'assistant')
  const prompts = replies.map(m => JSON.parse(m.content[0].text).system)
  assert.match(prompts[2], /You are the planner/)
  assert.match(prompts[3], /complete=true/)
  assert.match(prompts[4], /You are the reviewer/)
  assert.equal(replies.filter(m => m.stopReason === 'stop').length, 1)
  const result = messages.filter(m => m.role === 'toolResult').at(-1)
  assert.equal(result.isError, false)
  assert.doesNotMatch(result.content[0].text, /blocker/)
})

const routine = { name: 'orchestrator_handoff', args: { report: 'Display the exact value and verify it', fastPath: true } }
const check = { name: 'bash', args: { command: 'printf inspected' } }

test('Paseo history stays visible without setting effort for the current request', async t => {
  const rpc = session(t)
  await rpc('set_model', { provider: 'orchestrator', modelId: 'astra-astra' })
  await rpc('set_thinking_level', { level: 'medium' })
  const history = '<chat-history-summary>\n' + 'Production review. '.repeat(100) + '\n</chat-history-summary>\n\n'
  for (const [question, effort] of [['Check git status', 'low'], ['Review production', 'xhigh']]) {
    const message = history + question
    const replies = await rpc('prompt', { message })
    const first = JSON.parse(replies.find(m => m.role === 'assistant').content[0].text)
    assert.equal(first.user.at(-1), message)
    assert.equal(first.effort, effort)
  }
})

test('planner can use any enabled tool without read-only filtering', async t => {
  const write = { name: 'write', args: { path: 'planner.txt', content: 'written by planner' } }
  const rpc = session(t, [write])
  await rpc('set_model', { provider: 'orchestrator', modelId: 'astra-luna' })
  const messages = await rpc('prompt', { message: 'Make a small edit' })
  const planner = JSON.parse(messages.find(m => m.role === 'assistant').content[0].text)
  assert(planner.tools.includes('write'))
  assert.equal(messages.find(m => m.toolName === 'write').isError, false)
})

test('planner Bash no longer rejects compound read-only commands at the plugin layer', async t => {
  const command = 'printf inspected; printf done'
  const rpc = session(t, [{ name: 'bash', args: { command } }])
  await rpc('set_model', { provider: 'orchestrator', modelId: 'astra-luna' })
  const messages = await rpc('prompt', { message: 'Inspect the value' })
  assert.equal(messages.find(m => m.toolName === 'bash').isError, false)
})

test('planner batch commands are governed by the host tool, not a planner allowlist', async t => {
  const safe = { name: 'ctx_batch_execute', args: { commands: [
    { label: 'status', command: 'git status --short' },
    { label: 'files', command: 'rg -n "readOnlyBash" index.js' },
  ], queries: ['status', 'readOnlyBash'], concurrency: 2, timeout: 10000, query_scope: 'batch' } }
  const unsafe = { name: 'ctx_batch_execute', args: { commands: [
    { label: 'mutate', command: 'git push origin main' },
  ], queries: ['status'] } }
  const oversized = { ...safe, args: { ...safe.args, commands: Array(6).fill(safe.args.commands[0]) } }
  const global = { ...safe, args: { ...safe.args, query_scope: 'global' } }
  const rpc = session(t, [safe, unsafe, oversized, global])
  await rpc('set_model', { provider: 'orchestrator', modelId: 'astra-luna' })
  const messages = await rpc('prompt', { message: 'Inspect the repository' })
  const results = messages.filter(m => m.toolName === 'ctx_batch_execute')
  assert.deepEqual(results.map(m => m.isError), [false, false, false, false])
  assert.equal(JSON.parse(messages.find(m => m.role === 'assistant').content[0].text).tools.includes('ctx_batch_execute'), true)
  assert.doesNotMatch(JSON.parse(messages.find(m => m.role === 'assistant').content[0].text).system, /Use Codemode only for inspection/)
  assert.equal(results[0].details.readOnlyInspection, true)
  const { last, totals } = await rpc('prompt', { message: '/orchestrator-stats json' })
  assert.equal(last.batchedCommands, 11)
  assert.equal(last.toolCounts.ctx_batch_execute, 4)
  assert.equal(last.denials, 0)
  assert.equal(totals[last.key].batchedCommands, 11)
})

test('planner receives host-returned Context Mode output without a plugin cap', async t => {
  const rpc = session(t, [{ name: 'ctx_batch_execute', args: {
    commands: [{ label: 'files', command: 'ls' }], queries: ['large'],
  } }])
  await rpc('set_model', { provider: 'orchestrator', modelId: 'astra-luna' })
  const messages = await rpc('prompt', { message: 'Inspect the repository' })
  const output = messages.find(m => m.toolName === 'ctx_batch_execute').content.map(c => c.text).join('')
  assert(output.startsWith('xxx') && output.length === 50000)
})

test('planner Context Mode calls are not denied by planner-only restrictions', async t => {
  const nested = { name: 'codemode', args: { code: 'text(await tools.ctx_batch_execute({}))' } }
  const rpc = session(t, [nested, routine, check])
  await rpc('set_model', { provider: 'orchestrator', modelId: 'astra-astra' })
  await rpc('prompt', { message: 'Inspect the value' })
  const { last } = await rpc('prompt', { message: '/orchestrator-stats json' })
  assert.equal(last.denials, 0)
  assert.equal(last.executionErrors, 0)
})

test('planner Codemode receives no plugin-imposed inspection-only prompt', async t => {
  const nested = { name: 'codemode', args: { code: 'text(await tools.ctx_batch_execute({}))' } }
  const rpc = session(t, [nested, routine, check])
  await rpc('set_model', { provider: 'orchestrator', modelId: 'astra-astra' })
  const messages = await rpc('prompt', { message: 'Inspect the value' })
  const denied = messages.find(m => m.toolName === 'codemode')
  assert(denied)
  const replies = messages.filter(m => m.role === 'assistant').map(m => JSON.parse(m.content[0].text))
  assert.doesNotMatch(replies[0].system, /Use Codemode only for inspection/)
  assert.doesNotMatch(replies[0].system, /never use ctx_execute/)
  assert.match(replies[2].system, /ctx_batch_execute for multiple/)
  assert.equal(replies.at(-1).effort, 'low')
})

test('switching pairs during execution preserves this request, not the destination review', async t => {
  const done = { name: handoff.name, args: { complete: true, report: 'Verified', evidence } }
  const rpc = session(t, [handoff, done, null, handoff, { ...check, switchTo: 'astra-astra' }, done, null, null])
  await rpc('set_model', { provider: 'orchestrator', modelId: 'astra-astra' })
  await rpc('prompt', { message: 'First task' })
  await rpc('set_model', { provider: 'orchestrator', modelId: 'astra-luna' })
  const messages = await rpc('prompt', { message: 'Second task' })
  assert.equal((await rpc('get_state')).model.id, 'astra-astra')
  const replies = messages.filter(m => m.role === 'assistant').map(m => JSON.parse(m.content[0].text))
  assert.match(replies[2].system, /You are the executor/)
  assert.equal(messages.filter(m => m.toolName === handoff.name).at(-1).details.review, true)
  assert.equal(replies.length, 4)
  const next = await rpc('prompt', { message: 'New task' })
  assert.match(JSON.parse(next.find(m => m.role === 'assistant').content[0].text).system, /You are the planner/)
})

test('plain executor answers get a corrections-only review, not a second full answer', async t => {
  const rpc = session(t, [handoff, check, { answer: 'The value is inspected.' }])
  await rpc('set_model', { provider: 'orchestrator', modelId: 'astra-luna' })
  const messages = await rpc('prompt', { message: 'Inspect the value' })
  const reviewer = JSON.parse(messages.at(-1).content[0].text)
  assert.match(reviewer.system, /You are the reviewer/)
  assert.match(reviewer.system, /only corrections/i)
  assert.doesNotMatch(reviewer.system, /Give one concise final answer/)
  const plan = messages.find(m => m.toolName === 'orchestrator_handoff')
  assert.match(plan.content[0].text, /orchestrator_handoff.*complete=true/)
})

test('a real planner failure remains visible when Codemode Context Mode call succeeds', async t => {
  const nested = { name: 'codemode', args: { code: 'try { await tools.read({path:"missing"}) } catch {} await tools.ctx_batch_execute({})' } }
  const rpc = session(t, [nested, routine, check])
  await rpc('set_model', { provider: 'orchestrator', modelId: 'astra-astra' })
  const messages = await rpc('prompt', { message: 'Inspect the value' })
  assert.deepEqual(messages.find(m => m.toolName === 'codemode').details.calls.map(c => c.status), ['error', 'ok'])
  assert.match(JSON.parse(messages.at(-1).content[0].text).system, /You are the reviewer/)
  const { last } = await rpc('prompt', { message: '/orchestrator-stats json' })
  assert(last.executionErrors >= 1)
})

test('routine choices and empty uncertainty allow one verified executor answer on either pair', async t => {
  for (const modelId of ['astra-luna', 'astra-astra']) {
    const plan = { name: routine.name, args: { ...routine.args, risk: 'low',
      decisions: ['Keep foreground markers.'], uncertainty: ' None. ', evidence: { ...evidence, changes: [], verification: [] } } }
    const rpc = session(t, [plan, check, { answer: 'Verified.' }])
    await rpc('set_model', { provider: 'orchestrator', modelId })
    const messages = await rpc('prompt', { message: 'Inspect the value' })
    assert.deepEqual(messages.filter(m => m.stopReason === 'stop').map(m => m.content[0].text), ['Verified.'])
    const { last } = await rpc('prompt', { message: '/orchestrator-stats json' })
    assert.equal(last.calls, 3)
    assert.equal(last.phases.review, undefined)
  }
})

test('stats separate fast path rejection, missing verification, execution errors and direct completion', async t => {
  const open = { name: routine.name, args: { ...routine.args, openDecisions: ['Private decision'] } }
  const fail = { name: 'read', args: { path: 'missing.txt' } }
  const rpc = session(t, [open, check, null, null, routine, null, null, routine, fail, check, null, null, routine, check, null])
  await rpc('set_model', { provider: 'orchestrator', modelId: 'astra-luna' })
  for (const reason of ['openDecision', 'unverified', 'executionError', null]) {
    await rpc('prompt', { message: 'Inspect the value' })
    const { last, totals } = await rpc('prompt', { message: '/orchestrator-stats json' })
    assert.deepEqual(last.fastPathRejections, reason ? { [reason]: 1 } : {})
    assert.equal(last.fastPathCompleted, reason ? 0 : 1)
    if (!reason) {
      assert.deepEqual(totals[last.key].fastPathRejections, { openDecision: 1, unverified: 1, executionError: 1 })
      assert.equal(totals[last.key].fastPathCompleted, 1)
    }
  }
})

test('pending plan work does not by itself disqualify a checked routine fast path', async t => {
  const plan = { name: handoff.name, args: { report: 'Update the README warning', fastPath: true,
    evidence: { changes: ['README.md'], acceptanceCriteria: ['State experimental status'], verification: [],
      unverified: ['Apply the planned README update'], risks: [], blockers: [], routine: true } } }
  const rpc = session(t, [plan, check, null])
  await rpc('set_model', { provider: 'orchestrator', modelId: 'astra-luna' })
  const messages = await rpc('prompt', { message: 'Make a routine README update' })
  const replies = messages.filter(m => m.role === 'assistant').map(m => JSON.parse(m.content[0].text))
  assert.match(replies[1].system, /Fast path/)
  assert.doesNotMatch(replies.at(-1).system, /You are the reviewer/)
})

test('verified Context Mode execution can finish a routine fast path, but failures or stale checks cannot', async t => {
  for (const [success, stale] of [[true, false], [false, false], [true, true]]) {
    const run = { name: 'ctx_execute', args: { code: 'printf verified', success, stale } }
    const rpc = session(t, [routine, run, null])
    await rpc('set_model', { provider: 'orchestrator', modelId: 'astra-luna' })
    const messages = await rpc('prompt', { message: 'Run the verified check' })
    const replies = messages.filter(m => m.role === 'assistant').map(m => JSON.parse(m.content[0].text))
    if (success && !stale) assert.doesNotMatch(replies.at(-1).system, /You are the reviewer/)
    else assert.match(replies.at(-1).system, /You are the reviewer/)
  }
})

test('incomplete or failed Context Mode results cannot verify a routine fast path', async t => {
  for (const args of [{ background: true }, { timedOut: true }, { code: 'grep missing', softFail: true }, { exitCode: 2 }]) {
    const rpc = session(t, [routine, { name: 'ctx_execute', args }, check, null])
    await rpc('set_model', { provider: 'orchestrator', modelId: 'astra-luna' })
    const messages = await rpc('prompt', { message: 'Check the value' })
    assert.match(JSON.parse(messages.at(-1).content[0].text).system, /You are the reviewer/, JSON.stringify(args))
  }
})

test('Context Mode failure followed by an inspection still requires review', async t => {
  const rpc = session(t, [routine, { name: 'ctx_execute', args: { code: 'printf verified', exitCode: 2 } }, check, null])
  await rpc('set_model', { provider: 'orchestrator', modelId: 'astra-luna' })
  const messages = await rpc('prompt', { message: 'Check the value' })
  assert.match(JSON.parse(messages.at(-1).content[0].text).system, /You are the reviewer/)
})

test('Codemode caught failure followed by an inspection still requires review', async t => {
  const code = "try { await tools.read({ path: 'missing.txt' }) } catch {} text('done')"
  const rpc = session(t, [routine, { name: 'codemode', args: { code } }, check, null])
  await rpc('set_model', { provider: 'orchestrator', modelId: 'astra-luna' })
  const messages = await rpc('prompt', { message: 'Check the value' })
  assert.match(JSON.parse(messages.at(-1).content[0].text).system, /You are the reviewer/)
})

test('Context Mode success with empty details can verify a fast path', async t => {
  const rpc = session(t, [routine, { name: 'ctx_execute', args: { code: 'printf verified', noDetails: true } }, null])
  await rpc('set_model', { provider: 'orchestrator', modelId: 'astra-luna' })
  const messages = await rpc('prompt', { message: 'Check the value' })
  assert.doesNotMatch(JSON.parse(messages.at(-1).content[0].text).system, /You are the reviewer/)
})

test('Codemode writes and caught errors cannot verify a routine fast path', async t => {
  for (const code of [
    "await tools.write({ path: 'example.txt', content: 'fixture' })",
    "try { await tools.read({ path: 'missing.txt' }) } catch {} text('done')",
  ]) {
    const rpc = session(t, [routine, { name: 'codemode', args: { code } }, null])
    await rpc('set_model', { provider: 'orchestrator', modelId: 'astra-luna' })
    const messages = await rpc('prompt', { message: 'Check the value' })
    assert.match(JSON.parse(messages.at(-1).content[0].text).system, /You are the reviewer/)
  }
})

test('safe Bash and Codemode inspections lower subsequent planning effort', async t => {
  const batch = { name: 'ctx_batch_execute', args: {
    commands: [{ label: 'files', command: 'ls' }, { label: 'location', command: 'pwd' }], queries: ['files'],
  } }
  for (const tool of [check, batch, { name: 'codemode', args: { code: "text(await tools.bash({ command: 'printf inspected' }))" } }]) {
    const rpc = session(t, [tool, null])
    await rpc('set_model', { provider: 'orchestrator', modelId: 'astra-astra' })
    await rpc('set_thinking_level', { level: 'medium' })
    const messages = await rpc('prompt', { message: 'Inspect the value' })
    const replies = messages.filter(m => m.role === 'assistant').map(m => JSON.parse(m.content[0].text))
    assert.equal(replies[1].effort, 'medium')
  }
})

test('benchmark routine execution and ordinary review', async t => {
  for (const plan of [handoff, routine]) {
    const rpc = session(t, [plan, check])
    await rpc('set_model', { provider: 'orchestrator', modelId: 'astra-astra' })
    await rpc('set_thinking_level', { level: 'medium' })
    const messages = await rpc('prompt', { message: 'Inspect the value' })
    const replies = messages.filter(m => m.role === 'assistant').map(m => JSON.parse(m.content[0].text))
    const [first, second] = replies.map(r => r.system)
    let prefix = 0
    while (prefix < first.length && first[prefix] === second[prefix]) prefix++
    t.diagnostic('benchmark ' + JSON.stringify({ routine: !!plan.args.fastPath, calls: replies.length, efforts: replies.map(r => r.effort), prefix }))
    assert(prefix > 1000)
    assert.deepEqual(replies[1].tools.slice(0, replies[0].tools.length), replies[0].tools)
    assert.equal(messages.find(m => m.toolName === 'bash').content[0].text.trim(), 'inspected')
    assert.equal(replies.length, plan.args.fastPath ? 3 : 4)
    if (plan.args.fastPath) assert.equal(replies.at(-1).effort, 'low')
  }
})

test('fast path requires verification and falls back to review after tool errors', async t => {
  const fail = { name: 'read', args: { path: 'missing.txt' } }
  for (const script of [[routine], [routine, fail, check]]) {
    const rpc = session(t, script)
    await rpc('set_model', { provider: 'orchestrator', modelId: 'astra-luna' })
    const messages = await rpc('prompt', { message: 'Routine check' })
    const replies = messages.filter(m => m.role === 'assistant').map(m => JSON.parse(m.content[0].text))
    assert.match(replies[1].system, /fast path/i)
    assert.match(replies.at(-1).system, /You are the reviewer/)
  }
})

test('missing path stays visible without raising effort and stats omit private inputs', async t => {
  const rpc = session(t, [{ name: 'read', args: { path: 'private-missing.txt' } }])
  await rpc('set_model', { provider: 'orchestrator', modelId: 'astra-luna' })
  await rpc('set_thinking_level', { level: 'medium' })
  const messages = await rpc('prompt', { message: 'Inspect the file' })
  assert.equal(JSON.parse(messages.at(-1).content[0].text).effort, 'medium')
  const { last } = await rpc('prompt', { message: '/orchestrator-stats json' })
  assert.equal(last.executionErrors, 1)
  assert.deepEqual(last.failureKinds, { missingPath: 1 })
  assert(!JSON.stringify(last).includes('private-missing'))
})

test('a real failure escalates effort one bounded step and success evidence recovers it', async t => {
  const fail = { name: 'bash', args: { command: 'exit 1' } }
  const read = { name: 'read', args: { path: 'execution-mode.json' } }
  const rpc = session(t, [handoff, fail, read, null, null])
  await rpc('set_model', { provider: 'orchestrator', modelId: 'astra-luna' })
  await rpc('set_thinking_level', { level: 'high' })
  const messages = await rpc('prompt', { message: 'Recover from a failed inspection' })
  const efforts = messages.filter(m => m.role === 'assistant').map(m => JSON.parse(m.content[0].text).effort)
  assert.deepEqual(efforts, ['high', 'high', 'xhigh', 'high', 'high'])
})

test('adaptive effort is capped by the preset and recovers after failure', async t => {
  const read = { name: 'read', args: { path: 'execution-mode.json' } }
  const fail = { name: 'read', args: { path: 'missing.txt' } }
  const rpc = session(t, [check, null, read, fail, handoff, null, null, read, null])
  await rpc('set_model', { provider: 'orchestrator', modelId: 'astra-astra' })
  await rpc('set_thinking_level', { level: 'high' })
  const efforts = async message => (await rpc('prompt', { message }))
    .filter(m => m.role === 'assistant').map(m => JSON.parse(m.content[0].text).effort)
  assert.deepEqual(await efforts('Check git status'), ['low', 'low'])
  assert.deepEqual(await efforts('Design the interface'), ['max', 'max', 'max', 'high', 'max'])
  await rpc('set_model', { provider: 'orchestrator', modelId: 'astra-luna' })
  await rpc('set_thinking_level', { level: 'low' })
  assert.deepEqual(await efforts('Investigate'), ['low', 'low'])
})

test('explicit risk, open decisions and multiple changes override shortcut and cheap review', async t => {
  const write = path => ({ name: 'write', args: { path, content: 'fixture' } })
  const read = { name: 'read', args: { path: 'execution-mode.json' } }
  for (const [extra, work] of [
    [{ risk: 'high' }, [read]], [{ decisions: ['Which API?'] }, [read]],
    [{ openDecisions: ['Choose the API'] }, [read]], [{ uncertainty: 'None except compatibility' }, [read]],
    [{ uncertainty: 'legacy compatibility' }, [read]], [{}, [write('a.js'), write('b.js'), read]],
  ]) {
    const plan = { name: handoff.name, args: { ...routine.args, ...extra } }
    const done = { name: handoff.name, args: { complete: true, report: 'Checked', evidence } }
    const rpc = session(t, [plan, ...work, done])
    await rpc('set_model', { provider: 'orchestrator', modelId: 'astra-astra' })
    await rpc('set_thinking_level', { level: 'high' })
    const messages = await rpc('prompt', { message: 'Apply the change' })
    const replies = messages.filter(m => m.role === 'assistant').map(m => JSON.parse(m.content[0].text))
    assert.equal(replies.at(-2).effort, 'high')
    assert.equal(replies.at(-1).effort, 'max')
    assert.match(replies.at(-1).system, /You are the reviewer/)
  }
})

test('explicitly requested standalone tests run directly but extra scope stays with planning', async t => {
  const command = 'node --test'
  const rpc = session(t, [{ name: 'bash', args: { command } }, null, null])
  await rpc('set_model', { provider: 'orchestrator', modelId: 'astra-luna' })
  const messages = await rpc('prompt', { message: 'Run node --test' })
  const replies = messages.filter(m => m.role === 'assistant').map(m => JSON.parse(m.content[0].text))
  assert.equal(replies.length, 2)
  assert(replies.every(r => r.model.endsWith('-luna') && !r.tools.includes('write')))
  assert.match(replies[0].system, /node --test/)
  const complex = await rpc('prompt', { message: 'Run node --test and design an authentication migration' })
  const planner = JSON.parse(complex.find(m => m.role === 'assistant').content[0].text)
  assert(planner.model.endsWith('-astra'))
  assert.match(planner.system, /investigate/i)
})

test('direct tests reject other shell commands and fall back to planning', async t => {
  const rpc = session(t, [check, null])
  await rpc('set_model', { provider: 'orchestrator', modelId: 'astra-luna' })
  const messages = await rpc('prompt', { message: 'Run npm test' })
  assert.equal(messages.find(m => m.role === 'toolResult').isError, true)
  assert.match(JSON.parse(messages.at(-1).content[0].text).system, /You are the planner/)
})

const evidence = {
  routine: true, changes: ['config'], acceptanceCriteria: ['value matches'], verification: ['checked value'],
  unverified: [], risks: [], blockers: [],
}

test('structured reports route gaps to full review and blockers to replanning', async t => {
  for (const [extra, expected, role] of [
    [{}, 'low', 'reviewer'], [{ routine: false }, 'xhigh', 'reviewer'], [{ risks: ['migration'] }, 'xhigh', 'reviewer'],
    [{ unverified: ['UI'] }, 'xhigh', 'reviewer'], [{ verification: [] }, 'xhigh', 'reviewer'],
    [{ blockers: ['missing permission'] }, 'xhigh', 'planner'],
  ]) {
    const complete = { name: handoff.name, args: { complete: true, report: 'Checks', evidence: { ...evidence, ...extra } } }
    const rpc = session(t, [handoff, complete])
    await rpc('set_model', { provider: 'orchestrator', modelId: 'astra-astra' })
    await rpc('set_thinking_level', { level: 'medium' })
    const messages = await rpc('prompt', { message: 'Inspect the value' })
    const last = JSON.parse(messages.at(-1).content[0].text)
    assert.equal(last.effort, expected)
    assert(last.system.includes('You are the ' + role))
    assert.deepEqual(last.evidence, { ...evidence, ...extra })
  }
})

test('stale inspection output shrinks only in the projection and defers to ACP', async t => {
  const read = { name: 'read', args: { path: 'large.txt' } }
  for (const acp of [false, true]) {
    const rpc = session(t, [read, null, null, null])
    if (acp) await rpc('prompt', { message: '/test-enable-acp' })
    await rpc('set_model', { provider: 'orchestrator', modelId: 'astra-luna' })
    const reply = async message => JSON.parse((await rpc('prompt', { message })).at(-1).content[0].text)
    assert((await reply('Inspect file')).readSize > 16000)
    assert((await reply('Follow up')).readSize > 16000)
    const older = await reply('New work')
    assert.deepEqual(older.user, ['Inspect file', 'Follow up', 'New work'])
    assert(acp ? older.readSize > 16000 : older.readSize < 4096)
    if (!acp) assert(older.trimmed)
    await rpc('set_model', { provider: 'litellm', modelId: 'chatgpt/gpt-6.2-sol' })
    assert((await reply('Normal mode')).readSize > 16000)
  }
})

test('older completed plans are shortened while completion evidence stays intact', async t => {
  const plan = { name: handoff.name, args: { report: 'Implement ' + 'step '.repeat(1000) } }
  const done = { name: handoff.name, args: { complete: true, report: 'Verified', evidence } }
  const rpc = session(t, [plan, done, null, null, null])
  await rpc('set_model', { provider: 'orchestrator', modelId: 'astra-luna' })
  const reply = async message => JSON.parse((await rpc('prompt', { message })).at(-1).content[0].text)
  assert((await reply('Implement')).planSize > 5000)
  assert((await reply('Follow up')).planSize > 5000)
  const older = await reply('Other work')
  assert(older.planSize < 2048)
  assert.deepEqual(older.completedEvidence, evidence)
  await rpc('set_model', { provider: 'litellm', modelId: 'chatgpt/gpt-6.2-sol' })
  assert((await reply('Normal mode')).planSize > 5000)
})

test('a failed verification prevents reduced review effort despite a routine report', async t => {
  const fail = { name: 'bash', args: { command: 'exit 1' } }
  const done = { name: handoff.name, args: { complete: true, report: 'Verified', evidence } }
  const rpc = session(t, [handoff, fail, done])
  await rpc('set_model', { provider: 'orchestrator', modelId: 'astra-astra' })
  await rpc('set_thinking_level', { level: 'medium' })
  const messages = await rpc('prompt', { message: 'Inspect the value' })
  assert.equal(JSON.parse(messages.at(-1).content[0].text).effort, 'xhigh')
})

test('an explicit red expectation covers one assertion run and not a regression', async t => {
  const write = n => ({ name: 'write', args: { path: 'sample.test.js', content: `require('node:assert').equal(${n}, 0)` } })
  const tests = { name: 'bash', args: { command: 'node --test' } }
  const rpc = session(t, [{ name: handoff.name, args: { report: 'Test first', expectRed: true } }, write(1), tests, write(2), tests])
  await rpc('set_model', { provider: 'orchestrator', modelId: 'astra-luna' })
  await rpc('prompt', { message: 'Test first' })
  const { last } = await rpc('prompt', { message: '/orchestrator-stats json' })
  assert.deepEqual(last.failureKinds, { expectedTestFailure: 1, testFailure: 1 })
  assert.equal(last.executionErrors, 2)
})

test('failed verification can run again after an executor correction', async t => {
  const write = content => ({ name: 'write', args: { path: 'sample.test.js', content } })
  const tests = { name: 'bash', args: { command: 'node --test' } }
  const rpc = session(t, [handoff, write('throw Error("fixture")'), tests, write('1 + 1'), tests])
  await rpc('set_model', { provider: 'orchestrator', modelId: 'astra-luna' })
  const messages = await rpc('prompt', { message: 'Correct the test and verify again' })
  const runs = messages.filter(m => m.toolName === 'bash')
  assert.deepEqual(runs.map(m => m.isError), [true, false])
  const { last } = await rpc('prompt', { message: '/orchestrator-stats json' })
  assert.equal(last.executionErrors, 1)
  assert.equal(last.denials, 0)
})

test('successful checks can be reused after documentation edits but go stale after source changes', async t => {
  const tests = { name: 'bash', args: { command: 'node --test' } }
  const docs = { name: 'write', args: { path: 'README.md', content: 'Notes' } }
  const edit = { name: 'edit', args: { path: 'sample.js', edits: [
    { oldText: 'value = 1', newText: 'value = 2' },
  ] } }
  const done = { name: handoff.name, args: { complete: true, report: 'Changed value', evidence } }
  const rpc = session(t, [handoff, tests, docs, edit, done])
  await rpc('set_model', { provider: 'orchestrator', modelId: 'astra-astra' })
  const messages = await rpc('prompt', { message: 'Apply the change' })
  const results = messages.filter(m => m.role === 'toolResult')
  assert(results.every(m => !m.isError))
  const output = results.map(m => m.content.map(c => c.text).join(' '))
  assert.match(output[2], /node --test.*reuse/i)
  assert.match(output[3], /node --test.*stale/i)
  assert.match(output[4], /node --test.*stale/i)
  assert.match(output[4], /sample.js/)
  assert.match(output[4], /-.*value = 1/)
  assert.match(output[4], /\+.*value = 2/)
  assert.match(output[4], /README.md/)
  assert.match(JSON.parse(messages.at(-1).content[0].text).system, /diff/i)
})

test('review reports shell-side changes as stale, and rerunning refreshes evidence', async t => {
  const tests = { name: 'bash', args: { command: 'node --test' } }
  const change = { name: 'bash', args: { command: 'printf changed > sample.js' } }
  const done = { name: handoff.name, args: { complete: true, report: 'Complete', evidence } }
  for (const rerun of [false, true]) {
    const rpc = session(t, [handoff, tests, change, ...(rerun ? [tests] : []), done])
    await rpc('set_model', { provider: 'orchestrator', modelId: 'astra-astra' })
    const messages = await rpc('prompt', { message: 'Update sample' })
    const review = messages.filter(m => m.role === 'toolResult').at(-1)
    assert.match(review.content[0].text, rerun ? /node --test.*reuse/i : /node --test.*stale/i)
    assert.match(review.content[0].text, /sample.js/)
  }
})

test('stale checks cancel the shortcut and plain completion still includes review evidence', async t => {
  const tests = { name: 'bash', args: { command: 'node --test' } }
  const write = { name: 'write', args: { path: 'sample.js', content: 'export const value = 2' } }
  const rpc = session(t, [routine, tests, write, check, null, null])
  await rpc('set_model', { provider: 'orchestrator', modelId: 'astra-luna' })
  const messages = await rpc('prompt', { message: 'Small change' })
  const replies = messages.filter(m => m.role === 'assistant').map(m => JSON.parse(m.content[0].text))
  assert.match(replies.at(-1).system, /You are the reviewer/)
  assert(replies.at(-1).user.some(text => /node --test.*stale/.test(text)))
})

test('shell-side edits invalidate fast-path verification before finishing', async t => {
  const tests = { name: 'bash', args: { command: 'node --test' } }
  const change = { name: 'bash', args: { command: 'printf changed > sample.js' } }
  const rpc = session(t, [routine, tests, change, null, null])
  await rpc('set_model', { provider: 'orchestrator', modelId: 'astra-luna' })
  const messages = await rpc('prompt', { message: 'Small change' })
  assert.match(JSON.parse(messages.at(-1).content[0].text).system, /You are the reviewer/)
})

test('direct execution without a tool result restores reviewer instructions', async t => {
  const rpc = session(t, [null, null])
  await rpc('set_model', { provider: 'orchestrator', modelId: 'astra-luna' })
  const messages = await rpc('prompt', { message: 'Run npm test' })
  assert.match(JSON.parse(messages.at(-1).content[0].text).system, /You are the reviewer/)
})

test('stats capture usage, role timing, blocks and cumulative pair/preset totals', async t => {
  const write = { name: 'write', args: { path: 'example.txt', content: 'fixture' } }
  const rpc = session(t, [write, handoff, null, null, null, null])
  await rpc('set_model', { provider: 'orchestrator', modelId: 'astra-astra' })
  await rpc('set_thinking_level', { level: 'medium' })
  const stats = () => rpc('prompt', { message: '/orchestrator-stats json' })
  await rpc('prompt', { message: 'Work' })
  const { last } = await stats()
  assert.equal(last.calls, 4)
  assert.equal(last.handoffs, 1)
  assert.equal(last.blocked, 0)
  assert.equal(last.failures, 0)
  assert.equal(last.denials, 0)
  assert.equal(last.executionErrors, 0)
  assert(last.toolCounts.write >= 1)
  assert.equal(last.modelCounts['chatgpt/gpt-6.10-astra'], last.calls)
  assert.equal(last.cacheHitRate, 0.75)
  assert.equal(last.reasoning, 4)
  assert(last.durationMs > 0)
  assert.deepEqual(Object.values(last.phases).map(p => p.calls), [2, 1, 1])
  assert(Object.values(last.phases).every(p => p.durationMs >= 0))
  await rpc('prompt', { message: 'Second request' })
  await rpc('set_thinking_level', { level: 'low' })
  await rpc('prompt', { message: 'Third request' })
  const { totals } = await stats()
  assert.equal(totals['astra-astra/medium'].requests, 2)
  assert.equal(totals['astra-astra/medium'].calls, 5)
  assert.equal(totals['astra-astra/low'].calls, 1)
})

test('questions stay on the high-effort planner', async t => {
  const { routes } = await run(t, 'sol-luna', [], 'high')
  assert.deepEqual(routes, ['sol'])
})

test('all shared effort levels reach planner, executor and reviewer for every pair', async t => {
  const levels = ['low', 'medium', 'high', 'xhigh', 'max']
  for (const modelId of ['astra-luna', 'sol-luna', 'astra-sol']) {
    for (const effort of levels) {
      const { routes } = await run(t, modelId, [handoff], effort)
      assert.deepEqual(routes, [modelId.split('-')[0], modelId.split('-')[1], modelId.split('-')[0]])
    }
  }
})

const handoff = { name: 'orchestrator_handoff', args: { report: 'Implement the plan and run checks' } }

for (const pair of ['astra-luna', 'sol-luna', 'astra-sol']) {
  test(pair + ' runs the executor and returns to the planner for review', async t => {
    const [planner, executor] = pair.split('-')
    const { routes, messages } = await run(t, pair, [handoff])
    assert.deepEqual(routes, [planner, executor, planner])
    const plan = messages.find(m => m.role === 'assistant')
    assert(JSON.parse(plan.content[0].text).tools.includes(handoff.name))
    assert.equal(messages.find(m => m.role === 'toolResult').isError, false)
  })
}

test('planner can inspect and use write tools; reviewer remains read-only', async t => {
  const bash = { name: 'bash', args: { command: 'printf inspected' } }
  const code = { name: 'codemode', args: { code: "text(await tools.bash({ command: 'printf inspected' }))" } }
  const { messages } = await run(t, 'astra-luna', [bash, code, handoff, null, bash, code], 'medium')
  const inspections = messages.filter(m => m.role === 'toolResult' && ['bash', 'codemode'].includes(m.toolName))
  assert.equal(inspections.length, 4)
  for (const result of inspections) {
    assert.match(result.content.map(c => c.text).join(' '), /inspected/)
    assert.equal(result.isError, false)
  }
  const replies = messages.filter(m => m.role === 'assistant').map(m => JSON.parse(m.content[0].text))
  assert(replies[0].tools.includes('write'))
  const reviewer = replies.find(reply => /You are the reviewer/.test(reply.system))
  assert(reviewer)
  for (const name of ['edit', 'write']) assert.equal(reviewer.tools.includes(name), false)
})

test('planner can write through Codemode while reviewer write access remains unavailable', async t => {
  const write = { name: 'codemode', args: { code: "await tools.write({ path: 'example.txt', content: 'fixture' })" } }
  const { messages } = await run(t, 'astra-luna', [write, handoff, null, write])
  const results = messages.filter(m => m.role === 'toolResult' && m.toolName === 'codemode')
  assert.equal(results.length, 2)
  assert.equal(results[0].isError, false)
  assert.equal(results[1].isError, true)
})

test('reviewer cannot use Bash for Git mutations or compound shell commands', async t => {
  const commands = ['git push origin main', 'printf inspected; printf done']
  const rpc = session(t, [handoff, { name: handoff.name, args: { complete: true, report: 'Done', evidence } },
    ...commands.map(command => ({ name: 'bash', args: { command } }))])
  await rpc('set_model', { provider: 'orchestrator', modelId: 'astra-luna' })
  const messages = await rpc('prompt', { message: 'Inspect this change' })
  const results = messages.filter(m => m.toolName === 'bash')
  assert.equal(results.length, commands.length)
  for (const result of results) {
    assert.equal(result.isError, true)
    assert.match(result.content.map(c => c.text).join(' '), /read-only inspection/i)
  }
})

test('planner Context Mode execution is not denied by the plugin', async t => {
  const rpc = session(t, [{ name: 'ctx_execute', args: { code: 'pwd' } }])
  await rpc('set_model', { provider: 'orchestrator', modelId: 'astra-luna' })
  await rpc('set_thinking_level', { level: 'medium' })
  const messages = await rpc('prompt', { message: 'Inspect this task' })
  const { last } = await rpc('prompt', { message: '/orchestrator-stats json' })
  assert.equal(last.denials, 0)
  assert.equal(last.executionErrors, 0)
  assert.equal(JSON.parse(messages.at(-1).content[0].text).effort, 'medium')
})

test('planner execution errors pass through to host tools and recovery', async t => {
  const denied = { name: 'bash', args: { command: 'git push origin main' } }
  const read = { name: 'read', args: { path: 'execution-mode.json' } }
  const rpc = session(t, [denied, read, null])
  await rpc('set_model', { provider: 'orchestrator', modelId: 'astra-astra' })
  await rpc('set_thinking_level', { level: 'medium' })
  const messages = await rpc('prompt', { message: 'Inspect the value' })
  const replies = messages.filter(m => m.role === 'assistant').map(m => JSON.parse(m.content[0].text))
  assert.equal(messages.find(m => m.toolName === 'bash').isError, true)
  assert.equal(replies[1].effort, 'max')
  const { last } = await rpc('prompt', { message: '/orchestrator-stats json' })
  assert(last.executionErrors >= 1)
  assert.equal(last.denials, 0)
})

test('RTK rewrites remain compatible with read-only review classification', async t => {
  const commands = ['rtk ls -la /tmp', 'rtk git -C /tmp status --short', 'rtk rg -n "foo|bar" -- index.js',
    'rg -in "gemini orchestrator|gemini-orchestrator" README.md docs/', 'rtk rg -niF foo', 'grep -in foo README.md']
  const rpc = session(t, [handoff, { name: handoff.name, args: { complete: true, report: 'Done', evidence } },
    ...commands.map(command => ({ name: 'bash', args: { command } }))])
  await rpc('set_model', { provider: 'orchestrator', modelId: 'astra-luna' })
  const results = (await rpc('prompt', { message: 'Inspect the repository' })).filter(m => m.toolName === 'bash')
  assert.equal(results.length, commands.length)
  results.forEach((result, i) => assert.equal(result.details?.readOnlyInspection, true, commands[i]))
})

test('inspection classification still recognizes safe Git commands', async t => {
  for (const command of ['git status --short', 'git diff --stat', 'git log --oneline -5',
    'git rev-parse --show-toplevel', 'git rev-list --count HEAD', 'git ls-files --cached -- README.md',
    'rg -n "function readOnlyBash" index.js', 'rg -n "foo|bar" -- index.js', 'ls', 'ls -la /tmp', 'git -C /tmp status --short']) {
    const rpc = session(t, [{ name: 'bash', args: { command } }])
    await rpc('set_model', { provider: 'orchestrator', modelId: 'astra-luna' })
    const messages = await rpc('prompt', { message: 'Inspect the repository' })
    const result = messages.find(m => m.toolName === 'bash')
    assert.doesNotMatch(result.content.map(c => c.text).join(' '), /Bash is read-only inspection/)
    assert.equal(result.details.readOnlyInspection, true, command)
  }
})

test('reviewer cannot use Bash mutations or direct edit tools', async t => {
  const complete = { name: handoff.name, args: { report: 'Done', complete: true,
    evidence: { changes: [], acceptanceCriteria: ['Inspect'], verification: ['Checked'], unverified: [], risks: [], blockers: [] } } }
  const bash = { name: 'bash', args: { command: 'git push origin main' } }
  const write = { name: 'write', args: { path: 'reviewer.txt', content: 'must not write' } }
  const rpc = session(t, [handoff, complete, bash, write])
  await rpc('set_model', { provider: 'orchestrator', modelId: 'astra-luna' })
  const messages = await rpc('prompt', { message: 'Inspect this change' })
  const result = messages.find(m => m.toolName === 'bash')
  const writeResult = messages.find(m => m.toolName === 'write')
  assert.equal(result.isError, true)
  assert.match(result.content.map(c => c.text).join(' '), /read-only inspection/i)
  assert.equal(writeResult.isError, true)
  assert.match(writeResult.content.map(c => c.text).join(' '), /read-only inspection tools/i)
})

test('repeated host-tool failures still stop planner retries', async t => {
  const forbidden = { name: 'bash', args: { command: 'git push origin main' } }
  const rpc = session(t, [forbidden, forbidden, forbidden])
  await rpc('set_model', { provider: 'orchestrator', modelId: 'astra-luna' })
  const messages = await rpc('prompt', { message: 'Inspect this task' })
  const errors = messages.filter(m => m.role === 'toolResult' && m.isError)
  assert.equal(errors.length, 2)
  assert.match(errors[1].content.map(c => c.text).join(' '), /Repeated failed tool call/)
  assert.equal(messages.filter(m => m.role === 'toolResult').length, 2)
  const { last } = await rpc('prompt', { message: '/orchestrator-stats json' })
  assert.equal(last.executionErrors, 1)
  assert.equal(last.denials, 1)
})

test('planner still permits simple Bash inspection', async t => {
  const rpc = session(t, [check])
  await rpc('set_model', { provider: 'orchestrator', modelId: 'astra-luna' })
  const messages = await rpc('prompt', { message: 'Inspect the value' })
  assert.equal(messages.find(m => m.toolName === 'bash').isError, false)
})

test('planner Codemode can invoke compound Bash commands', async t => {
  const nested = { name: 'codemode', args: { code: "text(await tools.bash({ command: 'printf first; printf second' }))" } }
  const { messages } = await run(t, 'astra-luna', [nested])
  const result = messages.find(m => m.toolName === 'codemode')
  assert.equal(result.details.calls[0].status, 'ok')
})

test('planner writes are no longer blocked by planner-only restrictions', async t => {
  const write = { name: 'write', args: { path: 'example.txt', content: 'fixture' } }
  const { messages } = await run(t, 'astra-luna', [write, handoff, write])
  const results = messages.filter(m => m.role === 'toolResult' && m.toolName === 'write')
  assert.deepEqual(results.map(m => m.isError), [false, false])
})

test('planner may dispatch an editing worker when useful', async t => {
  const dispatch = { name: 'orchestrator_parallel', args: { tasks: [
    { name: 'change', task: 'Make a small scoped change', files: ['example.txt'], deliverable: 'Updated example' },
  ] } }
  const { messages } = await run(t, 'astra-luna', [dispatch])
  const result = messages.find(m => m.role === 'toolResult' && m.toolName === dispatch.name)
  assert.equal(result.isError, false)
  const worker = JSON.parse(result.content[0].text.split('\n')[1])
  assert(worker.tools.includes('edit'))
})

test('a planner that repeats the same failed call stops with explicit feedback', async t => {
  const fail = { name: 'read', args: { path: 'missing.txt' } }
  const rpc = session(t, [fail, fail, fail])
  await rpc('set_model', { provider: 'orchestrator', modelId: 'astra-luna' })
  const messages = await rpc('prompt', { message: 'Inspect this task' })
  const errors = messages.filter(m => m.role === 'toolResult' && m.isError)
  assert.equal(errors.length, 2)
  assert.match(errors[1].content.map(c => c.text).join(' '), /Repeated failed tool call/)
  assert.equal(messages.filter(m => m.role === 'toolResult').length, 2)
  assert.equal(messages.filter(m => m.role === 'assistant').at(-1).stopReason, 'aborted')
  const { last } = await rpc('prompt', { message: '/orchestrator-stats json' })
  assert.equal(last.executionErrors, 1, 'blocked retries never executed')
  assert.equal(last.denials, 1)
})

test('repeated failed tool calls are stopped and return control to planning', async t => {
  const fail = { name: 'read', args: { path: 'missing.txt' } }
  const { routes, messages } = await run(t, 'astra-luna', [handoff, fail, fail, handoff])
  assert.deepEqual(routes, ['astra', 'luna', 'luna', 'astra', 'luna', 'astra'])
  const toolErrors = messages.filter(m => m.role === 'toolResult' && m.isError)
  assert.equal(toolErrors.length, 2)
  assert.match(toolErrors[1].content.map(c => c.text).join(' '), /Repeated failed tool call/)
})

test('Auto mode exposes worker dispatch for simple requests too', async t => {
  const dispatch = { name: 'orchestrator_parallel', args: { tasks: [
    { name: 'one', task: 'Inspect one', readOnly: true },
    { name: 'two', task: 'Inspect two', readOnly: true },
  ] } }
  const rpc = session(t, [dispatch, null, null])
  await rpc('set_model', { provider: 'orchestrator', modelId: 'astra-luna' })
  const simple = await rpc('prompt', { message: 'Check git status' })
  const tools = messages => JSON.parse(messages.find(m => m.role === 'assistant').content[0].text).tools
  assert(tools(simple).includes(dispatch.name))
  const { last } = await rpc('prompt', { message: '/orchestrator-stats json' })
  assert.equal(last.workerCalls, 2)
  assert.equal(last.executionErrors, 0)
  assert(tools(await rpc('prompt', { message: 'Review the migration and its independent clients' })).includes(dispatch.name))
})

test('Sequential mode hides parallel dispatch while preserving the planner/executor pair', async t => {
  const { messages } = await run(t, 'astra-luna', [], 'high', 'sequential')
  const output = JSON.parse(messages.find(m => m.role === 'assistant').content[0].text)
  assert(!output.tools.includes('orchestrator_parallel'))
  assert.match(output.system, /Execution mode is sequential/)
})

test('the mode command changes runtime mode without changing the virtual model', async t => {
  const rpc = session(t, [null])
  await rpc('set_model', { provider: 'orchestrator', modelId: 'astra-luna' })
  assert.deepEqual(await rpc('prompt', { message: '/orchestrator-mode sequential' }), { handled: true })
  const messages = await rpc('prompt', { message: 'Use sequential execution' })
  const output = JSON.parse(messages.find(m => m.role === 'assistant').content[0].text)
  assert.match(output.system, /Execution mode is sequential/)
  assert.equal((await rpc('get_state')).model.id, 'astra-luna')
})

test('Parallel mode exposes the five-worker tool without changing the planner/executor route', async t => {
  const { routes, messages } = await run(t, 'astra-luna', [], 'high', 'parallel')
  const output = JSON.parse(messages.find(m => m.role === 'assistant').content[0].text)
  assert(output.tools.includes('orchestrator_parallel'))
  assert.match(output.system, /maximum of 5 fresh workers/)
  assert.match(output.system, /only for substantial, independent tasks/)
  assert.match(output.system, /avoid routine latency/)
  assert.deepEqual(routes, ['astra'])
})

test('parallel review workers use independent read-only contexts with the pinned executor and effort', async t => {
  const dispatch = { name: 'orchestrator_parallel', args: { tasks: [
    { name: 'standards', task: 'Review coding standards', readOnly: true },
    { name: 'spec', task: 'Review specification', readOnly: true },
  ] } }
  const { messages } = await run(t, 'astra-luna', [dispatch, null], 'xhigh', 'parallel')
  const result = messages.find(m => m.role === 'toolResult' && m.toolName === 'orchestrator_parallel')
  const output = result.content.map(c => c.text).join(' ')
  assert.equal(result.isError, false)
  const workers = output.split('\n\n')
  assert.equal(workers.length, 2)
  for (const [index, worker] of workers.entries()) {
    const splitAt = worker.indexOf('\n')
    const payload = JSON.parse(worker.slice(splitAt + 1))
    assert.equal(payload.model, 'chatgpt/gpt-6-luna')
    assert.equal(payload.effort, 'xhigh')
    assert.match(payload.system, /stop immediately and report the blocked step, evidence, changes made, and decision needed/)
    assert.match(payload.system, /Do not retry, make fixes, work around it, or roll back/)
    assert.deepEqual(payload.user, [index === 0 ? 'Review coding standards' : 'Review specification'])
    assert(payload.tools.includes('read'))
    assert(payload.tools.every(name => ['read', 'grep', 'find', 'ls'].includes(name)))
  }
})

test('execution workers have bounded autonomy and report verification', async t => {
  const dispatch = { name: 'orchestrator_parallel', args: { tasks: [{ name: 'change', task: 'Implement within scope' }] } }
  const { messages } = await run(t, 'astra-luna', [handoff, dispatch])
  const result = messages.find(m => m.role === 'toolResult' && m.toolName === dispatch.name)
  const worker = JSON.parse(result.content[0].text.split('\n')[1])
  assert.match(worker.system, /routine implementation/)
  assert.match(worker.system, /verification/)
  assert.match(worker.system, /Do not delegate/)
  assert(worker.tools.includes('edit'))
})

test('parallel tasks share bounded facts and see only their own files and deliverables', async t => {
  const dispatch = { name: 'orchestrator_parallel', args: {
    sharedContext: 'Reuse the existing parser. No dependency changes.',
    tasks: [
      { name: 'first', task: 'Implement', files: ['one.js'], deliverable: 'parser test' },
      { name: 'second', task: 'Document', files: ['two.md'], deliverable: 'usage example' },
    ],
  } }
  const rpc = session(t, [handoff, dispatch, null, null])
  await rpc('set_model', { provider: 'orchestrator', modelId: 'astra-luna' })
  const messages = await rpc('prompt', { message: 'Two changes' })
  const result = messages.find(m => m.toolName === dispatch.name)
  const replies = result.content[0].text.split('\n').filter(line => line.startsWith('{')).map(JSON.parse)
  assert.equal(replies.length, 2)
  for (const [i, reply] of replies.entries()) {
    const own = dispatch.args.tasks[i]
    assert(reply.user[0].includes(dispatch.args.sharedContext))
    assert(reply.user[0].includes(own.files[0]) && reply.user[0].includes(own.deliverable))
    assert(!reply.user[0].includes(dispatch.args.tasks[1 - i].files[0]))
  }
  const { last } = await rpc('prompt', { message: '/orchestrator-stats json' })
  assert.equal(last.workerCalls, 2)
  assert.equal(last.calls, 6)
})

test('parallel editing rejects overlapping file ownership before workers start', async t => {
  const dispatch = { name: 'orchestrator_parallel', args: { tasks: [
    { name: 'one', task: 'Implement', files: ['src/one.js'] },
    { name: 'two', task: 'Document', files: ['./src/one.js'] },
  ] } }
  const { messages } = await run(t, 'astra-luna', [handoff, dispatch])
  const result = messages.find(m => m.toolName === dispatch.name)
  assert.equal(result.isError, true)
  assert.match(result.content[0].text, /disjoint/)
})

test('planner can dispatch an editing parallel task', async t => {
  const dispatch = { name: 'orchestrator_parallel', args: { tasks: [{ name: 'change', task: 'Edit a file' }] } }
  const { messages } = await run(t, 'astra-luna', [dispatch], 'high', 'parallel')
  const result = messages.find(m => m.role === 'toolResult' && m.toolName === 'orchestrator_parallel')
  assert.equal(result.isError, false)
})

const plans = count => Array.from({ length: count }, (_, i) => ({
  name: handoff.name, args: { report: 'Approach ' + i },
}))

test('stalled execution rejects recycled plans but accepts a new approach', async t => {
  const blocked = { name: handoff.name, args: { report: 'Missing prerequisite' } }
  const duplicate = { name: handoff.name, args: { report: '  Implement the plan   and run checks. ' } }
  const revised = { name: handoff.name, args: { report: 'Use the supported alternate API' } }
  const { messages } = await run(t, 'astra-luna', [handoff, blocked, handoff, blocked, duplicate, revised])
  const results = messages.filter(m => m.role === 'toolResult')
  assert.deepEqual(results.map(r => r.isError), [false, false, false, false, true, false])
  assert.match(results[4].content[0].text, /different approach/)
})

test('equivalent errors across attempts prompt a strategy change', async t => {
  const fail = { name: 'read', args: { path: 'missing.txt' } }
  const { messages } = await run(t, 'astra-luna', [handoff, fail, handoff, handoff, fail, handoff])
  const last = JSON.parse(messages.at(-1).content[0].text)
  assert.match(last.system, /different approach/)
})

test('execution attempts are unlimited by default', async t => {
  const rpc = session(t, plans(8))
  await rpc('set_model', { provider: 'orchestrator', modelId: 'sol-luna' })
  const messages = await rpc('prompt', { message: 'Keep handing off' })
  const routes = messages.filter(m => m.role === 'assistant').map(m => m.model.split('-').at(-1))
  assert.deepEqual(routes, ['sol', 'luna', 'sol', 'luna', 'sol', 'luna', 'sol', 'luna', 'sol'])
  assert.equal(messages.filter(m => m.role === 'toolResult' && m.isError).length, 0)
})

test('the environment variable configures the maximum execution attempts', async t => {
  const rpc = session(t, plans(7), 'auto', 3)
  await rpc('set_model', { provider: 'orchestrator', modelId: 'sol-luna' })
  const messages = await rpc('prompt', { message: 'Stop at three attempts' })
  const routes = messages.filter(m => m.role === 'assistant').map(m => m.model.split('-').at(-1))
  assert.deepEqual(routes, ['sol', 'luna', 'sol', 'luna', 'sol', 'luna', 'sol', 'sol'])
  const blocked = messages.filter(m => m.role === 'toolResult').at(-1)
  assert.equal(blocked.isError, true)
  assert.match(blocked.content.map(c => c.text).join(' '), /Execution limit reached/)
})

test('the limit command configures a cap, ignores invalid input, and resets attempts for new requests', async t => {
  const rpc = session(t, [handoff, handoff, handoff, null, handoff])
  await rpc('set_model', { provider: 'orchestrator', modelId: 'sol-luna' })
  assert.deepEqual(await rpc('prompt', { message: '/orchestrator-limit 1' }), { handled: true })
  for (const invalid of ['0', '-2', '1.5', 'invalid']) {
    assert.deepEqual(await rpc('prompt', { message: '/orchestrator-limit ' + invalid }), { handled: true })
  }
  const first = await rpc('prompt', { message: 'Reach the configured limit' })
  const firstResults = first.filter(m => m.role === 'toolResult')
  assert.deepEqual(firstResults.map(m => m.isError), [false, false, true])
  assert.match(firstResults.at(-1).content.map(c => c.text).join(' '), /Execution limit reached/)
  const second = await rpc('prompt', { message: 'Start a new request' })
  assert.deepEqual(second.filter(m => m.role === 'toolResult').map(m => m.isError), [false])
})

test('the limit command can remove the current cap', async t => {
  const rpc = session(t, plans(8))
  await rpc('set_model', { provider: 'orchestrator', modelId: 'sol-luna' })
  assert.deepEqual(await rpc('prompt', { message: '/orchestrator-limit 1' }), { handled: true })
  assert.deepEqual(await rpc('prompt', { message: '/orchestrator-limit unlimited' }), { handled: true })
  const messages = await rpc('prompt', { message: 'Continue without a cap' })
  assert.equal(messages.filter(m => m.role === 'toolResult' && m.isError).length, 0)
  assert.equal(messages.filter(m => m.role === 'toolResult').length, 8)
})

test('switching back to a normal model restores its tools and hides handoff', async t => {
  const write = { name: 'write', args: { path: 'example.txt', content: 'fixture' } }
  const rpc = session(t, [null, write])
  await rpc('set_model', { provider: 'orchestrator', modelId: 'astra-luna' })
  await rpc('prompt', { message: 'A question' })
  await rpc('set_model', { provider: 'litellm', modelId: 'chatgpt/gpt-6.2-sol' })
  const messages = await rpc('prompt', { message: 'A regular request' })
  const reply = messages.find(m => m.role === 'assistant')
  assert(!JSON.parse(reply.content[0].text).tools.includes(handoff.name))
  assert.equal(messages.find(m => m.role === 'toolResult').isError, false)
})
