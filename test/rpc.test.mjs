import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { createInterface } from 'node:readline'

const exitPlan = { name: 'exit_plan_mode', args: { plan: 'Implement the requested change and verify.' } }
const reviewPlan = { name: 'request_plan_review', args: { report: 'Hit a design question; need planner guidance.' } }
const check = { name: 'bash', args: { command: 'printf inspected' } }
const customPlanner = 'other/chatgpt/gpt-6.3-astra'
const customExecutor = 'litellm/chatgpt/gpt-6-luna'

function session(t, script = [], options = {}) {
  const home = options.home ?? mkdtempSync(join(tmpdir(), 'orchestrator-test-'))
  const child = spawn('pi', [
    '--mode', 'rpc', '--no-session', '--tools', '+codemode', '-ne',
    '-e', 'builtin:codemode', ...(options.beforeExtensions ?? []).flatMap(ext => ['-e', ext]), '-e', resolve('index.js'), '-e', resolve('test/models.js'),
  ], {
    cwd: home,
    timeout: 20000,
    stdio: ['pipe', 'pipe', 'inherit'],
    env: {
      EXTRA_PROVIDER: options.extra ? '1' : '',
      SCRIPT: JSON.stringify(script),
      PATH: process.env.PATH,
      HOME: home,
      PI_CODING_AGENT_DIR: join(home, 'agent'),
      PI_SKIP_VERSION_CHECK: '1',
      ...(options.maxAttempts === undefined ? {} : { PI_ORCHESTRATOR_MAX_ATTEMPTS: String(options.maxAttempts) }),
    },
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
        child.stdin.write(JSON.stringify({
          type: 'extension_ui_response',
          id: event.id,
          value,
          confirmed: value === true,
          cancelled: value == null,
        }) + '\n')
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

function assistantPayloads(messages) {
  return messages.filter(m => m.role === 'assistant').map(m => JSON.parse(m.content[0].text))
}

test('pure question stays on planner and does not invoke executor', async t => {
  const rpc = session(t, [null])
  await rpc('set_model', { provider: 'orchestrator', modelId: 'astra-luna' })
  const messages = await rpc('prompt', { message: 'Where are the order filters defined?' })
  const replies = messages.filter(m => m.role === 'assistant')
  assert.deepEqual(replies.map(m => m.model), ['chatgpt/gpt-6.10-astra'])
})

test('plan mode blocks edits unconditionally even on natural prompts without keywords and executor finishes directly', async t => {
  const home = mkdtempSync(join(tmpdir(), 'orchestrator-direct-'))
  const blockedWrite = { name: 'write', args: { path: 'out.txt', content: 'planner attempt' } }
  const blockedCodemodeWrite = { name: 'codemode', args: { code: "await tools.write({ path: 'out.txt', content: 'nested' })" } }
  const pipedBash = { name: 'bash', args: { command: 'printf "hi\\n" | wc -l' } }
  const ctxCheck = { name: 'ctx_execute', args: { code: 'pwd' } }
  const executorWrite = { name: 'write', args: { path: 'out.txt', content: 'executor wrote' } }
  const rpc = session(t, [blockedWrite, blockedCodemodeWrite, pipedBash, ctxCheck, exitPlan, executorWrite, { answer: 'Done.' }], { home })
  await rpc('set_model', { provider: 'orchestrator', modelId: 'astra-luna' })
  const messages = await rpc('prompt', { message: "Let's do the first 3 steps" })

  const results = messages.filter(m => m.role === 'toolResult')
  assert.equal(results[0].toolName, 'write')
  assert.equal(results[0].isError, true)
  assert.match(results[0].content[0].text, /plan mode/i)

  const codemodeResult = results.find(m => m.toolName === 'codemode')
  assert.equal(codemodeResult.isError, true)
  assert.equal(codemodeResult.details.calls[0].name, 'write')
  assert.equal(codemodeResult.details.calls[0].status, 'error')

  assert.equal(results.find(m => m.toolName === 'bash').isError, false)
  assert.equal(results.find(m => m.toolName === 'ctx_execute').isError, false)
  assert.equal(results.find(m => m.toolName === 'exit_plan_mode').isError, false)
  assert.equal(results.at(-1).toolName, 'write')
  assert.equal(results.at(-1).isError, false)
  assert.equal(readFileSync(join(home, 'out.txt'), 'utf8'), 'executor wrote')

  const replies = messages.filter(m => m.role === 'assistant')
  assert.deepEqual(replies.slice(0, 5).map(m => m.model), Array(5).fill('chatgpt/gpt-6.10-astra'))
  assert.deepEqual(replies.slice(5).map(m => m.model), Array(2).fill('chatgpt/gpt-6-luna'))

  const { last } = await rpc('prompt', { message: '/orchestrator-stats json' })
  assert.equal(last.blocked, 2)
  assert.equal(last.failures, 0, 'policy denials in plan mode and nested codemode must not count as failures')
  assert.equal(last.handoffs, 1)
})

test('multi-turn clarification followed by natural approval still gates planner and delegates to executor', async t => {
  const blockedEdit = { name: 'write', args: { path: 'a.txt', content: 'no' } }
  const executorWrite = { name: 'write', args: { path: 'a.txt', content: 'yes' } }
  const rpc = session(t, [
    { answer: 'Should I also cover empty results?' },
    blockedEdit,
    exitPlan,
    executorWrite,
    { answer: 'Implemented.' },
  ])
  await rpc('set_model', { provider: 'orchestrator', modelId: 'astra-luna' })
  await rpc('prompt', { message: 'Add CSV export to the orders page.' })
  const messages = await rpc('prompt', { message: 'Go ahead' })
  const writes = messages.filter(m => m.toolName === 'write')
  assert.deepEqual(writes.map(w => w.isError), [true, false])
  assert.equal(messages.filter(m => m.role === 'assistant').at(-1).model, 'chatgpt/gpt-6-luna')
})

test('executor hand-back via request_plan_review returns to planner and can resume or conclude', async t => {
  const rpc = session(t, [exitPlan, reviewPlan, exitPlan, { answer: 'Completed after replan.' }])
  await rpc('set_model', { provider: 'orchestrator', modelId: 'astra-luna' })
  const messages = await rpc('prompt', { message: 'Refactor module' })
  const replies = messages.filter(m => m.role === 'assistant')
  assert.deepEqual(replies.map(m => m.model.split('-').at(-1)), ['astra', 'luna', 'astra', 'luna'])
  const reviewResult = messages.find(m => m.toolName === 'request_plan_review')
  assert.equal(reviewResult.isError, false)
  assert.match(reviewResult.content[0].text, /\[plan review\]/)

  const rpcFinish = session(t, [exitPlan, reviewPlan, { answer: 'Already done.' }])
  await rpcFinish('set_model', { provider: 'orchestrator', modelId: 'astra-luna' })
  const finishMsgs = await rpcFinish('prompt', { message: 'Refactor module' })
  assert.deepEqual(finishMsgs.filter(m => m.role === 'assistant').map(m => m.model.split('-').at(-1)), ['astra', 'luna', 'astra'])
})

test('executor is blocked from calling exit_plan_mode and policy denial does not trigger stall', async t => {
  const rpc = session(t, [exitPlan, exitPlan, exitPlan, { answer: 'Recovered.' }])
  await rpc('set_model', { provider: 'orchestrator', modelId: 'astra-luna' })
  const messages = await rpc('prompt', { message: 'Do work' })
  const handoffs = messages.filter(m => m.toolName === 'exit_plan_mode')
  assert.deepEqual(handoffs.map(h => h.isError), [false, true, true])
  assert.match(handoffs[1].content[0].text, /execute|plan mode/i)
  const replies = messages.filter(m => m.role === 'assistant')
  assert.deepEqual(replies.map(m => m.model.split('-').at(-1)), ['astra', 'luna', 'luna', 'luna'])
})

test('stall guard allows one failed round, resets on success, and hands back on two consecutive failures', async t => {
  const failRead = { name: 'read', args: { path: 'missing.txt' } }
  const rpc = session(t, [exitPlan, failRead, check, failRead, failRead, null])
  await rpc('set_model', { provider: 'orchestrator', modelId: 'astra-luna' })
  const messages = await rpc('prompt', { message: 'Fix file' })
  const replies = messages.filter(m => m.role === 'assistant')
  assert.deepEqual(
    replies.map(m => m.model.split('-').at(-1)),
    ['astra', 'luna', 'luna', 'luna', 'luna', 'astra'],
  )
  const lastUser = JSON.parse(replies.at(-1).content[0].text).user.at(-1)
  assert.match(lastUser, /\[plan review\]/)
  assert.match(lastUser, /Two consecutive executor tool rounds failed/)
})

test('real user steering resets to plan mode while ACP delegate notices preserve active execute phase', async t => {
  const notice = '[acp_delegate completed] **reviewer** (runId `del_example_1234`) — usage summary\nTokens: 10\nThis is an automated system message, NOT a user request.'
  const rpc = session(t, [
    { ...exitPlan, steer: notice },
    { ...check, steer: notice.replace('completed', 'FAILED') },
    { ...check, steer: 'Actually stop and explain first' },
    null,
  ])
  await rpc('set_model', { provider: 'orchestrator', modelId: 'astra-luna' })
  const messages = await rpc('prompt', { message: 'Implement feature' })
  const replies = messages.filter(m => m.role === 'assistant')
  assert.deepEqual(replies.map(m => m.model.split('-').at(-1)), ['astra', 'luna', 'luna', 'astra'])
  const { last, totals } = await rpc('prompt', { message: '/orchestrator-stats json' })
  assert.equal(last.calls, 1)
  assert.equal(Object.values(totals)[0].requests, 2)
  assert.equal(Object.values(totals)[0].calls, 4)
})

test('mid-request pair switch preserves execute phase and system prompt/tools stay static across phases', async t => {
  const rpc = session(t, [
    exitPlan,
    { ...check, switchTo: 'sol-luna' },
    { name: 'write', args: { path: 'done.txt', content: 'ok' } },
    null,
  ])
  await rpc('set_model', { provider: 'orchestrator', modelId: 'astra-luna' })
  const messages = await rpc('prompt', { message: 'Edit done.txt' })
  const payloads = assistantPayloads(messages)
  assert.deepEqual(payloads.map(p => p.model), [
    'chatgpt/gpt-6.10-astra',
    'chatgpt/gpt-6-luna',
    'chatgpt/gpt-6-luna',
    'chatgpt/gpt-6-luna',
  ])
  assert.equal(payloads[0].system, payloads[1].system)
  assert.deepEqual(payloads[0].tools, payloads[1].tools)
  assert(payloads[0].tools.includes('exit_plan_mode'))
  assert(payloads[0].tools.includes('request_plan_review'))
  assert.equal(messages.find(m => m.toolName === 'write').isError, false)

  const next = await rpc('prompt', { message: 'Next question' })
  assert.equal(assistantPayloads(next)[0].model, 'chatgpt/gpt-6.10-sol')
})

test('tree navigation restores phase from the target branch', async t => {
  const rpc = session(t, [
    exitPlan,
    null,
    null,
    { name: 'write', args: { path: 'branch.txt', content: 'blocked on plan branch' } },
    null,
  ])
  await rpc('set_model', { provider: 'orchestrator', modelId: 'astra-luna' })
  await rpc('prompt', { message: 'First task' })
  const { entries } = await rpc('get_entries')
  const firstUser = entries.find(e => e.type === 'message' && e.message.role === 'user')
  assert(firstUser)
  // After first task, branch head has execute phase persisted; now start a second request in plan phase
  await rpc('prompt', { message: 'Second question in plan' })
  // Navigate back to the execute branch (the last entry before second prompt)
  const executeEntry = entries.at(-1)
  await rpc('prompt', { message: '/test-navigate ' + executeEntry.id })
  const { leafId } = await rpc('get_entries')
  assert.equal(leafId, executeEntry.id)
  // Now navigate back before exitPlan (to firstUser) and verify new prompt starts cleanly in plan mode
  await rpc('prompt', { message: '/test-navigate ' + firstUser.id })
  const msgs = await rpc('prompt', { message: 'Try writing directly' })
  assert.equal(msgs.find(m => m.toolName === 'write').isError, true)
  assert.equal(assistantPayloads(msgs)[0].model, 'chatgpt/gpt-6.10-astra')
})

test('built-in pairs, astra-astra effort presets, and /orchestrator-refresh work', async t => {
  const rpc = session(t, [exitPlan, null, exitPlan, null, exitPlan, null])
  const { models } = await rpc('get_available_models')
  const ids = models.filter(m => m.provider === 'orchestrator').map(m => m.id).sort()
  assert.deepEqual(ids, ['astra-astra', 'astra-luna', 'astra-sol', 'sol-luna'])

  for (const [pair, expected] of [
    ['astra-luna', ['chatgpt/gpt-6.10-astra', 'chatgpt/gpt-6-luna']],
    ['sol-luna', ['chatgpt/gpt-6.10-sol', 'chatgpt/gpt-6-luna']],
    ['astra-sol', ['chatgpt/gpt-6.10-astra', 'chatgpt/gpt-6.10-sol']],
  ]) {
    await rpc('set_model', { provider: 'orchestrator', modelId: pair })
    await rpc('set_thinking_level', { level: 'high' })
    const payloads = assistantPayloads(await rpc('prompt', { message: 'Task' }))
    assert.deepEqual(payloads.map(p => p.model), expected)
    assert.deepEqual(payloads.map(p => p.effort), ['high', 'high'])
  }

  for (const [level, plannerEffort] of [['low', 'high'], ['medium', 'xhigh'], ['high', 'max']]) {
    const astraRpc = session(t, [exitPlan, null])
    await astraRpc('set_model', { provider: 'orchestrator', modelId: 'astra-astra' })
    await astraRpc('set_thinking_level', { level })
    const payloads = assistantPayloads(await astraRpc('prompt', { message: 'Task' }))
    assert.deepEqual(payloads.map(p => p.model), ['chatgpt/gpt-6.10-astra', 'chatgpt/gpt-6.10-astra'])
    assert.deepEqual(payloads.map(p => p.effort), [plannerEffort, level])
  }

  const refreshRpc = session(t, [null, null])
  await refreshRpc('set_model', { provider: 'orchestrator', modelId: 'astra-luna' })
  await refreshRpc('prompt', { message: '/test-add-new-model' })
  const before = assistantPayloads(await refreshRpc('prompt', { message: 'Before' }))
  assert.equal(before[0].model, 'chatgpt/gpt-6.10-astra')
  await refreshRpc('prompt', { message: '/orchestrator-refresh' })
  const after = assistantPayloads(await refreshRpc('prompt', { message: 'After' }))
  assert.equal(after[0].model, 'chatgpt/gpt-6.20-astra')
})

test('attempt limits work via env var and /orchestrator-limit command', async t => {
  const envRpc = session(t, [exitPlan, reviewPlan, exitPlan], { maxAttempts: 1 })
  await envRpc('set_model', { provider: 'orchestrator', modelId: 'sol-luna' })
  const envMsgs = await envRpc('prompt', { message: 'Loop' })
  const envResults = envMsgs.filter(m => m.role === 'toolResult')
  assert.deepEqual(envResults.map(r => r.isError), [false, false, true])
  assert.match(envResults[2].content[0].text, /Execution limit reached/)

  const cmdRpc = session(t, [exitPlan, reviewPlan, exitPlan, null, exitPlan])
  await cmdRpc('set_model', { provider: 'orchestrator', modelId: 'sol-luna' })
  await cmdRpc('prompt', { message: '/orchestrator-limit 1' })
  await cmdRpc('prompt', { message: '/orchestrator-limit invalid' })
  const first = await cmdRpc('prompt', { message: 'First' })
  assert.deepEqual(first.filter(m => m.role === 'toolResult').map(r => r.isError), [false, false, true])
  await cmdRpc('prompt', { message: '/orchestrator-limit unlimited' })
  const second = await cmdRpc('prompt', { message: 'Second' })
  assert.deepEqual(second.filter(m => m.role === 'toolResult').map(r => r.isError), [false])
})

test('custom pairs create, persist, repair, and reject invalid/duplicate names', async t => {
  const home = mkdtempSync(join(tmpdir(), 'pair-test-'))
  const answers = [customPlanner, customExecutor, 'My Team']
  const rpc = session(t, [], {
    home,
    extra: true,
    dialog(event) {
      if (event.method === 'select') {
        assert(!event.options.some(id => id.startsWith('orchestrator/')))
      }
      return answers.shift()
    },
  })
  await rpc('prompt', { message: '/orchestrator-create' })
  const pair = (await rpc('get_available_models')).models.find(m => m.provider === 'orchestrator' && m.id === 'my-team')
  assert.match(pair?.name, /My Team/)

  const again = session(t, [exitPlan, null], { home, extra: true })
  await again('set_model', { provider: 'orchestrator', modelId: 'my-team' })
  const msgs = await again('prompt', { message: 'Task' })
  assert.deepEqual(msgs.filter(m => m.role === 'assistant').map(m => m.provider + '/' + m.model), [customPlanner, customExecutor])

  const notices = []
  const repairAnswers = [customExecutor, customExecutor, true]
  const repair = session(t, [], {
    home,
    notify: msg => notices.push(msg),
    dialog(event) {
      if (event.options?.[0]?.includes('My Team')) {
        assert.match(event.options[0], /unavailable/i)
        return event.options[0]
      }
      return repairAnswers.shift()
    },
  })
  await repair('prompt', { message: '/orchestrator-pairs' })

  const dupAnswers = [customExecutor, customExecutor, 'Astra Luna', customExecutor, customExecutor, 'MY TEAM', null]
  const dup = session(t, [], { home, extra: true, notify: msg => notices.push(msg), dialog: () => dupAnswers.shift() })
  for (let i = 0; i < 3; i++) await dup('prompt', { message: '/orchestrator-create' })
  assert.equal(notices.filter(msg => msg.includes('already in use')).length, 2)
})

test('stats report plan/execute phases and switching to direct model restores normal tools', async t => {
  const write = { name: 'write', args: { path: 'x.txt', content: 'ok' } }
  const rpc = session(t, [check, exitPlan, write, null, write])
  await rpc('set_model', { provider: 'orchestrator', modelId: 'astra-luna' })
  await rpc('set_thinking_level', { level: 'medium' })
  await rpc('prompt', { message: 'Do x' })
  const { last, totals } = await rpc('prompt', { message: '/orchestrator-stats json' })
  assert.equal(last.calls, 4)
  assert.equal(last.handoffs, 1)
  assert.equal(last.blocked, 0)
  assert.equal(last.failures, 0)
  assert.equal(last.cacheHitRate, 0.75)
  assert.deepEqual(Object.keys(last.phases), ['plan', 'execute'])
  assert.deepEqual([last.phases.plan.calls, last.phases.execute.calls], [2, 2])
  assert.equal(totals['astra-luna/medium'].requests, 1)

  await rpc('set_model', { provider: 'litellm', modelId: 'chatgpt/gpt-6.2-sol' })
  const direct = await rpc('prompt', { message: 'Direct write' })
  const payload = assistantPayloads(direct)[0]
  assert(!payload.tools.includes('exit_plan_mode'))
  assert(!payload.tools.includes('request_plan_review'))
  assert.doesNotMatch(payload.system, /exit_plan_mode/)
  assert.equal(direct.find(m => m.toolName === 'write').isError, false)
})

test('protocol prompt survives when an earlier extension forces systemPrompt in before_agent_start', async t => {
  const home = mkdtempSync(join(tmpdir(), 'orchestrator-forced-'))
  const forcer = join(home, 'force-prompt.js')
  writeFileSync(forcer, `export default function forcePrompt(pi) {
  pi.on('before_agent_start', event => ({
    systemPrompt: \`\${event.systemPrompt}\\n\\n<earlier_ext>hello</earlier_ext>\`,
  }))
}
`)
  const rpc = session(t, [exitPlan, null, null, null], { home, beforeExtensions: [forcer] })
  await rpc('set_model', { provider: 'orchestrator', modelId: 'astra-luna' })

  const messages = await rpc('prompt', { message: 'Edit file' })
  const payloads = assistantPayloads(messages)
  assert.match(payloads[0].system, /<earlier_ext>hello<\/earlier_ext>/)
  assert.match(payloads[0].system, /<orchestrator>/)
  assert.match(payloads[0].system, /strictly read-only/i)
  assert.equal(payloads[0].system, payloads[1].system)
  assert.equal((payloads[0].system.match(/<orchestrator>/g) ?? []).length, 1)

  const secondMsgs = await rpc('prompt', { message: 'Follow-up' })
  const second = assistantPayloads(secondMsgs)[0]
  assert.equal((second.system.match(/<orchestrator>/g) ?? []).length, 1)

  await rpc('set_model', { provider: 'litellm', modelId: 'chatgpt/gpt-6.2-sol' })
  const directMsgs = await rpc('prompt', { message: 'Direct question' })
  const direct = assistantPayloads(directMsgs)[0]
  assert.match(direct.system, /<earlier_ext>hello<\/earlier_ext>/)
  assert.doesNotMatch(direct.system, /<orchestrator>/)
})
