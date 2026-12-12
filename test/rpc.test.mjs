import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { createInterface } from 'node:readline'

function session(t, script = []) {
  const home = mkdtempSync(join(tmpdir(), 'orchestrator-test-'))
  const child = spawn('pi', ['--mode', 'rpc', '--no-session', '-ne', '-e', resolve('index.js'), '-e', resolve('test/models.js')], {
    cwd: home, timeout: 20000, stdio: ['pipe', 'pipe', 'inherit'],
    env: { SCRIPT: JSON.stringify(script), PATH: process.env.PATH, HOME: home, PI_CODING_AGENT_DIR: join(home, 'agent'), PI_SKIP_VERSION_CHECK: '1' },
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
        if (event.success === true) continue
      }
      if (event.command !== type) continue
      assert(event.success, event.error)
      return event.data
    }
  }
}

test('Paseo can list and select all three orchestrators via Pi RPC', async t => {
  const rpc = session(t)
  const provider = 'orchestrator'
  const { models } = await rpc('get_available_models')
  const ids = models.filter(m => m.provider === provider).map(m => m.id).sort()
  assert.deepEqual(ids, ['astra-luna', 'astra-sol', 'sol-luna'])
  for (const modelId of ids) {
    await rpc('set_model', { provider, modelId })
    const { model } = await rpc('get_state')
    assert.equal(model.provider, provider)
    assert.equal(model.id, modelId)
  }
})

async function run(t, modelId, script) {
  const rpc = session(t, script)
  await rpc('set_model', { provider: 'orchestrator', modelId })
  const messages = await rpc('prompt', { message: 'Test task' })
  assert.equal((await rpc('get_state')).model.id, modelId)
  const replies = messages.filter(m => m.role === 'assistant')
  for (const m of replies) {
    assert(!m.errorMessage, m.errorMessage)
    assert.equal(JSON.parse(m.content[0].text).effort, 'high')
  }
  return { messages, routes: replies.map(m => m.model.split('-').at(-1)) }
}

test('questions stay on the high-effort planner', async t => {
  const { routes } = await run(t, 'sol-luna', [])
  assert.deepEqual(routes, ['sol'])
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

test('two failed tool rounds return to planning, then a revised plan resumes execution', async t => {
  const fail = { name: 'read', args: { path: 'missing.txt' } }
  const { routes } = await run(t, 'astra-luna', [handoff, fail, fail, handoff])
  assert.deepEqual(routes, ['astra', 'luna', 'luna', 'astra', 'luna', 'astra'])
})

test('after three executor attempts the planner must finish or ask for help', async t => {
  const { routes, messages } = await run(t, 'sol-luna', Array(7).fill(handoff))
  assert.deepEqual(routes, ['sol', 'luna', 'sol', 'luna', 'sol', 'luna', 'sol', 'sol'])
  assert.equal(messages.filter(m => m.role === 'toolResult').at(-1).isError, true)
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
