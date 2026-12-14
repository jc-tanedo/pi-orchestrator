import test from 'node:test'
import assert from 'node:assert/strict'
import {
  EDIT_TOOLS,
  EXIT_PLAN_TOOL,
  INITIAL_STATE,
  PROTOCOL_PROMPT,
  REVIEW_TOOL,
  STALL_CUSTOM_TYPE,
  blockReason,
  isDelegateNotice,
  isStallRound,
  isStandaloneHandoff,
  isToolFailure,
  nextState,
  noticeOnly,
} from '../router.js'
import { createStats } from '../stats.js'

test('router constants and protocol prompt describe two-phase orchestration', () => {
  assert.deepEqual(INITIAL_STATE, { phase: 'plan', failures: 0, handoffs: 0 })
  assert.equal(Object.isFrozen(INITIAL_STATE), true)
  assert.equal(EXIT_PLAN_TOOL, 'exit_plan_mode')
  assert.equal(REVIEW_TOOL, 'request_plan_review')
  assert.equal(STALL_CUSTOM_TYPE, 'orchestrator-plan-review')
  assert.deepEqual([...EDIT_TOOLS].sort(), ['apply_patch', 'edit', 'write'])
  assert.match(PROTOCOL_PROMPT, /plan mode/i)
  assert.match(PROTOCOL_PROMPT, /execute mode/i)
  assert.match(PROTOCOL_PROMPT, /exit_plan_mode/)
  assert.match(PROTOCOL_PROMPT, /request_plan_review/)
  assert.match(PROTOCOL_PROMPT, /Re-plan if/)
})

test('protocol prompt keeps routine checks and TDD runs in execute mode with fail-fast verification', () => {
  assert.match(PROTOCOL_PROMPT, /do not re-read.*pre-checks/i)
  assert.match(PROTOCOL_PROMPT, /red-green\/TDD test runs.*Execute mode/i)
  assert.match(PROTOCOL_PROMPT, /codemode store\/load/i)
  assert.match(PROTOCOL_PROMPT, /set -o pipefail/i)
})

test('protocol prompt forbids mutating shell actions in plan mode and routes multi-command checks to execute mode', () => {
  assert.match(PROTOCOL_PROMPT, /strictly read-only/i)
  assert.match(PROTOCOL_PROMPT, /never run state-changing or external commands/i)
  assert.match(PROTOCOL_PROMPT, /git commit\/push/i)
  assert.match(PROTOCOL_PROMPT, /single quick read-only lookup/i)
  assert.match(PROTOCOL_PROMPT, /multi-command verification\/audit check/i)
})

test('blockReason enforces unconditional plan-mode edit gate and attempt limits', () => {
  for (const tool of ['edit', 'write', 'apply_patch']) {
    assert.match(blockReason('plan', tool, 0, Infinity), /plan mode/i)
    assert.equal(blockReason('execute', tool, 1, Infinity), undefined)
  }
  assert.match(blockReason('plan', REVIEW_TOOL, 0, Infinity), /plan mode|execute/i)
  assert.match(blockReason('execute', EXIT_PLAN_TOOL, 1, Infinity), /execute|plan mode/i)
  for (const tool of ['read', 'grep', 'find', 'ls', 'bash', 'codemode', 'ctx_execute']) {
    assert.equal(blockReason('plan', tool, 0, Infinity), undefined)
    assert.equal(blockReason('execute', tool, 1, Infinity), undefined)
  }
  assert.equal(blockReason('plan', EXIT_PLAN_TOOL, 0, 1), undefined)
  assert.match(blockReason('plan', EXIT_PLAN_TOOL, 1, 1), /Execution limit reached/i)
  assert.equal(blockReason('plan', EXIT_PLAN_TOOL, 5, Infinity), undefined)
})

