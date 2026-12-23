import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { EXIT_PLAN_PLAN_DESCRIPTION, EXIT_PLAN_RESULT_TEXT, REVIEW_TOOL_DESCRIPTION, exitPlanResultText } from '../router.js'

const testHomes = new Set()
const temporaryHome = prefix => {
  const home = mkdtempSync(join(tmpdir(), prefix))
  testHomes.add(home)
  return home
}
after(() => {
  for (const home of testHomes) rmSync(home, { recursive: true, force: true })
})

const exitPlan = { name: 'exit_plan_mode', args: { plan: 'Implement the requested change and verify.' } }
const reviewPlan = { name: 'request_plan_review', args: { report: 'Hit a design question; need planner guidance.' } }
const check = { name: 'bash', args: { command: 'printf inspected' } }
const customPlanner = 'other/chatgpt/gpt-6.3-astra'
const customExecutor = 'litellm/chatgpt/gpt-6-luna'

function session(t, script = [], options = {}) {
  const home = options.home ?? temporaryHome('orchestrator-test-')
  const child = spawn('pi', [
    '--mode', 'rpc', '--no-session', '--tools', '+codemode', '-ne',
    '-e', 'builtin:codemode', ...(options.beforeExtensions ?? []).flatMap(ext => ['-e', ext]), '-e', resolve('index.js'), '-e', resolve('test/models.js'),
  ], {
    cwd: home,
    timeout: 20000,
    stdio: ['pipe', 'pipe', 'inherit'],
    env: {
      EXTRA_PROVIDER: options.extra ? '1' : '',
      LITELLM_CLAUDE: options.litellmClaude ? '1' : '',
      OPENAI_CODEX: options.openaiCodex ? '1' : '',
      ANTHROPIC: options.anthropic ? '1' : '',
      DELEGATE_TOOLS: options.delegateTools ? '1' : '',
      CONTEXT_SEARCH: options.contextSearch ? '1' : '',
      MODEL_COSTS: options.modelCosts ? '1' : '',
      SCRIPT: JSON.stringify(script),
      PATH: process.env.PATH,
      HOME: home,
      PI_CODING_AGENT_DIR: join(home, 'agent'),
      PI_SKIP_VERSION_CHECK: '1',
      ...(options.maxAttempts === undefined ? {} : { PI_ORCHESTRATOR_MAX_ATTEMPTS: String(options.maxAttempts) }),
      ...(options.stallLimit === undefined ? {} : { PI_ORCHESTRATOR_STALL_LIMIT: String(options.stallLimit) }),
      ...(options.reviewDelegate === undefined ? {} : { PI_ORCHESTRATOR_REVIEW_DELEGATE: String(options.reviewDelegate) }),
      ...(options.plannerSignoff === undefined ? {} : { PI_ORCHESTRATOR_PLANNER_SIGNOFF: String(options.plannerSignoff) }),
      ...(options.checkinMinutes === undefined ? {} : { PI_ORCHESTRATOR_CHECKIN_MINUTES: String(options.checkinMinutes) }),
    },
  })
  const childFinished = new Promise(resolveFinished => {
    child.once('exit', resolveFinished)
    child.once('error', resolveFinished)
  })
  const waitForChild = async timeout => {
    let timer
    const finished = await Promise.race([
      childFinished.then(() => true),
      new Promise(resolveTimeout => { timer = setTimeout(() => resolveTimeout(false), timeout) }),
    ])
    clearTimeout(timer)
    return finished
  }
  t.after(async () => {
    child.stdin.end()
    if (child.exitCode !== null || child.signalCode !== null) return
    if (await waitForChild(5000)) return
    child.kill('SIGTERM')
    if (await waitForChild(2000)) return
    child.kill('SIGKILL')
    await waitForChild(2000)
  })
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]()
  const nextLine = async (type, deadline) => {
    let timer
    const remaining = Math.max(0, deadline - Date.now())
    const outcome = await Promise.race([
      lines.next().then(line => ({ line })),
      new Promise(resolveTimeout => {
        timer = setTimeout(() => resolveTimeout({ timeout: true }), remaining)
      }),
    ])
    clearTimeout(timer)
    if (outcome.timeout) {
      child.kill('SIGTERM')
      if (!await waitForChild(1000)) {
        child.kill('SIGKILL')
        await waitForChild(1000)
      }
      throw new Error(`Pi timed out waiting for ${type} response`)
    }
    return outcome.line
  }
  const messages = []
  const notifications = []
  return async (type, params = {}) => {
    const { expectTurn = false, ...wireParams } = params
    const deadline = Date.now() + (options.responseTimeout ?? 15000)
    child.stdin.write(JSON.stringify({ type, ...wireParams }) + '\n')
    while (true) {
      const line = await nextLine(type, deadline)
      assert(!line.done, 'Pi exited before replying to ' + type)
      const event = JSON.parse(line.value)
      if (event.type === 'extension_ui_request' && event.method === 'notify') {
        notifications.push(event.message)
        options.notify?.(event.message)
      }
      if (event.type === 'extension_ui_request' && event.method === 'setStatus') {
        options.onStatus?.({ key: event.statusKey, text: event.statusText })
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
        if (wireParams.message === '/orchestrator-stats json' && event.command === 'prompt') {
          assert.equal(event.data?.disposition, 'handled')
          return JSON.parse(notifications.at(-1))
        }
        if (event.command === 'prompt' && event.success && event.data?.disposition === 'handled' && !expectTurn && wireParams.message !== '/test-continue') return { handled: true }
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

test('orchestrated bash converts millisecond-shaped timeouts before direct and nested execution', async t => {
  const home = temporaryHome('orchestrator-timeouts-')
  const probe = join(home, 'bash.js')
  writeFileSync(probe, `export default pi => pi.registerTool({
    name: 'bash', label: 'bash', description: 'Report the effective timeout',
    parameters: { type: 'object', properties: { command: { type: 'string' }, timeout: { type: 'number' } } },
    async execute(_id, args) {
      return { content: [{ type: 'text', text: String(args.timeout) }] }
    },
  })`)
  const bash = timeout => ({ name: 'bash', args: { command: 'printf ok', timeout } })
  const nested = { name: 'codemode', args: { code: "text(await tools.bash({ command: 'printf ok', timeout: 60000 }))" } }
  const notices = []
  const rpc = session(t, [
    bash(10000), exitPlan, bash(600000), nested, bash(600000), bash(2400), bash(86400), bash(undefined), null,
    bash(600000), null,
  ], { home, beforeExtensions: [probe], notify: message => notices.push(message), plannerSignoff: 'off' })
  await rpc('set_model', { provider: 'orchestrator', modelId: 'astra-luna' })
  const results = (await rpc('prompt', { message: 'Check the timeout units' })).filter(m => m.role === 'toolResult')
  assert.deepEqual(results.filter(r => r.toolName === 'bash').map(r => r.content[0].text),
    ['10', '600', '600', '2400', '86400', 'undefined'])
  assert.equal(notices.filter(message => message.includes('600000')).length, 1)
  const nestedResult = results.find(r => r.toolName === 'codemode')
  assert.equal(nestedResult.isError, false)
  assert.match(nestedResult.content.map(c => c.text).join('\n'), /^60$/m)
  await rpc('set_model', { provider: 'litellm', modelId: 'chatgpt/gpt-6-luna' })
  const direct = await rpc('prompt', { message: 'Keep direct model defaults' })
  assert.equal(direct.find(m => m.toolName === 'bash').content[0].text, '600000')
})

test('orchestrated ctx_execute converts seconds-shaped timeoutMs before direct and nested execution', async t => {
  const ctxExec = timeoutMs => ({ name: 'ctx_execute', args: { code: 'report-timeout', timeoutMs } })
  const nested = { name: 'codemode', args: { code: "text(await tools.ctx_execute({ code: 'report-timeout', timeoutMs: 60 }))" } }
  const notices = []
  const rpc = session(t, [
    ctxExec(240), exitPlan, ctxExec(240), nested, ctxExec(1000), ctxExec(30000), ctxExec(undefined), null,
    ctxExec(240), null,
  ], { notify: message => notices.push(message), plannerSignoff: 'off' })
  await rpc('set_model', { provider: 'orchestrator', modelId: 'astra-luna' })
  const results = (await rpc('prompt', { message: 'Check ctx_execute timeoutMs units' })).filter(m => m.role === 'toolResult')
  assert.deepEqual(results.filter(r => r.toolName === 'ctx_execute').map(r => r.content[0].text),
    ['240000', '240000', '1000', '30000', 'undefined'])
  assert.equal(notices.filter(message => message.includes('240') && message.includes('ctx_execute')).length, 1)
  const nestedResult = results.find(r => r.toolName === 'codemode')
  assert.equal(nestedResult.isError, false)
  assert.match(nestedResult.content.map(c => c.text).join('\n'), /^60000$/m)
  await rpc('set_model', { provider: 'litellm', modelId: 'chatgpt/gpt-6-luna' })
  const direct = await rpc('prompt', { message: 'Keep direct model defaults' })
  assert.equal(direct.find(m => m.toolName === 'ctx_execute').content[0].text, '240')
})

test('pure question stays on planner and does not invoke executor', async t => {
  const rpc = session(t, [null])
  await rpc('set_model', { provider: 'orchestrator', modelId: 'astra-luna' })
  const messages = await rpc('prompt', { message: 'Where are the order filters defined?' })
  const replies = messages.filter(m => m.role === 'assistant')
  assert.deepEqual(replies.map(m => m.model), ['chatgpt/gpt-6.10-astra'])
})

test('mixed handoff and work calls do not switch phases or count a handoff', async t => {
  const rpc = session(t, [
    { calls: [exitPlan, check] },
    null,
  ])
  await rpc('set_model', { provider: 'orchestrator', modelId: 'astra-luna' })
  const messages = await rpc('prompt', { message: 'Do work' })
  const payloads = assistantPayloads(messages)
  assert.equal(payloads[1].model, 'chatgpt/gpt-6.10-astra')
  assert.equal(messages.find(result => result.toolName === 'bash')?.isError, false)
  assert.equal(messages.find(result => result.toolName === exitPlan.name)?.isError, true)
  const { last } = await rpc('prompt', { message: '/orchestrator-stats json' })
  assert.equal(last.handoffs, 0)
  assert.equal(last.blocked, 1)
})

test('plan mode blocks edits unconditionally even on natural prompts without keywords and executor finishes directly', async t => {
  const home = temporaryHome('orchestrator-direct-')
  const blockedWrite = { name: 'write', args: { path: 'out.txt', content: 'planner attempt' } }
  const blockedCodemodeWrite = { name: 'codemode', args: { code: "await tools.write({ path: 'out.txt', content: 'nested' })" } }
  const pipedBash = { name: 'bash', args: { command: 'printf "hi\\n" | wc -l' } }
  const ctxCheck = { name: 'ctx_execute', args: { code: 'pwd' } }
  const executorWrite = { name: 'write', args: { path: 'out.txt', content: 'executor wrote' } }
  const rpc = session(t, [blockedWrite, blockedCodemodeWrite, pipedBash, ctxCheck, exitPlan, executorWrite, { answer: 'Done.' }], { home, plannerSignoff: 'off' })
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
  const exitPlanResult = results.find(m => m.toolName === 'exit_plan_mode')
  assert.equal(exitPlanResult.isError, false)
  assert.equal(exitPlanResult.content[0].text, exitPlanResultText(false))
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
  const { entries } = await rpc('get_entries')
  const stateEntry = entries.findLast(entry => entry.type === 'custom'
    && entry.customType === 'pi.virtual-model-state'
    && entry.data?.provider === 'orchestrator')
  assert.deepEqual(Object.keys(stateEntry.data.state).sort(), ['failures', 'handoffs', 'phase'])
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
  ], { plannerSignoff: 'off' })
  await rpc('set_model', { provider: 'orchestrator', modelId: 'astra-luna' })
  await rpc('prompt', { message: 'Add CSV export to the orders page.' })
  const messages = await rpc('prompt', { message: 'Go ahead' })
  const writes = messages.filter(m => m.toolName === 'write')
  assert.deepEqual(writes.map(w => w.isError), [true, false])
  assert.equal(messages.filter(m => m.role === 'assistant').at(-1).model, 'chatgpt/gpt-6-luna')
})

test('executor hand-back via request_plan_review returns to planner and can resume or conclude', async t => {
  const rpc = session(t, [exitPlan, reviewPlan, exitPlan, { answer: 'Completed after replan.' }], { plannerSignoff: 'off' })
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
  const rpc = session(t, [exitPlan, exitPlan, exitPlan, { answer: 'Recovered.' }], { plannerSignoff: 'off' })
  await rpc('set_model', { provider: 'orchestrator', modelId: 'astra-luna' })
  const messages = await rpc('prompt', { message: 'Do work' })
  const handoffs = messages.filter(m => m.toolName === 'exit_plan_mode')
  assert.deepEqual(handoffs.map(h => h.isError), [false, true, true])
  assert.match(handoffs[1].content[0].text, /execute|plan mode/i)
  const replies = messages.filter(m => m.role === 'assistant')
  assert.deepEqual(replies.map(m => m.model.split('-').at(-1)), ['astra', 'luna', 'luna', 'luna'])
})

test('stall guard resets on success and hands back after five consecutive failures by default', async t => {
  const failRead = { name: 'read', args: { path: 'missing.txt' } }
  const rpc = session(t, [exitPlan, failRead, failRead, failRead, failRead, check, failRead, failRead, failRead, failRead, failRead, null])
  await rpc('set_model', { provider: 'orchestrator', modelId: 'astra-luna' })
  const messages = await rpc('prompt', { message: 'Fix file' })
  const replies = messages.filter(m => m.role === 'assistant')
  assert.deepEqual(
    replies.map(m => m.model.split('-').at(-1)),
    ['astra', ...Array(10).fill('luna'), 'astra'],
  )
  const lastUser = JSON.parse(replies.at(-1).content[0].text).user.at(-1)
  assert.match(lastUser, /\[plan review\]/)
  assert.match(lastUser, /5 consecutive executor tool rounds failed/)
})

test('real user steering resets to plan mode while ACP delegate notices preserve active execute phase', async t => {
  const notice = '[acp_delegate completed] **reviewer** (runId `del_example_1234`) — usage summary\nTokens: 10\nThis is an automated system message, NOT a user request.'
  const batchedNotice = '[acp_delegate] 2 delegates finished (2 completed).\n\n[acp_delegate completed] **researcher** (runId `del_a1`, exit 0)\n\n[acp_delegate completed] **researcher** (runId `del_b2`, exit 0)\n\nThis is an automated system notification, NOT a user message.'
  const rpc = session(t, [
    { ...exitPlan, steer: notice },
    { ...check, steer: notice.replace('completed', 'FAILED') },
    { ...check, steer: batchedNotice },
    { ...check, steer: 'Actually stop and explain first' },
    null,
  ])
  await rpc('set_model', { provider: 'orchestrator', modelId: 'astra-luna' })
  const messages = await rpc('prompt', { message: 'Implement feature' })
  const replies = messages.filter(m => m.role === 'assistant')
  assert.deepEqual(replies.map(m => m.model.split('-').at(-1)), ['astra', 'luna', 'luna', 'luna', 'astra'])
  const { last, totals } = await rpc('prompt', { message: '/orchestrator-stats json' })
  assert.equal(last.calls, 1)
  assert.equal(Object.values(totals)[0].requests, 2)
  assert.equal(Object.values(totals)[0].calls, 5)
})

test('mid-request pair switch preserves execute phase and system prompt/tools stay static across phases', async t => {
  const rpc = session(t, [
    exitPlan,
    { ...check, switchTo: 'astra-sol' },
    { name: 'write', args: { path: 'done.txt', content: 'ok' } },
    null,
  ], { plannerSignoff: 'off' })
  await rpc('set_model', { provider: 'orchestrator', modelId: 'astra-luna' })
  const messages = await rpc('prompt', { message: 'Edit done.txt' })
  const payloads = assistantPayloads(messages)
  assert.deepEqual(payloads.map(p => p.model), [
    'chatgpt/gpt-6.10-astra',
    'chatgpt/gpt-6-luna',
    'chatgpt/gpt-6.10-sol',
    'chatgpt/gpt-6.10-sol',
  ])
  assert.equal(payloads[0].system, payloads[1].system)
  assert.deepEqual(payloads[0].tools, payloads[1].tools)
  assert(payloads[0].tools.includes('exit_plan_mode'))
  assert(payloads[0].tools.includes('request_plan_review'))
  assert.equal(payloads[0].exitPlanPlanDescription, EXIT_PLAN_PLAN_DESCRIPTION)
  assert.equal(payloads[0].exitPlanPlanDescription, payloads[1].exitPlanPlanDescription)
  assert.equal(payloads[0].reviewToolDescription, REVIEW_TOOL_DESCRIPTION)
  assert.equal(payloads[0].reviewToolDescription, payloads[1].reviewToolDescription)
  assert.equal(messages.find(m => m.toolName === 'write').isError, false)
  const { last, totals } = await rpc('prompt', { message: '/orchestrator-stats json' })
  assert.equal(last.pairs['astra-luna/medium'].calls, 2)
  assert.equal(last.pairs['astra-sol/medium'].calls, 2)
  assert.equal(totals['astra-luna/medium'].calls, 2)
  assert.equal(totals['astra-luna/medium'].phases.plan.calls, 1)
  assert.equal(totals['astra-luna/medium'].phases.execute.calls, 1)
  assert.equal(totals['astra-sol/medium'].calls, 2)
  assert.equal(totals['astra-sol/medium'].phases.execute.calls, 2)

  const next = await rpc('prompt', { message: 'Next question' })
  assert.equal(assistantPayloads(next)[0].model, 'chatgpt/gpt-6.10-astra')
})

test('branch-authoritative phase governs continuations after switching pairs and navigating', async t => {
  const home = temporaryHome('orchestrator-branch-phase-')
  const write = { name: 'write', args: { path: 'continued.txt', content: 'execute phase' } }
  const rpc = session(t, [{ answer: 'Plan complete.' }, exitPlan, { answer: 'Execution complete.' }, write, null], { home, plannerSignoff: 'off' })
  await rpc('set_model', { provider: 'orchestrator', modelId: 'astra-luna' })
  await rpc('prompt', { message: 'First task' })
  await rpc('set_model', { provider: 'orchestrator', modelId: 'sol-luna' })
  await rpc('prompt', { message: 'Second task' })

  const { entries } = await rpc('get_entries')
  const executeState = entries.findLast(entry => entry.type === 'custom'
    && entry.customType === 'pi.virtual-model-state'
    && entry.data?.provider === 'orchestrator'
    && entry.data?.modelId === 'sol-luna'
    && entry.data?.state?.phase === 'execute')
  assert(executeState, 'the Sol-Luna execute phase must be persisted')
  const plannerState = entries.findLast(entry => entry.type === 'custom'
    && entry.customType === 'pi.virtual-model-state'
    && entry.data?.provider === 'orchestrator'
    && entry.data?.modelId === 'astra-luna')
  assert.equal(plannerState?.data?.state?.phase, 'plan', 'Astra-Luna retains its stale per-pair planner state')
  const executeIndex = entries.findIndex(entry => entry.id === executeState.id)
  const completedAssistant = entries.slice(executeIndex + 1).findLast(entry => entry.type === 'message' && entry.message.role === 'assistant')
  assert(completedAssistant, 'the completed executor response must follow its state entry')

  await rpc('set_model', { provider: 'orchestrator', modelId: 'astra-luna' })
  await rpc('prompt', { message: '/test-navigate ' + completedAssistant.id })
  const continuation = await rpc('prompt', { message: '/test-continue' })
  assert.equal(continuation.find(result => result.toolName === 'write')?.isError, false)
  assert.deepEqual(assistantPayloads(continuation).map(payload => payload.model), [
    'chatgpt/gpt-6-luna',
    'chatgpt/gpt-6-luna',
  ])
})

test('branch-authoritative plan state overrides a stale executor state from another pair', async t => {
  const home = temporaryHome('orchestrator-branch-plan-')
  const write = { name: 'write', args: { path: 'blocked.txt', content: 'must stay blocked' } }
  const rpc = session(t, [exitPlan, null, null, write, null], { home, plannerSignoff: 'off' })
  await rpc('set_model', { provider: 'orchestrator', modelId: 'astra-luna' })
  await rpc('prompt', { message: 'Complete one task' })
  await rpc('set_model', { provider: 'orchestrator', modelId: 'sol-luna' })
  await rpc('prompt', { message: 'Start a new task in plan mode' })

  const { entries } = await rpc('get_entries')
  const planState = entries.findLast(entry => entry.type === 'custom'
    && entry.customType === 'pi.virtual-model-state'
    && entry.data?.provider === 'orchestrator'
    && entry.data?.modelId === 'sol-luna'
    && entry.data?.state?.phase === 'plan')
  assert(planState, 'the Sol-Luna plan phase must be persisted')
  const executorState = entries.findLast(entry => entry.type === 'custom'
    && entry.customType === 'pi.virtual-model-state'
    && entry.data?.provider === 'orchestrator'
    && entry.data?.modelId === 'astra-luna')
  assert.equal(executorState?.data?.state?.phase, 'execute', 'Astra-Luna retains its stale per-pair executor state')
  const planIndex = entries.findIndex(entry => entry.id === planState.id)
  const completedAssistant = entries.slice(planIndex + 1).findLast(entry => entry.type === 'message' && entry.message.role === 'assistant')
  assert(completedAssistant, 'the completed planner response must follow its state entry')

  await rpc('set_model', { provider: 'orchestrator', modelId: 'astra-luna' })
  await rpc('prompt', { message: '/test-navigate ' + completedAssistant.id })
  const continuation = await rpc('prompt', { message: '/test-continue' })
  assert.deepEqual(assistantPayloads(continuation).map(payload => payload.model), [
    'chatgpt/gpt-6.10-astra',
    'chatgpt/gpt-6.10-astra',
  ])
  assert.equal(continuation.find(result => result.toolName === 'write')?.isError, true)
})

test('tree navigation restores phase from the target branch', async t => {
  const rpc = session(t, [
    exitPlan,
    null,
    null,
    { name: 'write', args: { path: 'branch.txt', content: 'blocked on plan branch' } },
    null,
  ], { plannerSignoff: 'off' })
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
  const rpc = session(t, [exitPlan, null, exitPlan, null, exitPlan, null], { plannerSignoff: 'off' })
  const { models } = await rpc('get_available_models')
  const ids = models.filter(m => m.provider === 'orchestrator').map(m => m.id).sort()
  assert.deepEqual(ids, ['astra-astra', 'astra-luna', 'astra-sol', 'sol-luna'])
  assert.equal(models.some(m => m.provider === 'orchestrator-chatgpt' || m.provider === 'orchestrator-anthropic'), false)
  const builtIns = Object.fromEntries(
    models.filter(m => m.provider === 'orchestrator').map(m => [m.id, m.name]),
  )
  assert.deepEqual(builtIns, {
    'astra-luna': 'Astra 6.10 → Luna 6',
    'sol-luna': 'Sol 6.10 → Luna 6',
    'astra-sol': 'Astra 6.10 → Sol 6.10',
    'astra-astra': 'Astra 6.10 → Astra 6.10',
  })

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
    const astraRpc = session(t, [exitPlan, null], { plannerSignoff: 'off' })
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

test('custom pair loading skips malformed definitions without renaming or creating lock files', async t => {
  const home = temporaryHome('pair-malformed-')
  const directory = join(home, 'agent', 'orchestrator-pairs')
  mkdirSync(directory, { recursive: true })
  writeFileSync(join(directory, 'my-team.json'), '{ truncated')
  writeFileSync(join(directory, 'good-team.json'), JSON.stringify({
    id: 'good-team', name: 'Good Team', planner: customPlanner, executor: customExecutor,
  }))
  const answers = [customPlanner, customExecutor, 'My Team']
  const notices = []
  const rpc = session(t, [], {
    home,
    extra: true,
    notify: message => notices.push(message),
    dialog: () => answers.shift(),
  })
  const available = (await rpc('get_available_models')).models
  assert(available.some(model => model.provider === 'orchestrator' && model.id === 'good-team'))
  assert.equal(available.some(model => model.provider === 'orchestrator' && model.id === 'my-team'), false)
  assert.equal(readFileSync(join(directory, 'my-team.json'), 'utf8'), '{ truncated')
  assert.deepEqual(readdirSync(directory).sort(), ['good-team.json', 'my-team.json'])

  await rpc('prompt', { message: '/orchestrator-create' })
  assert.equal(notices.some(message => message.startsWith('Cannot save pair:')), true)
  assert.equal(readFileSync(join(directory, 'my-team.json'), 'utf8'), '{ truncated')
  assert.deepEqual(readdirSync(directory).sort(), ['good-team.json', 'my-team.json'])
})

test('custom pair loading works concurrently without lock files', async t => {
  const home = temporaryHome('pair-concurrent-')
  const directory = join(home, 'agent', 'orchestrator-pairs')
  mkdirSync(directory, { recursive: true })
  writeFileSync(join(directory, 'my-team.json'), JSON.stringify({
    id: 'my-team', name: 'My Team', planner: customPlanner, executor: customExecutor,
  }))
  const rpc1 = session(t, [], { home, extra: true })
  const rpc2 = session(t, [], { home, extra: true })
  const [models1, models2] = await Promise.all([
    rpc1('get_available_models'),
    rpc2('get_available_models'),
  ])
  assert(models1.models.some(model => model.provider === 'orchestrator' && model.id === 'my-team'))
  assert(models2.models.some(model => model.provider === 'orchestrator' && model.id === 'my-team'))
  assert.deepEqual(readdirSync(directory), ['my-team.json'])
})

test('custom pairs create, persist, repair, and reject invalid/duplicate names', async t => {
  const home = temporaryHome('pair-test-')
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
  assert.equal(pair?.name, 'My Team (gpt-6.3-astra → gpt-6-luna)')

  const again = session(t, [exitPlan, null], { home, extra: true, plannerSignoff: 'off' })
  await again('set_model', { provider: 'orchestrator', modelId: 'my-team' })
  const msgs = await again('prompt', { message: 'Task' })
  assert.deepEqual(msgs.filter(m => m.role === 'assistant').map(m => m.provider + '/' + m.model), [customPlanner, customExecutor])

  const notices = []
  const repairAnswers = ['Edit models', customExecutor, customExecutor, true]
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
  const savedPair = JSON.parse(readFileSync(join(home, 'agent', 'orchestrator-pairs', 'my-team.json'), 'utf8'))
  assert.deepEqual(savedPair, { id: 'my-team', name: 'My Team', planner: customExecutor, executor: customExecutor })
  const refreshed = session(t, [exitPlan, null], { home, extra: true, plannerSignoff: 'off' })
  await refreshed('set_model', { provider: 'orchestrator', modelId: 'my-team' })
  const refreshedMessages = await refreshed('prompt', { message: 'Task after repair' })
  assert.deepEqual(refreshedMessages.filter(m => m.role === 'assistant').map(m => m.provider + '/' + m.model), [customExecutor, customExecutor])

  const dupAnswers = [customExecutor, customExecutor, 'bad/name', customExecutor, customExecutor, 'Astra Luna', customExecutor, customExecutor, 'MY TEAM', null]
  const dup = session(t, [], { home, extra: true, notify: msg => notices.push(msg), dialog: () => dupAnswers.shift() })
  for (let i = 0; i < 4; i++) await dup('prompt', { message: '/orchestrator-create' })
  assert.equal(notices.filter(msg => msg.includes('already in use')).length, 2)
  assert.equal(notices.some(msg => msg.includes('Use 1-64 letters')), true)
})

test('unavailable executor does not count a failed model handoff', async t => {
  const home = temporaryHome('orchestrator-missing-executor-')
  const directory = join(home, 'agent', 'orchestrator-pairs')
  mkdirSync(directory, { recursive: true })
  writeFileSync(join(directory, 'broken.json'), JSON.stringify({
    id: 'broken', name: 'Broken', planner: customPlanner, executor: 'other/missing-model',
  }))
  const rpc = session(t, [exitPlan], { home, extra: true })
  await rpc('set_model', { provider: 'orchestrator', modelId: 'broken' })
  await rpc('prompt', { message: 'Try the unavailable executor' })
  const { last } = await rpc('prompt', { message: '/orchestrator-stats json' })
  assert.equal(last.handoffs, 0)
})

test('stats report plan/execute phases and switching to direct model restores normal tools', async t => {
  const write = { name: 'write', args: { path: 'x.txt', content: 'ok' } }
  const rpc = session(t, [check, exitPlan, write, null, write], { plannerSignoff: 'off' })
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

test('nested Codemode tool failures count once at the top level and phase', async t => {
  const codemode = { name: 'codemode', args: { code: "await tools.read({ path: 'missing-nested-fixture-file' })" } }
  const rpc = session(t, [codemode, null])
  await rpc('set_model', { provider: 'orchestrator', modelId: 'astra-luna' })
  await rpc('prompt', { message: 'Run a nested read that fails' })
  const { last, totals } = await rpc('prompt', { message: '/orchestrator-stats json' })
  const pair = last.pairs['astra-luna/medium']
  assert.equal(last.failures, 1)
  assert.equal(last.phases.plan.failures, 1)
  assert.equal(last.toolCounts.codemode, 1)
  assert.equal(last.toolCounts.read, undefined)
  assert.equal(last.phases.plan.toolCounts.codemode, 1)
  assert.equal(pair.failures, 1)
  assert.equal(pair.phases.plan.failures, 1)
  assert.equal(pair.toolCounts.codemode, 1)
  assert.equal(pair.toolCounts.read, undefined)
  assert.equal(totals['astra-luna/medium'].failures, 1)
  assert.equal(totals['astra-luna/medium'].phases.plan.failures, 1)
})

test('protocol prompt survives when an earlier extension forces systemPrompt in before_agent_start', async t => {
  const home = temporaryHome('orchestrator-forced-')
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

test('openai-codex login exposes orchestrator-chatgpt pairs alongside LiteLLM with effort presets and isolated stats', async t => {
  const home = temporaryHome('orchestrator-codex-')
  const writeBlocked = { name: 'write', args: { path: 'codex.txt', content: 'no' } }
  const writeAllowed = { name: 'write', args: { path: 'codex.txt', content: 'ok' } }
  const rpc = session(t, [writeBlocked, exitPlan, writeAllowed, null, exitPlan, null], { home, openaiCodex: true, plannerSignoff: 'off' })
  const { models } = await rpc('get_available_models')
  assert.equal(models.some(m => m.provider === 'orchestrator' && m.id === 'astra-luna'), true)
  const codexPairs = Object.fromEntries(
    models.filter(m => m.provider === 'orchestrator-chatgpt').map(m => [m.id, m.name]),
  )
  assert.deepEqual(codexPairs, {
    'astra-luna': 'Astra 6.3 → Luna 6',
    'sol-luna': 'Sol 6.2 → Luna 6',
    'astra-sol': 'Astra 6.3 → Sol 6.2',
    'astra-astra': 'Astra 6.3 → Astra 6.3',
  })

  await rpc('set_model', { provider: 'orchestrator-chatgpt', modelId: 'astra-luna' })
  await rpc('set_thinking_level', { level: 'high' })
  const msgs = await rpc('prompt', { message: 'Write codex.txt' })
  const writes = msgs.filter(m => m.toolName === 'write')
  assert.equal(writes[0].isError, true)
  assert.match(writes[0].content[0].text, /plan mode/i)
  assert.equal(writes[1].isError, false)
  assert.equal(readFileSync(join(home, 'codex.txt'), 'utf8'), 'ok')
  assert.deepEqual(
    msgs.filter(m => m.role === 'assistant').map(m => m.provider + '/' + m.model),
    ['openai-codex/gpt-6.3-astra', 'openai-codex/gpt-6.3-astra', 'openai-codex/gpt-6-luna', 'openai-codex/gpt-6-luna'],
  )
  const { totals } = await rpc('prompt', { message: '/orchestrator-stats json' })
  assert.equal(totals['orchestrator-chatgpt/astra-luna/high'].calls, 4)
  assert.equal(totals['orchestrator-chatgpt/astra-luna/high'].handoffs, 1)
  assert.equal(totals['orchestrator-chatgpt/astra-luna/high'].blocked, 1)

  await rpc('set_model', { provider: 'orchestrator-chatgpt', modelId: 'astra-astra' })
  await rpc('set_thinking_level', { level: 'medium' })
  const payloads = assistantPayloads(await rpc('prompt', { message: 'Hard task' }))
  assert.deepEqual(payloads.map(p => p.model), ['gpt-6.3-astra', 'gpt-6.3-astra'])
  assert.deepEqual(payloads.map(p => p.effort), ['xhigh', 'medium'])
})

test('anthropic login and LiteLLM Claude models expose all 7 Anthropic presets and effort presets', async t => {
  const rpc = session(t, [exitPlan, null, exitPlan, null, exitPlan, null], { anthropic: true, litellmClaude: true, plannerSignoff: 'off' })
  const { models } = await rpc('get_available_models')
  const anthropicPairs = Object.fromEntries(
    models.filter(m => m.provider === 'orchestrator-anthropic').map(m => [m.id, m.name]),
  )
  assert.deepEqual(anthropicPairs, {
    'fable-haiku': 'Fable 5.2 → Haiku 5.5',
    'fable-sonnet': 'Fable 5.2 → Sonnet 5.5',
    'fable-fable': 'Fable 5.2 → Fable 5.2',
    'opus-haiku': 'Opus 5.5 → Haiku 5.5',
    'opus-sonnet': 'Opus 5.5 → Sonnet 5.5',
    'sonnet-haiku': 'Sonnet 5.5 → Haiku 5.5',
    'opus-opus': 'Opus 5.5 → Opus 5.5',
  })
  const litellmIds = models.filter(m => m.provider === 'orchestrator').map(m => m.id).sort()
  assert.deepEqual(litellmIds, [
    'astra-astra', 'astra-luna', 'astra-sol',
    'fable-fable', 'fable-haiku', 'fable-sonnet',
    'opus-haiku', 'opus-opus', 'opus-sonnet',
    'sol-luna', 'sonnet-haiku',
  ])

  await rpc('set_model', { provider: 'orchestrator-anthropic', modelId: 'opus-sonnet' })
  await rpc('set_thinking_level', { level: 'high' })
  const task1 = await rpc('prompt', { message: 'Task 1' })
  assert.deepEqual(
    task1.filter(m => m.role === 'assistant').map(m => m.provider + '/' + m.model),
    ['anthropic/claude-opus-5-5', 'anthropic/claude-sonnet-5-5'],
  )

  await rpc('set_model', { provider: 'orchestrator-anthropic', modelId: 'fable-fable' })
  await rpc('set_thinking_level', { level: 'low' })
  const task2 = await rpc('prompt', { message: 'Task 2' })
  assert.deepEqual(
    task2.filter(m => m.role === 'assistant').map(m => m.provider + '/' + m.model),
    ['anthropic/claude-fable-5-2', 'anthropic/claude-fable-5-2'],
  )
  assert.deepEqual(assistantPayloads(task2).map(p => p.effort), ['high', 'low'])

  await rpc('set_model', { provider: 'orchestrator', modelId: 'opus-haiku' })
  await rpc('set_thinking_level', { level: 'high' })
  const task3 = await rpc('prompt', { message: 'Task 3' })
  assert.deepEqual(
    task3.filter(m => m.role === 'assistant').map(m => m.provider + '/' + m.model),
    ['litellm/anthropic/claude-opus-5-5', 'litellm/anthropic/claude-haiku-5-5'],
  )
})

test('custom pairs exclude all orchestrator virtual providers and reserve built-in Anthropic pair names', async t => {
  const home = temporaryHome('orchestrator-custom-reserved-')
  const notices = []
  const answers = [customPlanner, customExecutor, 'Opus Sonnet']
  const rpc = session(t, [], {
    home,
    extra: true,
    openaiCodex: true,
    anthropic: true,
    notify: msg => notices.push(msg),
    dialog(event) {
      if (event.method === 'select') {
        assert(!event.options.some(id => /^orchestrator(?:-(?:chatgpt|anthropic))?\//.test(id)))
      }
      return answers.shift()
    },
  })
  await rpc('prompt', { message: '/orchestrator-create' })
  assert.equal(notices.some(msg => msg.includes('already in use')), true)
})

test('stall limits work via env var and /orchestrator-stall-limit command', async t => {
  const failRead = { name: 'read', args: { path: 'missing.txt' } }

  const envRpc = session(t, [exitPlan, failRead, failRead, null], { stallLimit: 2 })
  await envRpc('set_model', { provider: 'orchestrator', modelId: 'astra-luna' })
  const envReplies = (await envRpc('prompt', { message: 'Fix file' })).filter(m => m.role === 'assistant')
  assert.deepEqual(envReplies.map(m => m.model.split('-').at(-1)), ['astra', 'luna', 'luna', 'astra'])
  assert.match(JSON.parse(envReplies.at(-1).content[0].text).user.at(-1), /2 consecutive executor tool rounds failed/)

  const invalidEnvRpc = session(t, [exitPlan, failRead, failRead, check, { answer: 'Recovered.' }], { stallLimit: 'invalid', plannerSignoff: 'off' })
  await invalidEnvRpc('set_model', { provider: 'orchestrator', modelId: 'astra-luna' })
  const invalidEnvReplies = (await invalidEnvRpc('prompt', { message: 'Recover' })).filter(m => m.role === 'assistant')
  assert.deepEqual(invalidEnvReplies.map(m => m.model.split('-').at(-1)), ['astra', 'luna', 'luna', 'luna', 'luna'])

  const notices = []
  const cmdRpc = session(t, [
    exitPlan, failRead, failRead, null,
    exitPlan, failRead, failRead, failRead, { answer: 'Done.' },
  ], { notify: msg => notices.push(msg), plannerSignoff: 'off' })
  await cmdRpc('set_model', { provider: 'orchestrator', modelId: 'astra-luna' })
  await cmdRpc('prompt', { message: '/orchestrator-stall-limit' })
  assert.match(notices.at(-1), /\b5\b/)

  await cmdRpc('prompt', { message: '/orchestrator-stall-limit 2' })
  const atTwoReplies = (await cmdRpc('prompt', { message: 'Stall at two' })).filter(m => m.role === 'assistant')
  assert.deepEqual(atTwoReplies.map(m => m.model.split('-').at(-1)), ['astra', 'luna', 'luna', 'astra'])
  assert.match(JSON.parse(atTwoReplies.at(-1).content[0].text).user.at(-1), /2 consecutive executor tool rounds failed/)

  await cmdRpc('prompt', { message: '/orchestrator-stall-limit invalid' })
  assert.match(notices.at(-1), /positive whole number or unlimited/i)
  await cmdRpc('prompt', { message: '/orchestrator-stall-limit' })
  assert.match(notices.at(-1), /\b2\b/)

  await cmdRpc('prompt', { message: '/orchestrator-stall-limit unlimited' })
  const unlimReplies = (await cmdRpc('prompt', { message: 'Never stall' })).filter(m => m.role === 'assistant')
  assert.deepEqual(unlimReplies.map(m => m.model.split('-').at(-1)), ['astra', 'luna', 'luna', 'luna', 'luna'])
})

test('planner exit_plan_mode effort controls executor thinking level capped at selected level', async t => {
  const failRead = { name: 'read', args: { path: 'missing.txt' } }
  const exitPlanWith = effort => ({ name: 'exit_plan_mode', args: { plan: 'Implement step.', effort } })

  const rpc = session(t, [
    exitPlanWith('low'), failRead, check, reviewPlan, exitPlanWith('medium'), null,
    exitPlan, null,
    exitPlanWith('high'), null,
    exitPlanWith('low'), null,
  ], { plannerSignoff: 'off' })
  await rpc('set_model', { provider: 'orchestrator', modelId: 'astra-luna' })
  await rpc('set_thinking_level', { level: 'high' })

  const p1 = assistantPayloads(await rpc('prompt', { message: 'Multi-step work' }))
  assert.deepEqual(p1.map(p => p.model.split('-').at(-1)), ['astra', 'luna', 'luna', 'luna', 'astra', 'luna'])
  assert.deepEqual(p1.map(p => p.effort), ['high', 'low', 'low', 'low', 'high', 'medium'])

  const p2 = assistantPayloads(await rpc('prompt', { message: 'New task without explicit effort' }))
  assert.deepEqual(p2.map(p => p.effort), ['high', 'high'])

  await rpc('set_thinking_level', { level: 'medium' })
  const p3 = assistantPayloads(await rpc('prompt', { message: 'Capped high to medium' }))
  assert.deepEqual(p3.map(p => p.effort), ['medium', 'medium'])

  const p4 = assistantPayloads(await rpc('prompt', { message: 'Lower than cap stays low' }))
  assert.deepEqual(p4.map(p => p.effort), ['medium', 'low'])

  const astraHighRpc = session(t, [exitPlanWith('low'), null], { plannerSignoff: 'off' })
  await astraHighRpc('set_model', { provider: 'orchestrator', modelId: 'astra-astra' })
  await astraHighRpc('set_thinking_level', { level: 'high' })
  const sameHigh = assistantPayloads(await astraHighRpc('prompt', { message: 'Same model high -> low' }))
  assert.deepEqual(sameHigh.map(p => p.effort), ['max', 'low'])

  const astraMedRpc = session(t, [exitPlanWith('high'), null], { plannerSignoff: 'off' })
  await astraMedRpc('set_model', { provider: 'orchestrator', modelId: 'astra-astra' })
  await astraMedRpc('set_thinking_level', { level: 'medium' })
  const sameMed = assistantPayloads(await astraMedRpc('prompt', { message: 'Same model medium capped' }))
  assert.deepEqual(sameMed.map(p => p.effort), ['xhigh', 'medium'])
})

test('review delegate pass is default on, toggleable via env var and /orchestrator-review, and stays static across phases', async t => {
  const envOffRpc = session(t, [exitPlan, null], { reviewDelegate: 'off', delegateTools: true })
  await envOffRpc('set_model', { provider: 'orchestrator', modelId: 'astra-luna' })
  const envOffPayloads = assistantPayloads(await envOffRpc('prompt', { message: 'Refactor' }))
  assert.equal(envOffPayloads[0].system, envOffPayloads[1].system)
  assert.match(envOffPayloads[0].system, /Do not prescribe read-only review delegates in the plan/i)
  assert.doesNotMatch(envOffPayloads[0].system, /For large or multi-file changes, include a single read-only reviewer delegate pass/i)

  const invalidEnvRpc = session(t, [exitPlan, null], { reviewDelegate: 'maybe', delegateTools: true })
  await invalidEnvRpc('set_model', { provider: 'orchestrator', modelId: 'astra-luna' })
  const invalidPayloads = assistantPayloads(await invalidEnvRpc('prompt', { message: 'Default on' }))
  assert.match(invalidPayloads[0].system, /For large or multi-file changes, include a single read-only reviewer delegate pass/i)

  const notices = []
  const cmdRpc = session(t, [exitPlan, null, exitPlan, null, exitPlan, null], { notify: msg => notices.push(msg), delegateTools: true, plannerSignoff: 'off' })
  await cmdRpc('set_model', { provider: 'orchestrator', modelId: 'astra-luna' })
  await cmdRpc('prompt', { message: '/orchestrator-review' })
  assert.match(notices.at(-1), /\bon\b/i)

  const onPayloads = assistantPayloads(await cmdRpc('prompt', { message: 'First refactor' }))
  assert.equal(onPayloads[0].system, onPayloads[1].system)
  assert.match(onPayloads[0].system, /For large or multi-file changes, include a single read-only reviewer delegate pass/i)

  await cmdRpc('prompt', { message: '/orchestrator-review off' })
  assert.match(notices.at(-1), /\boff\b/i)
  const offPayloads = assistantPayloads(await cmdRpc('prompt', { message: 'Second refactor' }))
  assert.equal(offPayloads[0].system, offPayloads[1].system)
  assert.match(offPayloads[0].system, /Do not prescribe read-only review delegates in the plan/i)

  await cmdRpc('prompt', { message: '/orchestrator-review invalid' })
  assert.match(notices.at(-1), /on or off/i)
  await cmdRpc('prompt', { message: '/orchestrator-review' })
  assert.match(notices.at(-1), /\boff\b/i)

  await cmdRpc('prompt', { message: '/orchestrator-review on' })
  const restoredPayloads = assistantPayloads(await cmdRpc('prompt', { message: 'Third refactor' }))
  assert.equal(restoredPayloads[0].system, restoredPayloads[1].system)
  assert.match(restoredPayloads[0].system, /For large or multi-file changes, include a single read-only reviewer delegate pass/i)
})

test('ctx_execute exit=1 soft-fail with isError=false counts toward stall limit', async t => {
  const ctxSoftFail = { name: 'ctx_execute', args: { code: 'npm test', success: true, text: 'exit 1 · 42 B\nfailed' } }
  const rpc = session(t, [exitPlan, ctxSoftFail, ctxSoftFail, null], { stallLimit: 2 })
  await rpc('set_model', { provider: 'orchestrator', modelId: 'astra-luna' })
  const replies = (await rpc('prompt', { message: 'Run failing tests' })).filter(m => m.role === 'assistant')
  assert.deepEqual(replies.map(m => m.model.split('-').at(-1)), ['astra', 'luna', 'luna', 'astra'])
  assert.match(JSON.parse(replies.at(-1).content[0].text).user.at(-1), /2 consecutive executor tool rounds failed/)
})

test('settings persist in orchestrator.json across sessions and env vars take precedence', async t => {
  const home = temporaryHome('orchestrator-config-persist-')
  const notices = []
  const first = session(t, [], { home, notify: msg => notices.push(msg) })
  await first('prompt', { message: '/orchestrator-limit 3' })
  await first('prompt', { message: '/orchestrator-stall-limit 2' })
  await first('prompt', { message: '/orchestrator-review off' })
  await first('prompt', { message: '/orchestrator-signoff off' })
  await first('prompt', { message: '/orchestrator-checkin 5' })

  const saved = JSON.parse(readFileSync(join(home, 'agent', 'orchestrator.json'), 'utf8'))
  assert.deepEqual(saved, { schemaVersion: 1, maxAttempts: 3, stallLimit: 2, reviewDelegate: false, plannerSignoff: false, checkinMinutes: 5 })

  const secondNotices = []
  const second = session(t, [], { home, notify: msg => secondNotices.push(msg), delegateTools: true })
  await second('prompt', { message: '/orchestrator-limit' })
  assert.match(secondNotices.at(-1), /\b3\b/)
  await second('prompt', { message: '/orchestrator-stall-limit' })
  assert.match(secondNotices.at(-1), /\b2\b/)
  await second('prompt', { message: '/orchestrator-review' })
  assert.match(secondNotices.at(-1), /\boff\b/i)
  await second('prompt', { message: '/orchestrator-signoff' })
  assert.match(secondNotices.at(-1), /\boff\b/i)
  await second('prompt', { message: '/orchestrator-checkin' })
  assert.match(secondNotices.at(-1), /\b5m\b/i)

  const envOverrideNotices = []
  const envRpc = session(t, [], { home, stallLimit: 6, reviewDelegate: 'on', plannerSignoff: 'on', checkinMinutes: 'off', notify: msg => envOverrideNotices.push(msg), delegateTools: true })
  await envRpc('prompt', { message: '/orchestrator-stall-limit' })
  assert.match(envOverrideNotices.at(-1), /\b6\b/)
  await envRpc('prompt', { message: '/orchestrator-review' })
  assert.match(envOverrideNotices.at(-1), /\bon\b/i)
  await envRpc('prompt', { message: '/orchestrator-signoff' })
  assert.match(envOverrideNotices.at(-1), /\bon\b/i)
  await envRpc('prompt', { message: '/orchestrator-checkin' })
  assert.match(envOverrideNotices.at(-1), /\boff\b/i)
})

test('edit-fail command thrash loop stalls even with intervening edit successes', async t => {
  const failCmd = { name: 'bash', args: { command: 'exit 1' } }
  const writeOk = { name: 'write', args: { path: 'a.txt', content: 'v1' } }
  const rpc = session(t, [exitPlan, failCmd, writeOk, failCmd, null], { stallLimit: 2 })
  await rpc('set_model', { provider: 'orchestrator', modelId: 'astra-luna' })
  const replies = (await rpc('prompt', { message: 'Fix build' })).filter(m => m.role === 'assistant')
  assert.deepEqual(replies.map(m => m.model.split('-').at(-1)), ['astra', 'luna', 'luna', 'luna', 'astra'])
  assert.match(JSON.parse(replies.at(-1).content[0].text).user.at(-1), /2 failing command runs without a passing command/)
  const { last } = await rpc('prompt', { message: '/orchestrator-stats json' })
  assert.equal(last.stallEscalations, 1)
})

test('tool-aware static prompt omits delegate and ctx_search clauses when those tools are absent', async t => {
  const vanillaRpc = session(t, [exitPlan, null])
  await vanillaRpc('set_model', { provider: 'orchestrator', modelId: 'astra-luna' })
  const vanillaPayloads = assistantPayloads(await vanillaRpc('prompt', { message: 'Edit code' }))
  assert.equal(vanillaPayloads[0].system, vanillaPayloads[1].system)
  assert.doesNotMatch(vanillaPayloads[0].system, /reviewer delegate pass/i)
  assert.doesNotMatch(vanillaPayloads[0].system, /ctx_search/i)

  const fullRpc = session(t, [exitPlan, null], { delegateTools: true, contextSearch: true })
  await fullRpc('set_model', { provider: 'orchestrator', modelId: 'astra-luna' })
  const fullPayloads = assistantPayloads(await fullRpc('prompt', { message: 'Edit code' }))
  assert.equal(fullPayloads[0].system, fullPayloads[1].system)
  assert.match(fullPayloads[0].system, /reviewer delegate pass/i)
  assert.match(fullPayloads[0].system, /ctx_search/i)
})

test('parallel codemode reviewers guard verification until the last reviewer finishes', async t => {
  const launch = { name: 'codemode', args: { code: `
    await Promise.all(['gameplay', 'operations'].map(task =>
      tools.acp_delegate({ agent: 'reviewer', async: true, task, runId: 'del_' + task })))
  ` } }
  const wait = runId => ({ name: 'codemode', args: { code: `await tools.acp_delegate_wait({ runId: '${runId}' })` } })
  const command = { name: 'codemode', args: { code: "await tools.bash({ command: 'printf inspected' })" } }
  const rpc = session(t, [
    exitPlan, launch, wait('del_gameplay'), command, wait('del_operations'), command, null, null,
  ], { delegateTools: true, stallLimit: 1 })
  await rpc('set_model', { provider: 'orchestrator', modelId: 'astra-luna' })
  const messages = await rpc('prompt', { message: 'Review gameplay and operations' })
  const results = messages.filter(m => m.role === 'toolResult')
  const scripts = results.filter(r => r.toolName === 'codemode')
  assert.deepEqual(scripts.map(r => r.isError), [false, false, true, false, false])
  const warning = scripts[2].content.map(c => c.text).join('\n')
  assert.match(warning, /del_operations/)
  assert.doesNotMatch(warning, /del_gameplay/)
  assert.equal(messages.at(-1).model, 'chatgpt/gpt-6.10-astra')
})

test('pending-delegate block-once guard protects pre-gate reviewer and request_plan_review without stalling', async t => {
  const spawnReviewer = { name: 'acp_delegate', args: { agent: 'reviewer', task: 'Review diff', runId: 'del_rev_rpc' } }
  const waitReviewer = { name: 'acp_delegate_wait', args: { runId: 'del_rev_rpc', timeout: 180000, status: 'completed' } }
  const spawnWorker = { name: 'acp_delegate', args: { agent: 'worker', task: 'Implement', runId: 'del_wrk_rpc' } }
  const buildCmd = { name: 'bash', args: { command: 'printf built' } }

  const rpc = session(t, [
    exitPlan,
    spawnReviewer,
    buildCmd,       // blocked once by pending reviewer (policy denial, does NOT stall even at stallLimit=1)
    waitReviewer,   // clears pending reviewer
    buildCmd,       // succeeds now
    spawnWorker,
    reviewPlan,     // blocked once by pending worker
    reviewPlan,     // second attempt passes through so hung delegate never deadlocks
    null,
  ], { delegateTools: true, stallLimit: 1 })
  await rpc('set_model', { provider: 'orchestrator', modelId: 'astra-luna' })
  const messages = await rpc('prompt', { message: 'Ship change' })
  const results = messages.filter(m => m.role === 'toolResult')
  // Check first buildCmd was blocked, second succeeded
  const bashResults = results.filter(r => r.toolName === 'bash')
  assert.equal(bashResults.length, 2)
  assert.equal(bashResults[0].isError, true)
  assert.match(bashResults[0].content[0].text, /Pre-gate reviewer delegate/i)
  assert.equal(bashResults[1].isError, false)

  // Check first request_plan_review was blocked, second succeeded and returned to planner
  const reviewResults = results.filter(r => r.toolName === 'request_plan_review')
  assert.equal(reviewResults.length, 2)
  assert.equal(reviewResults[0].isError, true)
  assert.match(reviewResults[0].content[0].text, /Pending background delegate/i)
  assert.equal(reviewResults[1].isError, false)
  assert.equal(messages.filter(m => m.role === 'assistant').at(-1).model, 'chatgpt/gpt-6.10-astra')

  const { last } = await rpc('prompt', { message: '/orchestrator-stats json' })
  assert.equal(last.blocked, 2)
  assert.equal(last.exitPlanHandoffs, 1)
  assert.equal(last.reviewEscalations, 1)
  assert.equal(last.stallEscalations, 0)
})

test('stats report cost, estimated savings, effort counts, and live status bar updates cleanly', async t => {
  const statuses = []
  const exitLow = { name: 'exit_plan_mode', args: { plan: 'Run check.', effort: 'low' } }
  const rpc = session(t, [exitLow, check, null, null], {
    modelCosts: true,
    plannerSignoff: 'off',
    onStatus: s => statuses.push(s),
  })
  await rpc('set_model', { provider: 'orchestrator', modelId: 'astra-luna' })
  await rpc('set_thinking_level', { level: 'high' })
  await rpc('prompt', { message: 'Verify repo' })

  const { last } = await rpc('prompt', { message: '/orchestrator-stats json' })
  assert.ok(last.cost > 0)
  assert.ok(last.plannerEquivalentCost > last.cost)
  assert.ok(last.estimatedSavingsPct > 0.5)
  assert.deepEqual(last.effortCounts, { low: 1 })
  assert.equal(last.exitPlanHandoffs, 1)
  assert.equal(last.reviewEscalations, 0)

  assert.equal(statuses.some(s => s.key === 'orchestrator' && s.text?.includes('PLAN')), true)
  assert.equal(statuses.some(s => s.key === 'orchestrator' && s.text?.includes('EXEC (low)')), true)

  await rpc('set_model', { provider: 'litellm', modelId: 'chatgpt/gpt-6.2-sol' })
  assert.equal(statuses.at(-1).key, 'orchestrator')
  assert.equal(statuses.at(-1).text, undefined)
})

test('orchestrator-replan switches from execute to plan preserving handoffs and reload preserves delegate notice in execute', async t => {
  const notices = []
  const rpc = session(t, [null, null], { notify: msg => notices.push(msg) })
  await rpc('set_model', { provider: 'orchestrator', modelId: 'astra-luna' })

  // Already in plan mode with no reason -> info only
  await rpc('prompt', { message: '/orchestrator-replan' })
  assert.match(notices.at(-1), /Already in plan mode/i)

  // Seed execute state (simulating mid-execute /reload where requestActive=false)
  await rpc('prompt', { message: '/test-seed-execute' })
  // Incoming ACP delegate notice should stay in execute (Luna), NOT reset to plan (Astra)
  const delegateMsg = '[acp_delegate completed] **reviewer** (runId `del_reload_1`, exit 0)\nThis is an automated system notification, NOT a user message.'
  const afterNotice = await rpc('prompt', { message: delegateMsg })
  assert.equal(afterNotice.filter(m => m.role === 'assistant')[0].model, 'chatgpt/gpt-6-luna')

  // Now /orchestrator-replan forces return to Plan mode (Astra) with [plan review]
  const replanMsgs = await rpc('prompt', { message: '/orchestrator-replan Change approach', expectTurn: true })
  const replanAssistant = replanMsgs.filter(m => m.role === 'assistant')[0]
  assert.equal(replanAssistant.model, 'chatgpt/gpt-6.10-astra')
  assert.match(JSON.parse(replanAssistant.content[0].text).user.at(-1), /User requested replan: Change approach/)

  // On a direct model, /orchestrator-replan reports error
  await rpc('set_model', { provider: 'litellm', modelId: 'chatgpt/gpt-6.2-sol' })
  await rpc('prompt', { message: '/orchestrator-replan' })
  assert.match(notices.at(-1), /Select an orchestrator model first/i)
})

test('custom pairs support rename and delete including when currently selected', async t => {
  const home = temporaryHome('pair-rename-delete-')
  const notices = []
  const answers = [
    customPlanner, customExecutor, 'Alpha Team',
    // Rename Alpha Team -> Beta Team
    'Rename', 'Beta Team', true,
    // Delete Beta Team
    'Delete', true,
  ]
  const rpc = session(t, [exitPlan, null], {
    home,
    extra: true,
    plannerSignoff: 'off',
    notify: msg => notices.push(msg),
    dialog(event) {
      if (event.options?.[0]?.includes('Alpha Team') || event.options?.[0]?.includes('Beta Team')) {
        return event.options[0]
      }
      return answers.shift()
    },
  })

  await rpc('prompt', { message: '/orchestrator-create' })
  await rpc('set_model', { provider: 'orchestrator', modelId: 'alpha-team' })

  // Rename active custom pair
  await rpc('prompt', { message: '/orchestrator-pairs' })
  const afterRenameModels = (await rpc('get_available_models')).models
  assert.equal(afterRenameModels.some(m => m.provider === 'orchestrator' && m.id === 'alpha-team'), false)
  assert.equal(afterRenameModels.some(m => m.provider === 'orchestrator' && m.id === 'beta-team'), true)
  assert.deepEqual(readdirSync(join(home, 'agent', 'orchestrator-pairs')), ['beta-team.json'])

  // Active model should have migrated to orchestrator/beta-team and still work!
  const msgs = await rpc('prompt', { message: 'Run after rename' })
  assert.deepEqual(msgs.filter(m => m.role === 'assistant').map(m => m.provider + '/' + m.model), [customPlanner, customExecutor])

  // Delete active custom pair
  await rpc('prompt', { message: '/orchestrator-pairs' })
  const afterDeleteModels = (await rpc('get_available_models')).models
  assert.equal(afterDeleteModels.some(m => m.provider === 'orchestrator' && m.id === 'beta-team'), false)
  assert.deepEqual(readdirSync(join(home, 'agent', 'orchestrator-pairs')), [])
  assert.equal(notices.some(n => /Deleted orchestrator\/beta-team/i.test(n)), true)
})

test('orchestrator-tune-plugins checks, confirms, and applies recommended plugin settings idempotently', async t => {
  const home = temporaryHome('orchestrator-tune-rpc-')
  const agentDir = join(home, 'agent')
  const biliDir = join(home, '.config', 'billion-context')
  mkdirSync(agentDir, { recursive: true })
  mkdirSync(biliDir, { recursive: true })
  writeFileSync(join(agentDir, 'settings.json'), JSON.stringify({
    packages: [
      '/opt/paseo-pi/node_modules/pi-provider-litellm',
      '/opt/paseo-pi/node_modules/billion-context',
      '/opt/paseo-pi/node_modules/context-mode',
    ],
    compaction: { enabled: true },
  }, null, 2))
  writeFileSync(join(biliDir, 'billion-context.json'), JSON.stringify({
    compress: { nudgeGrowthTokens: 50000 },
  }, null, 2))

  const notices = []
  const confirms = [false, true]
  const rpc = session(t, [], {
    home,
    notify: msg => notices.push(msg),
    dialog(event) {
      assert.equal(event.method, 'confirm')
      return confirms.shift()
    },
  })

  await rpc('prompt', { message: '/orchestrator-tune-plugins badarg' })
  assert.match(notices.at(-1), /Use \/orchestrator-tune-plugins \[check\|apply\]/)

  // Dry-run check leaves files untouched
  await rpc('prompt', { message: '/orchestrator-tune-plugins check' })
  assert.match(notices.at(-1), /Recommended plugin settings:/)
  assert.match(notices.at(-1), /compaction\.enabled/)
  assert.equal(JSON.parse(readFileSync(join(agentDir, 'settings.json'), 'utf8')).compaction.enabled, true)

  // Declining confirmation leaves files untouched
  await rpc('prompt', { message: '/orchestrator-tune-plugins' })
  assert.match(notices.at(-1), /No plugin settings were changed/)
  assert.equal(JSON.parse(readFileSync(join(agentDir, 'settings.json'), 'utf8')).compaction.enabled, true)

  // Accepting confirmation writes recommended settings
  await rpc('prompt', { message: '/orchestrator-tune-plugins' })
  assert.match(notices.at(-1), /Updated 2 file\(s\)/)
  const settings = JSON.parse(readFileSync(join(agentDir, 'settings.json'), 'utf8'))
  assert.equal(settings.compaction.enabled, false)
  assert.equal(settings.litellm.skills.enabled, false)
  assert.deepEqual(settings.contextMode.excludeTools, ['codemode'])
  const bili = JSON.parse(readFileSync(join(biliDir, 'billion-context.json'), 'utf8'))
  assert.equal(bili.compress.nudgeGrowthTokens, 130000)
  assert.equal(bili.compress.reconcile, 'off')
  assert.equal(bili.pi.subagents.displayUsage, 'merged')

  // Second run reports already optimal
  await rpc('prompt', { message: '/orchestrator-tune-plugins apply' })
  assert.match(notices.at(-1), /already match recommendations/i)
})

test('virtual pairs expose the lower contextWindow and maxTokens of their backing models and sync to billion-context', async t => {
  const home = temporaryHome('orchestrator-window-limits-')
  const agentDir = join(home, 'agent')
  const biliDir = join(home, '.config', 'billion-context')
  mkdirSync(agentDir, { recursive: true })
  mkdirSync(biliDir, { recursive: true })
  writeFileSync(join(agentDir, 'settings.json'), JSON.stringify({
    packages: ['/opt/paseo-pi/node_modules/billion-context'],
    compaction: { enabled: false },
  }, null, 2))
  writeFileSync(join(biliDir, 'billion-context.json'), JSON.stringify({
    providers: {},
    compress: { nudgeGrowthTokens: 130000 },
    pi: { subagents: { displayUsage: 'merged' } },
  }, null, 2))

  const rpc = session(t, [], { home, extra: true })
  const { models } = await rpc('get_available_models')
  // astra (272k / 128k) + luna (272k / 64k) => 272k / 64k
  const astraLuna = models.find(m => m.provider === 'orchestrator' && m.id === 'astra-luna')
  assert.equal(astraLuna.contextWindow, 272000)
  assert.equal(astraLuna.maxTokens, 64000)
  // astra (272k / 128k) + sol (500k / 128k) => min contextWindow = 272k, maxTokens = 128k
  const astraSol = models.find(m => m.provider === 'orchestrator' && m.id === 'astra-sol')
  assert.equal(astraSol.contextWindow, 272000)
  assert.equal(astraSol.maxTokens, 128000)
  // sol (500k / 128k) + luna (272k / 64k) => min contextWindow = 272k, maxTokens = 64k
  const solLuna = models.find(m => m.provider === 'orchestrator' && m.id === 'sol-luna')
  assert.equal(solLuna.contextWindow, 272000)
  assert.equal(solLuna.maxTokens, 64000)

  // Selecting astra-sol (272k vs 500k) and running /orchestrator-tune-plugins apply caps sol to 272k (the lower of the pair)
  await rpc('set_model', { provider: 'orchestrator', modelId: 'astra-sol' })
  await rpc('prompt', { message: '/orchestrator-tune-plugins apply' })
  const bili = JSON.parse(readFileSync(join(biliDir, 'billion-context.json'), 'utf8'))
  const providerModels = bili.providers['https://unused.invalid']?.models ?? {}
  assert.equal(providerModels['chatgpt/gpt-6.10-astra']?.context, 272000)
  assert.equal(providerModels['chatgpt/gpt-6.10-sol']?.context, 272000)
})

test('orchestrated acp_delegate_wait expands truncated output inline while direct models stay untouched', async t => {
  const dir = temporaryHome('orchestrator-delegate-out-')
  const outFile = join(dir, 'del_expand.out')
  const fullBody = 'Full researcher findings:\n' + 'Z'.repeat(1200)
  writeFileSync(outFile, fullBody, 'utf8')
  const truncatedText = [
    'Delegate **researcher** (runId `del_expand`) completed (exit 0)',
    '',
    'Task: Research feature',
    '',
    `Full result: \`${outFile}\``,
    '(use the `read` tool to open it if you need the details)',
    '',
    'Output:',
    '~~~',
    fullBody.slice(0, 499) + '…',
    '~~~',
    '',
  ].join('\n')
  const waitCall = {
    name: 'acp_delegate_wait',
    args: { runId: 'del_expand', status: 'completed', file: outFile, preview: fullBody, previewTruncated: false, text: truncatedText },
  }

  const rpc = session(t, [waitCall, null, waitCall, null], { delegateTools: true })
  await rpc('set_model', { provider: 'orchestrator', modelId: 'astra-luna' })
  const orchestratedMsgs = await rpc('prompt', { message: 'Check delegate output' })
  const orchestratedWait = orchestratedMsgs.find(m => m.role === 'toolResult' && m.toolName === 'acp_delegate_wait')
  assert.ok(orchestratedWait.content[0].text.includes(fullBody))
  assert.match(orchestratedWait.content[0].text, /complete output included inline below/)

  await rpc('set_model', { provider: 'litellm', modelId: 'chatgpt/gpt-6.10-astra' })
  const directMsgs = await rpc('prompt', { message: 'Direct check' })
  const directWait = directMsgs.find(m => m.role === 'toolResult' && m.toolName === 'acp_delegate_wait')
  assert.equal(directWait.content[0].text, truncatedText)
})

test('executor text reply after unresolved tool failure bounces back to plan mode instead of surrendering', async t => {
  const failRead = { name: 'read', args: { path: 'missing.txt' } }
  const failCmd = { name: 'bash', args: { command: 'exit 1' } }
  const writeOk = { name: 'write', args: { path: 'fixed.txt', content: 'ok' } }

  // 1. Executor fails twice (< stallLimit=5) then gives up with a text reply -> bounced to planner, which recovers cleanly and signs off
  const rpc = session(t, [
    exitPlan,
    failRead,
    failRead,
    { answer: 'I could not find the file.' },
    exitPlan,
    check,
    { answer: 'Completed after planner rescue.' },
    { answer: 'Planner verified final reply.' },
  ])
  await rpc('set_model', { provider: 'orchestrator', modelId: 'astra-luna' })
  const replies = (await rpc('prompt', { message: 'Diagnose and fix' })).filter(m => m.role === 'assistant')
  assert.deepEqual(replies.map(m => m.model.split('-').at(-1)), ['astra', 'luna', 'luna', 'luna', 'astra', 'luna', 'luna', 'astra'])
  assert.match(JSON.parse(replies[4].content[0].text).user.at(-1), /unresolved tool failure/i)
  const { last } = await rpc('prompt', { message: '/orchestrator-stats json' })
  assert.equal(last.stallEscalations, 1)

  // 2. Failing command followed by unverified edit and text reply (commandFailures > 0) also bounces back to planner
  const unverifiedRpc = session(t, [
    exitPlan,
    failCmd,
    writeOk,
    { answer: 'Fixed without re-running command.' },
    null,
  ])
  await unverifiedRpc('set_model', { provider: 'orchestrator', modelId: 'astra-luna' })
  const unverifiedReplies = (await unverifiedRpc('prompt', { message: 'Fix failing command' })).filter(m => m.role === 'assistant')
  assert.deepEqual(unverifiedReplies.map(m => m.model.split('-').at(-1)), ['astra', 'luna', 'luna', 'luna', 'astra'])
  assert.match(JSON.parse(unverifiedReplies.at(-1).content[0].text).user.at(-1), /unresolved tool failure/i)
})

test('planner sign-off returns clean completions to planner and toggles via /orchestrator-signoff', async t => {
  const exitLow = { name: 'exit_plan_mode', args: { plan: 'Edit file and verify.', effort: 'low' } }
  const notices = []
  const rpc = session(t, [
    // 1. Default sign-off ON: low handoff returns to Astra for final reply without counting as a stall
    exitLow, check, { answer: 'Implemented and verified.' }, null,
    // 2. After /orchestrator-signoff off: low handoff finishes directly on Luna
    exitLow, check, { answer: 'Direct executor reply.' },
  ], { notify: msg => notices.push(msg) })
  await rpc('set_model', { provider: 'orchestrator', modelId: 'astra-luna' })

  const r1Msgs = await rpc('prompt', { message: 'Implement feature' })
  const r1Exit = r1Msgs.find(m => m.role === 'toolResult' && m.toolName === 'exit_plan_mode')
  assert.equal(r1Exit.content[0].text, EXIT_PLAN_RESULT_TEXT)
  const r1 = r1Msgs.filter(m => m.role === 'assistant')
  assert.deepEqual(r1.map(m => m.model.split('-').at(-1)), ['astra', 'luna', 'luna', 'astra'])
  assert.match(JSON.parse(r1[3].content[0].text).user.at(-1), /Do not re-run verification commands whose passing output is already visible/i)
  const { last } = await rpc('prompt', { message: '/orchestrator-stats json' })
  assert.equal(last.stallEscalations, 0)

  await rpc('prompt', { message: '/orchestrator-signoff off' })
  assert.match(notices.at(-1), /\boff\b/i)
  const r2 = (await rpc('prompt', { message: 'Implement with sign-off off' })).filter(m => m.role === 'assistant')
  assert.deepEqual(r2.map(m => m.model.split('-').at(-1)), ['astra', 'luna', 'luna'])
})

test('execute mode blocks tool_search and researcher delegates while allowing them in plan mode and allowing reviewer/worker in execute', async t => {
  const searchTools = { name: 'tool_search', args: { query: 'sonarr' } }
  const spawnResearcher = { name: 'acp_delegate', args: { agent: 'researcher', task: 'Look up docs', runId: 'del_res_blk' } }
  const spawnWorker = { name: 'acp_delegate', args: { agent: 'worker', task: 'Run task', runId: 'del_wrk_ok' } }
  const waitWorker = { name: 'acp_delegate_wait', args: { runId: 'del_wrk_ok', status: 'completed' } }

  const rpc = session(t, [
    searchTools,      // allowed in plan mode
    exitPlan,
    searchTools,      // blocked in execute mode (policy denial -> does not stall)
    spawnResearcher,  // blocked in execute mode (policy denial -> does not stall)
    spawnWorker,      // allowed in execute mode
    waitWorker,
    { answer: 'Done.' },
  ], { delegateTools: true, stallLimit: 1, plannerSignoff: 'off' })
  await rpc('set_model', { provider: 'orchestrator', modelId: 'astra-luna' })
  const msgs = await rpc('prompt', { message: 'Work with tool guards' })
  const results = msgs.filter(m => m.role === 'toolResult')

  const searchResults = results.filter(r => r.toolName === 'tool_search')
  assert.equal(searchResults.length, 2)
  assert.equal(searchResults[0].isError, false)
  assert.equal(searchResults[1].isError, true)
  assert.match(searchResults[1].content[0].text, /plan mode/i)

  const delegateResults = results.filter(r => r.toolName === 'acp_delegate')
  assert.equal(delegateResults.length, 2)
  assert.equal(delegateResults[0].isError, true)
  assert.match(delegateResults[0].content[0].text, /Researcher delegates are only available in plan mode/i)
  assert.equal(delegateResults[1].isError, false)
  assert.equal(msgs.at(-1).model, 'chatgpt/gpt-6-luna')
})

test('timed planner check-in interrupts long execute runs and toggles via /orchestrator-checkin', async t => {
  const slowCheck = { name: 'bash', args: { command: 'sleep 0.25 && printf ticked' } }
  const notices = []
  // 0.003 min = 180ms so sleep 0.25 triggers one check-in while a quick check does not
  const rpc = session(t, [
    // 1. Timed check-in fires after slowCheck, returns to Astra (not counted as stall), Astra hands back, Luna completes, Astra signs off
    exitPlan, slowCheck, exitPlan, check, { answer: 'Done.' }, { answer: 'Final reply.' },
    // 2. /orchestrator-checkin off disables check-in
    exitPlan, slowCheck, { answer: 'Done without check-in.' }, { answer: 'Signed off.' },
  ], { checkinMinutes: 0.003, notify: msg => notices.push(msg) })
  await rpc('set_model', { provider: 'orchestrator', modelId: 'astra-luna' })

  const r1 = (await rpc('prompt', { message: 'Long work' })).filter(m => m.role === 'assistant')
  assert.deepEqual(r1.map(m => m.model.split('-').at(-1)), ['astra', 'luna', 'astra', 'luna', 'luna', 'astra'])
  assert.match(JSON.parse(r1[2].content[0].text).user.at(-1), /Scheduled progress check-in/i)
  assert.match(JSON.parse(r1[2].content[0].text).user.at(-1), /terse delta handoff/i)
  const { last } = await rpc('prompt', { message: '/orchestrator-stats json' })
  assert.equal(last.stallEscalations, 0)

  await rpc('prompt', { message: '/orchestrator-checkin off' })
  assert.match(notices.at(-1), /\boff\b/i)
  const r2 = (await rpc('prompt', { message: 'No check-in' })).filter(m => m.role === 'assistant')
  assert.deepEqual(r2.map(m => m.model.split('-').at(-1)), ['astra', 'luna', 'luna', 'astra'])
})

test('plan mode blocks exit_plan_mode once while plan-launched delegates are pending and async notices expand inline', async t => {
  const dir = temporaryHome('orchestrator-async-notice-')
  const outFile = join(dir, 'del_plan_rev.out')
  const fullBody = 'Reviewer findings:\n- No P1 issues\n' + 'R'.repeat(600)
  writeFileSync(outFile, fullBody, 'utf8')
  const asyncNotice = [
    '[acp_delegate completed] **reviewer** (runId `del_plan_rev`, exit 0) No delegates are currently running. This is an automated system notification, NOT a user message.',
    '',
    'Task: Review diff',
    '',
    `Full result: \`${outFile}\``,
    '(use the `read` tool to open it if you need the details)',
    '',
  ].join('\n')

  const spawnReviewer = { name: 'acp_delegate', args: { agent: 'reviewer', task: 'Review diff', runId: 'del_plan_rev' } }
  const waitReviewer = { name: 'acp_delegate_wait', args: { runId: 'del_plan_rev', status: 'completed' } }
  const rpc = session(t, [
    spawnReviewer,
    exitPlan,         // blocked once while del_plan_rev is still pending in plan mode
    waitReviewer,     // clears pending reviewer
    exitPlan,         // succeeds now
    { answer: 'Done.' },
    { answer: 'Signed off.' },
    null,             // receives asyncNotice expanded inline
  ], { delegateTools: true })
  await rpc('set_model', { provider: 'orchestrator', modelId: 'astra-luna' })

  const msgs = await rpc('prompt', { message: 'Review before editing' })
  const exitResults = msgs.filter(m => m.role === 'toolResult' && m.toolName === 'exit_plan_mode')
  assert.equal(exitResults.length, 2)
  assert.equal(exitResults[0].isError, true)
  assert.match(exitResults[0].content[0].text, /del_plan_rev/)
  assert.equal(exitResults[1].isError, false)

  // Async delegate completion notice gets expanded inline in context for orchestrated models
  const noticePayloads = assistantPayloads(await rpc('prompt', { message: asyncNotice }))
  assert.equal(noticePayloads.length, 1)
  assert.ok(noticePayloads[0].user.at(-1).includes(fullBody))
  assert.match(noticePayloads[0].user.at(-1), /complete output included inline below/)
})

test('executor provider error (e.g. invalid_prompt) bounces back to plan mode without looping on planner errors', async t => {
  const rpc = session(t, [
    // 1. Executor hits non-retryable provider error -> bounced to Astra via agent_before_settle, Astra recovers
    exitPlan,
    { answer: 'leaked cot', error: 'invalid_prompt: flagged reasoning leak' },
    null,
    // 2. Planner itself hitting provider error does NOT loop
    { answer: '', error: 'invalid_prompt: planner error' },
  ])
  await rpc('set_model', { provider: 'orchestrator', modelId: 'astra-luna' })

  const r1 = (await rpc('prompt', { message: 'Run release' })).filter(m => m.role === 'assistant')
  assert.deepEqual(r1.map(m => m.model.split('-').at(-1)), ['astra', 'luna', 'astra'])
  assert.equal(r1[1].stopReason, 'error')
  assert.match(JSON.parse(r1[2].content[0].text).user.at(-1), /provider error.*invalid_prompt/i)
  const { last } = await rpc('prompt', { message: '/orchestrator-stats json' })
  assert.equal(last.stallEscalations, 1)

  const r2 = (await rpc('prompt', { message: 'Planner error check' })).filter(m => m.role === 'assistant')
  assert.deepEqual(r2.map(m => m.model.split('-').at(-1)), ['astra'])
  assert.equal(r2[0].stopReason, 'error')
})

test('zero-progress execute stops avoid bogus sign-off, trip circuit breaker, and reset on real tool progress', async t => {
  const rpc = session(t, [
    // Request 1: Luna calls exit_plan_mode in Execute (denied), stops text-only (0 real tools) -> diagnostic bounce (1/2)
    // Astra retries exit_plan_mode -> Luna stops text-only again (0 real tools) -> circuit-breaker bounce (2/2)
    // Astra attempts exit_plan_mode a 3rd time -> hard-blocked by zero-progress loop guard -> Astra replies to user
    exitPlan,
    exitPlan,
    { answer: 'The harness refuses exit_plan_mode.' },
    exitPlan,
    { answer: 'Still cannot exit plan mode.' },
    exitPlan,
    null,
    // Request 2 (new user prompt resets guard): 1 zero-progress bounce, then retry runs a real tool -> normal sign-off
    exitPlan,
    { answer: 'Ready to execute.' },
    exitPlan,
    check,
    { answer: 'Ran check successfully.' },
    null,
  ])
  await rpc('set_model', { provider: 'orchestrator', modelId: 'astra-luna' })

  const r1Msgs = await rpc('prompt', { message: 'Apply world patch' })
  const r1Replies = r1Msgs.filter(m => m.role === 'assistant')
  assert.deepEqual(
    r1Replies.map(m => m.model.split('-').at(-1)),
    ['astra', 'luna', 'luna', 'astra', 'luna', 'astra', 'astra'],
  )

  const r1ExitResults = r1Msgs.filter(m => m.role === 'toolResult' && m.toolName === 'exit_plan_mode')
  assert.deepEqual(r1ExitResults.map(m => m.isError), [false, true, false, true])
  // Blocked exit_plan_mode in Execute clarifies Execute mode is already active
  assert.match(r1ExitResults[1].content[0].text, /already in Execute mode/i)
  // 3rd exit_plan_mode in Plan is hard-blocked by circuit-breaker
  assert.match(r1ExitResults[3].content[0].text, /zero-progress/i)

  // Both bounces inject diagnostic [plan review] messages (NOT "Executor finished the planned work")
  const finalUserMsgs = JSON.parse(r1Replies.at(-1).content[0].text).user
  const reviews1 = finalUserMsgs.filter(u => /stopped without running any tools/i.test(u))
  assert.equal(reviews1.length, 2)
  assert.match(reviews1[0], /exit_plan_mode/i)
  assert.match(reviews1[0], /1\/2/)
  assert.doesNotMatch(reviews1[0], /Executor finished the planned work/i)
  assert.match(reviews1[1], /circuit-breaker/i)
  assert.equal(finalUserMsgs.some(u => /Executor finished the planned work/i.test(u)), false)

  const { last: stats1 } = await rpc('prompt', { message: '/orchestrator-stats json' })
  assert.equal(stats1.stallEscalations, 2)

  // Request 2: new user turn resets circuit-breaker; real tool progress clears counter and produces normal sign-off
  const r2Msgs = await rpc('prompt', { message: 'Try again cleanly' })
  const r2Replies = r2Msgs.filter(m => m.role === 'assistant')
  assert.deepEqual(r2Replies.map(m => m.model.split('-').at(-1)), ['astra', 'luna', 'astra', 'luna', 'luna', 'astra'])
  assert.match(JSON.parse(r2Replies.at(-1).content[0].text).user.at(-1), /Executor finished the planned work/i)
})

test('zero-progress retry sends planner directive, strips stale thinking anchor, and sign-off keeps read-only checks in plan mode', async t => {
  const rpc = session(t, [
    // Astra hands off -> Luna emits stale confirmation-seeking thinking + text (0 tools) -> bounce 1/2
    // Astra retries exit_plan_mode -> retry toolResult includes directive AND context strips Luna's stale thinking
    // Luna inspects context (null -> JSON payload) or runs check, then finishes -> sign-off tells Astra to run read-only checks in Plan mode
    exitPlan,
    { thinking: '**Awaiting user confirmation**', answer: 'Please confirm before I proceed.' },
    exitPlan,
    { ...check, thinking: '**Executing first tool**' },
    null,
    null,
  ])
  await rpc('set_model', { provider: 'orchestrator', modelId: 'astra-luna' })

  const msgs = await rpc('prompt', { message: 'Run deployment' })
  const exitResults = msgs.filter(m => m.role === 'toolResult' && m.toolName === 'exit_plan_mode')
  assert.equal(exitResults.length, 2)
  assert.doesNotMatch(exitResults[0].content[0].text, /EXECUTE MODE ACTIVE — PLANNER DIRECTIVE/)
  assert.match(exitResults[1].content[0].text, /\[EXECUTE MODE ACTIVE — PLANNER DIRECTIVE\]/)
  assert.match(exitResults[1].content[0].text, /no further user confirmation is pending/i)

  const replies = msgs.filter(m => m.role === 'assistant')
  assert.deepEqual(replies.map(m => m.model.split('-').at(-1)), ['astra', 'luna', 'astra', 'luna', 'luna', 'astra'])

  // Luna's post-retry turn sees its normal thinking from the executed tool turn, NOT the stripped zero-progress thinking
  const lunaPayload = JSON.parse(replies[4].content[0].text)
  assert.equal(lunaPayload.assistantThinking.includes('**Awaiting user confirmation**'), false)
  assert.equal(lunaPayload.assistantThinking.includes('**Executing first tool**'), true)

  // Bounce-1 review and final sign-off both include the tightened guidance
  const astraPayload = JSON.parse(replies[5].content[0].text)
  const bounceReview = astraPayload.user.find(u => /stopped without running any tools/i.test(u))
  assert.match(bounceReview, /confirmation\/decision question/i)
  assert.match(bounceReview, /read-only checks remain, run them directly in Plan mode/i)
  const signoffMsg = astraPayload.user.at(-1)
  assert.match(signoffMsg, /Executor finished the planned work/i)
  assert.match(signoffMsg, /quick read-only verification checks were missed, run them directly in Plan mode/i)
})
