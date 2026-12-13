import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { createInterface } from 'node:readline'

function session(t, script = [], mode = 'auto', maxAttempts) {
  const home = mkdtempSync(join(tmpdir(), 'orchestrator-test-'))
  const modeFile = join(home, 'execution-mode.json')
  writeFileSync(modeFile, JSON.stringify({ mode }))
  const child = spawn('pi', ['--mode', 'rpc', '--no-session', '-ne', '-e', resolve('index.js'), '-e', resolve('test/models.js')], {
    cwd: home, timeout: 20000, stdio: ['pipe', 'pipe', 'inherit'],
    env: { SCRIPT: JSON.stringify(script), PATH: process.env.PATH, HOME: home, PI_CODING_AGENT_DIR: join(home, 'agent'), PI_ORCHESTRATOR_MODE_FILE: modeFile, PI_SKIP_VERSION_CHECK: '1', ...(maxAttempts === undefined ? {} : { PI_ORCHESTRATOR_MAX_ATTEMPTS: String(maxAttempts) }) },
  })
  t.after(() => child.stdin.end())
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]()
  const messages = []
  return async (type, params = {}) => {
    child.stdin.write(JSON.stringify({ type, ...params }) + '\n')
    while (true) {
      const line = await lines.next()
      assert(!line.done, 'Pi exited before replying to ' + type)
      const event = JSON.parse(line.value)
      if (event.type === 'message_end') messages.push(event.message)
      if (type === 'prompt') {
        if (event.type === 'agent_settled') return messages.splice(0)
        if (event.command === 'prompt' && event.success && event.data?.disposition === 'handled') return { handled: true }
        if (event.success === true) continue
      }
      if (event.command !== type) continue
      assert(event.success, event.error)
      return event.data
    }
  }
}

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

async function run(t, modelId, script, effort = 'high', mode = 'auto') {
  const rpc = session(t, script, mode)
  await rpc('set_model', { provider: 'orchestrator', modelId })
  await rpc('set_thinking_level', { level: effort })
  const messages = await rpc('prompt', { message: 'Test task' })
  assert.equal((await rpc('get_state')).model.id, modelId)
  const replies = messages.filter(m => m.role === 'assistant')
  for (const m of replies) {
    assert(!m.errorMessage, m.errorMessage)
    assert.equal(JSON.parse(m.content[0].text).effort, effort)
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

test('planner and reviewer speak to the user without exposing internal handoffs', async t => {
  const { messages } = await run(t, 'astra-luna', [handoff])
  for (const reply of messages.filter(m => m.role === 'assistant')) {
    const output = JSON.parse(reply.content[0].text)
    assert.match(output.system, /Speak as one assistant/)
    assert.match(output.system, /announce handoffs, internal roles/)
    const prompt = output.system.replace(/\s+/g, ' ')
    assert.match(prompt, /exact files or symbols in scope and explicit non-goals/)
    assert.match(prompt, /ordered changes and strategy; constraints; checks with expected outcomes/)
    assert.match(prompt, /Follow it in order and within its stated scope; do not redesign/)
    assert.match(prompt, /Pass the relevant plan constraints and stop conditions to each worker/)
    assert.match(prompt, /At the first unexpected error.*stop before further writes, retries, workarounds, or rollback/)
    assert.match(prompt, /Call orchestrator_handoff alone with the blocked step.*wait for a revised plan/)
  }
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

test('planner cannot write even if it attempts a tool call', async t => {
  const write = { name: 'write', args: { path: 'example.txt', content: 'fixture' } }
  const { messages } = await run(t, 'astra-luna', [write, handoff, write])
  const results = messages.filter(m => m.role === 'toolResult' && m.toolName === 'write')
  assert.deepEqual(results.map(m => m.isError), [true, false])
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
})

test('repeated failed tool calls are stopped and return control to planning', async t => {
  const fail = { name: 'read', args: { path: 'missing.txt' } }
  const { routes, messages } = await run(t, 'astra-luna', [handoff, fail, fail, handoff])
  assert.deepEqual(routes, ['astra', 'luna', 'luna', 'astra', 'luna', 'astra'])
  const toolErrors = messages.filter(m => m.role === 'toolResult' && m.isError)
  assert.equal(toolErrors.length, 2)
  assert.match(toolErrors[1].content.map(c => c.text).join(' '), /Repeated failed tool call/)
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

test('planner can only dispatch read-only parallel tasks', async t => {
  const dispatch = { name: 'orchestrator_parallel', args: { tasks: [{ name: 'change', task: 'Edit a file', readOnly: false }] } }
  const { messages } = await run(t, 'astra-luna', [dispatch], 'high', 'parallel')
  const result = messages.find(m => m.role === 'toolResult' && m.toolName === 'orchestrator_parallel')
  assert.equal(result.isError, true)
  assert.match(result.content.map(c => c.text).join(' '), /planner may dispatch read-only/)
})

test('execution attempts are unlimited by default', async t => {
  const rpc = session(t, Array(8).fill(handoff))
  await rpc('set_model', { provider: 'orchestrator', modelId: 'sol-luna' })
  const messages = await rpc('prompt', { message: 'Keep handing off' })
  const routes = messages.filter(m => m.role === 'assistant').map(m => m.model.split('-').at(-1))
  assert.deepEqual(routes, ['sol', 'luna', 'sol', 'luna', 'sol', 'luna', 'sol', 'luna', 'sol'])
  assert.equal(messages.filter(m => m.role === 'toolResult' && m.isError).length, 0)
})

test('the environment variable configures the maximum execution attempts', async t => {
  const rpc = session(t, Array(7).fill(handoff), 'auto', 3)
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
  const rpc = session(t, Array(8).fill(handoff))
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