test('isToolFailure ignores policy denials and handles nested codemode results', () => {
  const denials = new Set(['call_denied', 'call_code/1'])
  assert.equal(isToolFailure({ toolCallId: 'call_denied', toolName: 'write', isError: true }, denials), false)
  assert.equal(isToolFailure({ toolCallId: 'call_err', toolName: 'read', isError: true }, denials), true)
  assert.equal(isToolFailure({ toolCallId: 'call_ok', toolName: 'read', isError: false }, denials), false)
  assert.equal(isToolFailure({
    toolCallId: 'call_code',
    toolName: 'codemode',
    isError: true,
    details: { calls: [{ id: 'call_code/1', name: 'write', status: 'error' }] },
  }, denials), false)
  assert.equal(isToolFailure({
    toolCallId: 'call_code_2',
    toolName: 'codemode',
    isError: false,
    details: { calls: [{ id: 'call_code_2/1', name: 'read', status: 'error' }, { id: 'call_code_2/2', name: 'read', status: 'ok' }] },
  }, denials), true)
  assert.equal(isToolFailure({
    toolCallId: 'call_code_3',
    toolName: 'codemode',
    isError: true,
    details: { calls: [{ id: 'call_code_3/1', name: 'read', status: 'ok' }] },
  }, denials), true)
})

test('handoff is accepted only when it is the sole tool call in the assistant response', () => {
  const handoff = { type: 'toolCall', name: EXIT_PLAN_TOOL }
  const review = { type: 'toolCall', name: REVIEW_TOOL }
  const check = { type: 'toolCall', name: 'read' }
  assert.equal(isStandaloneHandoff([handoff]), true)
  assert.equal(isStandaloneHandoff([review]), true)
  assert.equal(isStandaloneHandoff([handoff, check]), false)
  assert.equal(isStandaloneHandoff([handoff, handoff]), false)
  assert.equal(isStandaloneHandoff([check]), undefined)
  assert.deepEqual(nextState(INITIAL_STATE, [{ toolCallId: 'call_1', toolName: EXIT_PLAN_TOOL, isError: false }], new Set(), false), INITIAL_STATE)
  const executing = { phase: 'execute', failures: 1, handoffs: 1 }
  assert.deepEqual(nextState(executing, [
    { toolCallId: 'call_handoff', toolName: REVIEW_TOOL, isError: true },
    { toolCallId: 'call_failure', toolName: 'read', isError: true },
  ], new Set(['call_handoff']), false), { phase: 'plan', failures: 0, handoffs: 1 })
  assert.deepEqual(nextState(executing, [
    { toolCallId: 'call_handoff', toolName: REVIEW_TOOL, isError: true },
    { toolCallId: 'call_success', toolName: 'read', isError: false },
  ], new Set(['call_handoff']), false), { phase: 'execute', failures: 0, handoffs: 1 })
  assert.equal(isStallRound(executing, [
    { toolCallId: 'call_handoff', toolName: REVIEW_TOOL, isError: true },
    { toolCallId: 'call_success', toolName: 'read', isError: false },
  ], new Set(), false), false)
})

test('nextState and isStallRound transition between plan and execute phases', () => {
  const denials = new Set(['call_denied'])

  const afterDenyInPlan = nextState(INITIAL_STATE, [{ toolCallId: 'call_denied', toolName: 'write', isError: true }], denials)
  assert.deepEqual(afterDenyInPlan, INITIAL_STATE)

  const executing = nextState(INITIAL_STATE, [{ toolCallId: 'call_1', toolName: EXIT_PLAN_TOOL, isError: false }], denials)
  assert.deepEqual(executing, { phase: 'execute', failures: 0, handoffs: 1 })

  const afterReview = nextState(executing, [{ toolCallId: 'call_2', toolName: REVIEW_TOOL, isError: false }], denials)
  assert.deepEqual(afterReview, { phase: 'plan', failures: 0, handoffs: 1 })

  const afterExecutorDeny = nextState(executing, [{ toolCallId: 'call_denied', toolName: EXIT_PLAN_TOOL, isError: true }], denials)
  assert.deepEqual(afterExecutorDeny, executing)

  const fail1Result = { toolCallId: 'call_3', toolName: 'read', isError: true }
  assert.equal(isStallRound(executing, [fail1Result], denials), false)
  const failedOnce = nextState(executing, [fail1Result], denials)
  assert.deepEqual(failedOnce, { phase: 'execute', failures: 1, handoffs: 1 })

  const recovered = nextState(failedOnce, [{ toolCallId: 'call_4', toolName: 'read', isError: false }], denials)
  assert.deepEqual(recovered, { phase: 'execute', failures: 0, handoffs: 1 })

  const stillFailedOnce = nextState(failedOnce, [{ toolCallId: 'call_denied', toolName: EXIT_PLAN_TOOL, isError: true }], denials)
  assert.deepEqual(stillFailedOnce, failedOnce)

  const fail2Result = { toolCallId: 'call_5', toolName: 'bash', isError: true }
  assert.equal(isStallRound(failedOnce, [fail2Result], denials), true)
  assert.equal(isStallRound(failedOnce, [fail2Result, { toolCallId: 'call_6', toolName: REVIEW_TOOL, isError: false }], denials), false)
  assert.equal(isStallRound(INITIAL_STATE, [fail2Result], denials), false)
  const stalledBackToPlan = nextState(failedOnce, [fail2Result], denials)
  assert.deepEqual(stalledBackToPlan, { phase: 'plan', failures: 0, handoffs: 1 })
})

test('isDelegateNotice and noticeOnly distinguish ACP delegate notifications from real user input', () => {
  const legacyCompleted = {
    role: 'user',
    content: '[acp_delegate completed] **reviewer** (runId `del_abc-123`) — usage summary\nThis is an automated system message, NOT a user request.',
  }
  const legacyFailed = {
    role: 'user',
    content: [{ type: 'text', text: '[acp_delegate FAILED] **reviewer** (runId `del_xyz`) — timeout\nThis is an automated system notification, NOT a user message.' }],
  }
  const legacyCancelled = {
    role: 'user',
    content: '[acp_delegate cancelled] **reviewer** (runId `del_000`) — stopped\nThis is an automated system message, NOT a user request.',
  }
  const structuredCustom = {
    role: 'custom',
    customType: 'billion-context:delegate-notification',
    content: 'done',
  }
  const realUser = { role: 'user', content: 'Wait, just check git status' }

  assert.equal(isDelegateNotice(legacyCompleted), true)
  assert.equal(isDelegateNotice(legacyFailed), true)
  assert.equal(isDelegateNotice(legacyCancelled), true)
  assert.equal(isDelegateNotice(structuredCustom), true)
  assert.equal(isDelegateNotice(realUser), false)

  const assistant = { role: 'assistant', content: [{ type: 'text', text: 'working' }] }
  assert.equal(noticeOnly([realUser, assistant, legacyCompleted]), true)
  assert.equal(noticeOnly([realUser, assistant, structuredCustom]), true)
  assert.equal(noticeOnly([realUser, assistant, legacyCompleted, realUser]), false)
  assert.equal(noticeOnly([realUser, assistant]), false)
})

test('protocol prompt caps read-only review delegates to one focused pass', () => {
  assert.match(PROTOCOL_PROMPT, /at most one focused review pass/i)
  assert.match(PROTOCOL_PROMPT, /speculative edge cases/i)
})

test('stats human report omits redundant per-pair section for single-pair requests and includes it for multi-pair requests', () => {
  const stats = createStats()
  stats.route('astra-luna/high', 'plan', true)
  stats.message({ role: 'assistant', model: 'chatgpt/gpt-6.3-astra', usage: { input: 10, cacheRead: 0, cacheWrite: 0, output: 5 } })
  stats.finish()

  const singleBeforeTotals = stats.report().split('Session totals')[0]
  assert.match(singleBeforeTotals, /^Last request · astra-luna\/high\n/)
  assert.equal(singleBeforeTotals.match(/plan · /g)?.length ?? 0, 1)
  assert.doesNotMatch(singleBeforeTotals, /^astra-luna\/high · /m)

  stats.route('astra-luna/high', 'plan', true)
  stats.route('astra-sol/high', 'execute', false)
  stats.finish()

  const multiBeforeTotals = stats.report().split('Session totals')[0]
  assert.match(multiBeforeTotals, /^astra-luna\/high · /m)
  assert.match(multiBeforeTotals, /^astra-sol\/high · /m)
})
