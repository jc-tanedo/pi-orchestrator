import test from 'node:test'
import assert from 'node:assert/strict'
import {
  CHECKIN_CUSTOM_TYPE,
  COMMAND_TOOLS,
  DEFAULT_CHECKIN_MINUTES,
  DEFAULT_STALL_LIMIT,
  DEFAULT_ZERO_PROGRESS_LIMIT,
  EDIT_TOOLS,
  EXECUTOR_EFFORTS,
  EXIT_PLAN_PLAN_DESCRIPTION,
  EXIT_PLAN_RESULT_TEXT,
  EXIT_PLAN_TOOL,
  INITIAL_STATE,
  PROTOCOL_PROMPT,
  REVIEW_TOOL,
  REVIEW_TOOL_DESCRIPTION,
  SIGNOFF_CUSTOM_TYPE,
  STALL_CUSTOM_TYPE,
  blockReason,
  capThinkingLevel,
  executeHandoffProgress,
  exitPlanEffort,
  exitPlanResultText,
  isCheckinDue,
  isDelegateNotice,
  isExecutorTurnError,
  isPlannerSignoff,
  isStallRound,
  isStandaloneHandoff,
  isToolFailure,
  isUnresolvedSurrender,
  isZeroProgressStop,
  nextState,
  noticeOnly,
  protocolPrompt,
  stallReason,
  stripZeroProgressThinking,
} from '../router.js'
import { createStats } from '../stats.js'

test('router constants and protocol prompt describe two-phase orchestration', () => {
  assert.deepEqual(INITIAL_STATE, { phase: 'plan', failures: 0, handoffs: 0 })
  assert.equal(Object.isFrozen(INITIAL_STATE), true)
  assert.equal(DEFAULT_STALL_LIMIT, 5)
  assert.deepEqual(EXECUTOR_EFFORTS, ['low', 'medium', 'high'])
  assert.equal(Object.isFrozen(EXECUTOR_EFFORTS), true)
  assert.equal(EXIT_PLAN_TOOL, 'exit_plan_mode')
  assert.equal(REVIEW_TOOL, 'request_plan_review')
  assert.equal(STALL_CUSTOM_TYPE, 'orchestrator-plan-review')
  assert.deepEqual([...EDIT_TOOLS].sort(), ['apply_patch', 'edit', 'write'])
  assert.match(PROTOCOL_PROMPT, /plan mode/i)
  assert.match(PROTOCOL_PROMPT, /execute mode/i)
  assert.match(PROTOCOL_PROMPT, /exit_plan_mode/)
  assert.match(PROTOCOL_PROMPT, /request_plan_review/)
  assert.match(PROTOCOL_PROMPT, /Re-plan if/)
  assert.match(PROTOCOL_PROMPT, /repeated consecutive failing tool rounds/i)
  assert.match(PROTOCOL_PROMPT, /\beffort\b/i)
  assert.match(PROTOCOL_PROMPT, /\blow\b.*\bmedium\b.*\bhigh\b/is)
  assert.match(PROTOCOL_PROMPT, /lean toward lower effort/i)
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
  assert.equal(isToolFailure({
    toolCallId: 'ctx_soft_fail',
    toolName: 'ctx_execute',
    isError: false,
    content: [{ type: 'text', text: 'exit 1 · 1943 B\nfailing test output' }],
  }, denials), true)
  assert.equal(isToolFailure({
    toolCallId: 'ctx_soft_fail_2',
    toolName: 'ctx_execute',
    isError: false,
    content: 'exit 2 · 42 B\nsyntax error',
  }, denials), true)
  assert.equal(isToolFailure({
    toolCallId: 'ctx_ok',
    toolName: 'ctx_execute',
    isError: false,
    content: [{ type: 'text', text: 'exit 0 · 100 B\nall good' }],
  }, denials), false)
  assert.equal(isToolFailure({
    toolCallId: 'call_denied',
    toolName: 'ctx_execute',
    isError: false,
    content: [{ type: 'text', text: 'exit 1 · 42 B\ndenied' }],
  }, denials), false)
  assert.equal(isToolFailure({
    toolCallId: 'read_ok',
    toolName: 'read',
    isError: false,
    content: [{ type: 'text', text: 'exit 1 · 42 B\njust file text' }],
  }, denials), false)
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
  const executing = { phase: 'execute', failures: DEFAULT_STALL_LIMIT - 1, handoffs: 1 }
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

  // Default stall limit (5): 4 failures stay in execute, success resets to 0, 5th triggers stall
  let state = executing
  for (let count = 1; count <= 4; count++) {
    const failResult = { toolCallId: `call_fail_${count}`, toolName: 'read', isError: true }
    assert.equal(isStallRound(state, [failResult], denials), false)
    state = nextState(state, [failResult], denials)
    assert.deepEqual(state, { phase: 'execute', failures: count, handoffs: 1 })
  }

  const recovered = nextState(state, [{ toolCallId: 'call_ok', toolName: 'read', isError: false }], denials)
  assert.deepEqual(recovered, { phase: 'execute', failures: 0, handoffs: 1 })

  state = recovered
  for (let count = 1; count <= 4; count++) {
    const failResult = { toolCallId: `call_fail2_${count}`, toolName: 'read', isError: true }
    assert.equal(isStallRound(state, [failResult], denials), false)
    state = nextState(state, [failResult], denials)
    assert.deepEqual(state, { phase: 'execute', failures: count, handoffs: 1 })
  }

  const stillFailedFour = nextState(state, [{ toolCallId: 'call_denied', toolName: EXIT_PLAN_TOOL, isError: true }], denials)
  assert.deepEqual(stillFailedFour, state)

  const fail5Result = { toolCallId: 'call_5', toolName: 'bash', isError: true }
  assert.equal(isStallRound(state, [fail5Result], denials), true)
  assert.equal(isStallRound(state, [fail5Result, { toolCallId: 'call_6', toolName: REVIEW_TOOL, isError: false }], denials), false)
  assert.equal(isStallRound(INITIAL_STATE, [fail5Result], denials), false)
  const stalledBackToPlan = nextState(state, [fail5Result], denials)
  assert.deepEqual(stalledBackToPlan, { phase: 'plan', failures: 0, handoffs: 1 })

  // Custom stallLimit = 2
  const failOnce = nextState(executing, [{ toolCallId: 'c1', toolName: 'read', isError: true }], denials, true, { stallLimit: 2 })
  assert.deepEqual(failOnce, { phase: 'execute', failures: 1, handoffs: 1 })
  assert.equal(isStallRound(failOnce, [{ toolCallId: 'c2', toolName: 'read', isError: true }], denials, true, 2), true)
  assert.deepEqual(nextState(failOnce, [{ toolCallId: 'c2', toolName: 'read', isError: true }], denials, true, { stallLimit: 2 }), {
    phase: 'plan',
    failures: 0,
    handoffs: 1,
  })

  // Custom stallLimit = 1
  assert.equal(isStallRound(executing, [{ toolCallId: 'c3', toolName: 'read', isError: true }], denials, true, 1), true)
  assert.deepEqual(nextState(executing, [{ toolCallId: 'c3', toolName: 'read', isError: true }], denials, true, { stallLimit: 1 }), {
    phase: 'plan',
    failures: 0,
    handoffs: 1,
  })

  // Infinity never stalls
  let unlim = executing
  for (let i = 1; i <= 7; i++) {
    const r = { toolCallId: `u_${i}`, toolName: 'read', isError: true }
    assert.equal(isStallRound(unlim, [r], denials, true, Infinity), false)
    unlim = nextState(unlim, [r], denials, true, { stallLimit: Infinity })
  }
  assert.deepEqual(unlim, { phase: 'execute', failures: 7, handoffs: 1 })
})

test('exitPlanEffort, capThinkingLevel, and executorEffort state lifecycle work as specified', () => {
  assert.equal(exitPlanEffort([{ type: 'toolCall', name: EXIT_PLAN_TOOL, arguments: { plan: 'x', effort: 'off' } }]), undefined)
  assert.equal(exitPlanEffort([{ type: 'toolCall', name: EXIT_PLAN_TOOL, arguments: { plan: 'x', effort: 'low' } }]), 'low')
  assert.equal(exitPlanEffort([{ type: 'toolCall', name: EXIT_PLAN_TOOL, arguments: { plan: 'x' } }]), undefined)
  assert.equal(exitPlanEffort([{ type: 'toolCall', name: EXIT_PLAN_TOOL, arguments: { plan: 'x', effort: 'max' } }]), undefined)
  assert.equal(exitPlanEffort([{ type: 'toolCall', name: EXIT_PLAN_TOOL, arguments: { plan: 'x', effort: 'invalid' } }]), undefined)
  assert.equal(exitPlanEffort([{ type: 'toolCall', name: 'read', arguments: { path: 'a' } }]), undefined)

  assert.equal(capThinkingLevel('off', 'high'), 'off')
  assert.equal(capThinkingLevel('off', 'low'), 'off')
  assert.equal(capThinkingLevel('off', 'off'), 'off')
  assert.equal(capThinkingLevel('low', 'high'), 'low')
  assert.equal(capThinkingLevel('high', 'medium'), 'medium')
  assert.equal(capThinkingLevel('high', 'low'), 'low')
  assert.equal(capThinkingLevel('high', 'xhigh'), 'high')
  assert.equal(capThinkingLevel('low', 'off'), 'off')
  assert.equal(capThinkingLevel(undefined, 'high'), 'high')
  assert.equal(capThinkingLevel('invalid', 'medium'), 'medium')

  const denials = new Set()
  const exitResult = [{ toolCallId: 'e1', toolName: EXIT_PLAN_TOOL, isError: false }]

  // Invalid 'off' executorEffort is ignored (floored at low)
  const execWithOff = nextState(INITIAL_STATE, exitResult, denials, true, { executorEffort: 'off' })
  assert.deepEqual(execWithOff, { phase: 'execute', failures: 0, handoffs: 1 })

  const execWithEffort = nextState(INITIAL_STATE, exitResult, denials, true, { executorEffort: 'low' })
  assert.deepEqual(execWithEffort, { phase: 'execute', failures: 0, handoffs: 1, executorEffort: 'low' })

  // Omitting executorEffort omits key completely
  const execWithoutEffort = nextState(INITIAL_STATE, exitResult, denials, true, {})
  assert.deepEqual(Object.keys(execWithoutEffort).sort(), ['failures', 'handoffs', 'phase'])

  // Failure increments & recovery preserve executorEffort
  const failed = nextState(execWithEffort, [{ toolCallId: 'f1', toolName: 'read', isError: true }], denials)
  assert.deepEqual(failed, { phase: 'execute', failures: 1, handoffs: 1, executorEffort: 'low' })
  const recovered = nextState(failed, [{ toolCallId: 'ok1', toolName: 'read', isError: false }], denials)
  assert.deepEqual(recovered, { phase: 'execute', failures: 0, handoffs: 1, executorEffort: 'low' })

  // request_plan_review drops executorEffort
  const reviewed = nextState(execWithEffort, [{ toolCallId: 'r1', toolName: REVIEW_TOOL, isError: false }], denials)
  assert.deepEqual(reviewed, { phase: 'plan', failures: 0, handoffs: 1 })
  assert.equal('executorEffort' in reviewed, false)

  // Stall drops executorEffort
  const aboutToStall = { ...execWithEffort, failures: 4 }
  const stalled = nextState(aboutToStall, [{ toolCallId: 'f5', toolName: 'read', isError: true }], denials)
  assert.deepEqual(stalled, { phase: 'plan', failures: 0, handoffs: 1 })
  assert.equal('executorEffort' in stalled, false)

  // Non-standalone exit_plan_mode ignores executorEffort
  assert.deepEqual(nextState(INITIAL_STATE, exitResult, denials, false, { executorEffort: 'low' }), INITIAL_STATE)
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
  const batchedCompleted = {
    role: 'user',
    content: [{
      type: 'text',
      text: '[acp_delegate] 2 delegates finished (2 completed).\n\n[acp_delegate completed] **researcher** (runId `del_a1`, exit 0)\n\n[acp_delegate completed] **researcher** (runId `del_b2`, exit 0)\n\nNo delegates are currently running.\nThis is an automated system notification, NOT a user message.',
    }],
  }
  const batchedWithRecovery = {
    role: 'user',
    content: '⚠️ Recovery notice: 1 earlier delegate result never reached you (notification delivery failed); included below.\n\n[acp_delegate] 2 delegates finished (1 completed, 1 FAILED).\n\n[acp_delegate completed] **researcher** (runId `del_a1`, exit 0)\n\n[acp_delegate FAILED ⚠️] **worker** (runId `del_b2`, exit 1)\n\nThis is an automated system notification, NOT a user message.',
  }
  const quotedNotNotice = {
    role: 'user',
    content: 'Why did I see "[acp_delegate] 2 delegates finished (2 completed)." with runId `del_a1` and "This is an automated system notification, NOT a user message."?',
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
  assert.equal(isDelegateNotice(batchedCompleted), true)
  assert.equal(isDelegateNotice(batchedWithRecovery), true)
  assert.equal(isDelegateNotice(structuredCustom), true)
  assert.equal(isDelegateNotice(quotedNotNotice), false)
  assert.equal(isDelegateNotice(realUser), false)

  const assistant = { role: 'assistant', content: [{ type: 'text', text: 'working' }] }
  assert.equal(noticeOnly([realUser, assistant, legacyCompleted]), true)
  assert.equal(noticeOnly([realUser, assistant, batchedCompleted]), true)
  assert.equal(noticeOnly([realUser, assistant, structuredCustom]), true)
  assert.equal(noticeOnly([realUser, assistant, legacyCompleted, realUser]), false)
  assert.equal(noticeOnly([realUser, assistant]), false)
})

test('one review pass assigns parallel specialists only when enabled and available', () => {
  assert.match(PROTOCOL_PROMPT, /at most one focused review pass/i)
  assert.match(PROTOCOL_PROMPT, /speculative edge cases/i)
  assert.match(PROTOCOL_PROMPT, /large changes.*2-4.*parallel.*distinct/i)
  assert.match(PROTOCOL_PROMPT, /gameplay.*multiplayer.*operational safety/i)
  assert.match(PROTOCOL_PROMPT, /launch.*async.*before waiting.*all reviewers/i)
  for (const options of [{ reviewDelegate: false }, { hasDelegateTool: false }]) {
    assert.doesNotMatch(protocolPrompt(options), /parallel.*reviewer|all reviewers|operational safety/i)
  }
})

test('protocol prompt and exit_plan_mode copy require grounded prescriptive plans and authoritative execution', () => {
  assert.doesNotMatch(PROTOCOL_PROMPT, /well-scoped/i)
  assert.match(PROTOCOL_PROMPT, /inspect the relevant files, symbols, callers, and tests/i)
  assert.match(PROTOCOL_PROMPT, /prescriptive, self-contained plan/i)
  assert.match(PROTOCOL_PROMPT, /rephrase of the user's request/i)
  assert.match(PROTOCOL_PROMPT, /low by default for straightforward plans/i)
  assert.match(PROTOCOL_PROMPT, /high only for post-review\/post-stall retries/i)
  assert.doesNotMatch(PROTOCOL_PROMPT, /off for straightforward plans/i)
  assert.match(PROTOCOL_PROMPT, /Treat the latest plan as authoritative/i)
  assert.match(PROTOCOL_PROMPT, /silently redesigning/i)
  assert.match(PROTOCOL_PROMPT, /contradicts plan assumptions/i)

  assert.match(EXIT_PLAN_PLAN_DESCRIPTION, /prescriptive, self-contained/i)
  assert.match(EXIT_PLAN_PLAN_DESCRIPTION, /rephrase/i)
  assert.match(EXIT_PLAN_PLAN_DESCRIPTION, /exact target files and symbols/i)
  assert.match(EXIT_PLAN_PLAN_DESCRIPTION, /invariants/i)
  assert.match(EXIT_PLAN_PLAN_DESCRIPTION, /Re-plan if:/)

  assert.match(EXIT_PLAN_RESULT_TEXT, /Treat the plan above as authoritative/i)
  assert.match(EXIT_PLAN_RESULT_TEXT, /contradicts the plan/i)
  assert.match(EXIT_PLAN_RESULT_TEXT, /request_plan_review/)
})

test('protocol prompt closes conceptual-approval loophole and escalates overly high-level coding plans', () => {
  assert.match(PROTOCOL_PROMPT, /Approving high-level direction or Q&A answers.*not a concrete plan/i)
  assert.match(PROTOCOL_PROMPT, /inspect files and implement.*punts/i)
  assert.match(PROTOCOL_PROMPT, /every touched package\/workspace/i)
  assert.match(PROTOCOL_PROMPT, /request_plan_review alone before editing if a non-trivial coding plan is too high-level/i)
  assert.match(PROTOCOL_PROMPT, /do not escalate mechanical or already-specified 1-2 sentence tasks/i)

  assert.match(EXIT_PLAN_PLAN_DESCRIPTION, /inspect files and implement/i)
  assert.match(EXIT_PLAN_PLAN_DESCRIPTION, /high-level Q&A/i)
  assert.match(EXIT_PLAN_PLAN_DESCRIPTION, /every touched package\/workspace/i)

  assert.match(EXIT_PLAN_RESULT_TEXT, /Call request_plan_review before editing if a non-trivial coding plan is too high-level/i)

  assert.match(REVIEW_TOOL_DESCRIPTION, /underspecified high-level coding plan/i)
  assert.match(REVIEW_TOOL_DESCRIPTION, /assumption mismatch/i)
})

test('protocol prompt enforces gate-failure verification, verbatim delegation, exact verify scope, and preview fast-path', () => {
  assert.match(PROTOCOL_PROMPT, /no-edit visual previews\/demos\/screenshots/i)
  assert.match(PROTOCOL_PROMPT, /pass exact file paths, symbol\/API names, and invariants verbatim/i)
  assert.match(PROTOCOL_PROMPT, /dropping red-phase test filters/i)
  assert.match(PROTOCOL_PROMPT, /avoiding unrequested full-suite re-runs/i)
  assert.match(PROTOCOL_PROMPT, /never dismiss a failing type-check, build, lint, or test gate as pre-existing without verifying against HEAD/i)

  assert.match(EXIT_PLAN_PLAN_DESCRIPTION, /no-edit previews\/demos/i)
  assert.match(EXIT_PLAN_RESULT_TEXT, /never dismissing a failing gate as pre-existing without verifying against HEAD/i)
})

test('routine verification fixes stay in Execute with one retry and escalation for unresolved gates', () => {
  for (const instructions of [PROTOCOL_PROMPT.split('- Execute mode:')[1], EXIT_PLAN_RESULT_TEXT]) {
    assert.match(instructions, /one local correction.*rerun the failed gate once/i)
    assert.match(instructions, /preserve.*coverage.*assertions/i)
    assert.match(instructions, /request_plan_review.*unclear.*retry fails/i)
    assert.doesNotMatch(instructions, /a required verification gate fails unexpectedly/i)
  }
  assert.match(EXIT_PLAN_PLAN_DESCRIPTION, /reserve.*re-plan if.*scope.*decisions/i)
  assert.match(REVIEW_TOOL_DESCRIPTION, /unresolved verification failure/i)
})

test('protocol prompt forbids silent surrender in execute mode and read-only bounce handoffs in plan mode', () => {
  assert.match(PROTOCOL_PROMPT, /Never hand off a read-only lookup to Execute mode solely to return the findings via request_plan_review/i)
  assert.match(PROTOCOL_PROMPT, /Never reply to the user that the planned task could not be completed without first calling request_plan_review/i)

  assert.match(EXIT_PLAN_PLAN_DESCRIPTION, /read-only bounce handoff solely to return via request_plan_review/i)
  assert.match(EXIT_PLAN_RESULT_TEXT, /Never reply to the user that the planned task could not be completed without first calling request_plan_review/i)
})

test('protocol prompt requires resolving blocking read-only prerequisites in plan mode', () => {
  assert.match(PROTOCOL_PROMPT, /Resolve blocking read-only prerequisites.*in Plan mode before calling exit_plan_mode rather than embedding them as step 1 of an Execute plan/i)
  assert.match(EXIT_PLAN_PLAN_DESCRIPTION, /Resolve blocking read-only prerequisites.*in Plan mode first/i)
})

test('protocol prompt clarifies read-only external lookups are allowed in plan mode and researcher delegations', () => {
  assert.match(PROTOCOL_PROMPT, /Read-only external lookups.*are allowed/i)
  assert.match(PROTOCOL_PROMPT, /do not forbid them when delegating to read-only researchers/i)
})

test('protocolPrompt toggles planned reviewer delegate pass and enforces pre-reply plan checklist', () => {
  const defaultPrompt = protocolPrompt()
  assert.equal(defaultPrompt, PROTOCOL_PROMPT)
  assert.match(defaultPrompt, /For large or multi-file changes, include a single read-only reviewer delegate pass/i)
  assert.match(defaultPrompt, /verify every planned requirement and final-reply caveat is covered/i)
  assert.match(EXIT_PLAN_RESULT_TEXT, /verify every planned requirement and final-reply caveat is covered/i)

  const disabledPrompt = protocolPrompt({ reviewDelegate: false })
  assert.doesNotMatch(disabledPrompt, /For large or multi-file changes, include a single read-only reviewer delegate pass/i)
  assert.match(disabledPrompt, /Do not prescribe read-only review delegates in the plan/i)
  assert.match(disabledPrompt, /Do not run read-only review delegate passes unless the user explicitly asks/i)
  assert.match(disabledPrompt, /verify every planned requirement and final-reply caveat is covered/i)
})

test('protocolPrompt orders review delegates before slow full-suite gates and queries truncated output handles', () => {
  const defaultPrompt = protocolPrompt()
  assert.match(defaultPrompt, /reviewer delegate pass.*before running slow full-suite verification gates/i)
  assert.match(defaultPrompt, /run the review pass before slow full-suite verification gates/i)
  assert.match(defaultPrompt, /query any truncated command output via its retrieval handle.*ctx_search.*instead of re-running/i)

  const disabledPrompt = protocolPrompt({ reviewDelegate: false })
  assert.doesNotMatch(disabledPrompt, /before running slow full-suite verification gates/i)
  assert.doesNotMatch(disabledPrompt, /run the review pass before slow full-suite verification gates/i)
  assert.match(disabledPrompt, /query any truncated command output via its retrieval handle.*ctx_search.*instead of re-running/i)
})

test('protocolPrompt requires waiting on pre-gate reviewers, unbiased review briefs, and local fixes for one-off probe typos', () => {
  const defaultPrompt = protocolPrompt()
  assert.match(defaultPrompt, /wait for a pre-gate review pass to finish.*rather than starting the gated build, launch, or slow suite/i)
  assert.match(defaultPrompt, /brief the reviewer with the plan's requirements and target files rather than your own unverified assumptions/i)
  assert.match(defaultPrompt, /fix obvious syntax, regex, or CLI flag typos in your own one-off probe commands locally before escalating/i)

  const disabledPrompt = protocolPrompt({ reviewDelegate: false })
  assert.doesNotMatch(disabledPrompt, /wait for a pre-gate review pass to finish/i)
  assert.doesNotMatch(disabledPrompt, /brief the reviewer with the plan's requirements/i)
  assert.match(disabledPrompt, /fix obvious syntax, regex, or CLI flag typos in your own one-off probe commands locally before escalating/i)
})

test('nextState and stallReason detect edit-fail command thrash loops while keeping normal TDD green resets', () => {
  assert.deepEqual([...COMMAND_TOOLS].sort(), ['bash', 'ctx_batch', 'ctx_execute'])
  const denials = new Set()
  const executing = { phase: 'execute', failures: 0, handoffs: 1 }
  const bashFail = id => ({ toolCallId: id, toolName: 'bash', isError: true })
  const bashOk = id => ({ toolCallId: id, toolName: 'bash', isError: false })
  const editOk = id => ({ toolCallId: id, toolName: 'edit', isError: false })
  const readOk = id => ({ toolCallId: id, toolName: 'read', isError: false })
  const ctxSoftFail = id => ({ toolCallId: id, toolName: 'ctx_execute', isError: false, content: 'exit 1 · 10 B\nfail' })
  const codemodeBashFail = id => ({
    toolCallId: id,
    toolName: 'codemode',
    isError: false,
    details: { calls: [{ id: id + '/1', name: 'bash', status: 'error' }] },
  })

  // Edit/read successes between failing commands preserve commandFailures and stall at limit=3
  let state = nextState(executing, [bashFail('b1')], denials, true, { stallLimit: 3 })
  assert.deepEqual(state, { phase: 'execute', failures: 1, commandFailures: 1, handoffs: 1 })
  state = nextState(state, [editOk('e1')], denials, true, { stallLimit: 3 })
  assert.deepEqual(state, { phase: 'execute', failures: 0, commandFailures: 1, handoffs: 1 })
  state = nextState(state, [readOk('r1')], denials, true, { stallLimit: 3 })
  assert.deepEqual(state, { phase: 'execute', failures: 0, commandFailures: 1, handoffs: 1 })
  state = nextState(state, [ctxSoftFail('c2')], denials, true, { stallLimit: 3 })
  assert.deepEqual(state, { phase: 'execute', failures: 1, commandFailures: 2, handoffs: 1 })
  state = nextState(state, [editOk('e2')], denials, true, { stallLimit: 3 })
  assert.deepEqual(state, { phase: 'execute', failures: 0, commandFailures: 2, handoffs: 1 })

  const thirdFail = [codemodeBashFail('cm3')]
  assert.equal(isStallRound(state, thirdFail, denials, true, 3), true)
  assert.equal(stallReason(state, thirdFail, denials, true, 3), 'command')
  const stalled = nextState(state, thirdFail, denials, true, { stallLimit: 3 })
  assert.deepEqual(stalled, { phase: 'plan', failures: 0, handoffs: 1 })
  assert.equal('commandFailures' in stalled, false)

  // Normal TDD green run clears commandFailures completely
  const afterRed = nextState(executing, [bashFail('t1')], denials, true, { stallLimit: 3 })
  const afterEdit = nextState(afterRed, [editOk('te1')], denials, true, { stallLimit: 3 })
  const afterGreen = nextState(afterEdit, [bashOk('t2')], denials, true, { stallLimit: 3 })
  assert.deepEqual(afterGreen, { phase: 'execute', failures: 0, handoffs: 1 })
  assert.equal('commandFailures' in afterGreen, false)

  // request_plan_review clears commandFailures
  const reviewed = nextState(afterEdit, [{ toolCallId: 'rev1', toolName: REVIEW_TOOL, isError: false }], denials)
  assert.deepEqual(reviewed, { phase: 'plan', failures: 0, handoffs: 1 })
  assert.equal('commandFailures' in reviewed, false)

  // Pure consecutive non-command failures report 'consecutive'
  const nearConsec = { phase: 'execute', failures: 1, handoffs: 1 }
  assert.equal(stallReason(nearConsec, [{ toolCallId: 'f2', toolName: 'read', isError: true }], denials, true, 2), 'consecutive')
})

test('isUnresolvedSurrender detects execute-phase text replies after unresolved failures', () => {
  const textOnly = [{ type: 'text', text: 'Could not connect to service.' }]
  const withToolCall = [{ type: 'text', text: 'Retrying' }, { type: 'toolCall', name: 'read', arguments: { path: 'a' } }]

  // Execute phase text-only reply with unresolved failures or commandFailures
  assert.equal(isUnresolvedSurrender({ phase: 'execute', failures: 2, handoffs: 1 }, textOnly, []), true)
  assert.equal(isUnresolvedSurrender({ phase: 'execute', failures: 0, commandFailures: 1, handoffs: 1 }, textOnly, []), true)

  // Clean completion (no unresolved failures) -> false
  assert.equal(isUnresolvedSurrender({ phase: 'execute', failures: 0, handoffs: 1 }, textOnly, []), false)
  assert.equal(isUnresolvedSurrender({ phase: 'execute', failures: 0, commandFailures: 0, handoffs: 1 }, textOnly, []), false)

  // Plan phase -> false
  assert.equal(isUnresolvedSurrender({ phase: 'plan', failures: 2, handoffs: 1 }, textOnly, []), false)

  // Still making tool calls / has tool results -> false
  assert.equal(isUnresolvedSurrender({ phase: 'execute', failures: 2, handoffs: 1 }, withToolCall, []), false)
  assert.equal(isUnresolvedSurrender({ phase: 'execute', failures: 2, handoffs: 1 }, textOnly, [{ toolCallId: 'c1', toolName: 'read', isError: true }]), false)

  // Disabled when stallLimit is Infinity
  assert.equal(isUnresolvedSurrender({ phase: 'execute', failures: 2, handoffs: 1 }, textOnly, [], Infinity), false)
})

test('protocol prompt and exit_plan_mode require diagnosing investigative/conditional ops in plan mode', () => {
  assert.match(PROTOCOL_PROMPT, /investigative or conditional ops/i)
  assert.match(PROTOCOL_PROMPT, /confirm endpoints, credentials, actual state, and root cause in Plan mode first/i)
  assert.match(PROTOCOL_PROMPT, /only call exit_plan_mode once the exact mutation is known/i)
  assert.match(EXIT_PLAN_PLAN_DESCRIPTION, /investigative or conditional ops/i)
  assert.match(EXIT_PLAN_PLAN_DESCRIPTION, /never hand off an open-ended "check and fix if needed" plan/i)
})

test('isPlannerSignoff, execute tool blocks, and planner-influence prompt guidance work as specified', () => {
  assert.equal(SIGNOFF_CUSTOM_TYPE, 'orchestrator-plan-signoff')
  const textOnly = [{ type: 'text', text: 'Implemented and verified.' }]
  const withToolCall = [{ type: 'toolCall', name: 'bash', arguments: { command: 'npm test' } }]

  // Clean completion in execute mode triggers planner sign-off when enabled
  assert.equal(isPlannerSignoff({ phase: 'execute', failures: 0, handoffs: 1 }, textOnly, [], true), true)
  assert.equal(isPlannerSignoff({ phase: 'execute', failures: 0, handoffs: 1, executorEffort: 'low' }, textOnly, [], true), true)
  assert.equal(isPlannerSignoff({ phase: 'execute', failures: 0, handoffs: 1, executorEffort: 'medium' }, textOnly, [], true), true)

  // Disabled when plannerSignoff is false
  assert.equal(isPlannerSignoff({ phase: 'execute', failures: 0, handoffs: 1 }, textOnly, [], false), false)

  // Never triggers on plan phase, unresolved failures (handled by surrender), or tool-calling turns
  assert.equal(isPlannerSignoff({ phase: 'plan', failures: 0, handoffs: 1 }, textOnly, [], true), false)
  assert.equal(isPlannerSignoff({ phase: 'execute', failures: 1, handoffs: 1 }, textOnly, [], true), false)
  assert.equal(isPlannerSignoff({ phase: 'execute', failures: 0, commandFailures: 1, handoffs: 1 }, textOnly, [], true), false)
  assert.equal(isPlannerSignoff({ phase: 'execute', failures: 0, handoffs: 1 }, withToolCall, [], true), false)
  assert.equal(isPlannerSignoff({ phase: 'execute', failures: 0, handoffs: 1 }, textOnly, [{ toolCallId: 'c1', toolName: 'bash', isError: false }], true), false)

  // Execute mode blocks tool_search and researcher delegates, while allowing them in plan mode and allowing reviewer/worker in execute
  assert.equal(blockReason('plan', 'tool_search', 0, Infinity), undefined)
  assert.match(blockReason('execute', 'tool_search', 1, Infinity), /plan mode/i)
  assert.equal(blockReason('plan', 'acp_delegate', 0, Infinity, { agent: 'researcher' }), undefined)
  assert.match(blockReason('execute', 'acp_delegate', 1, Infinity, { agent: 'researcher' }), /plan mode/i)
  assert.match(blockReason('execute', 'acp_delegate', 1, Infinity, { agent: 'Researcher' }), /plan mode/i)
  assert.equal(blockReason('execute', 'acp_delegate', 1, Infinity, { agent: 'reviewer' }), undefined)
  assert.equal(blockReason('execute', 'acp_delegate', 1, Infinity, { agent: 'worker' }), undefined)

  // Prompt guidance reflects planner-owned sign-off, reviewer defect triage, and narrowed execute scope
  assert.match(PROTOCOL_PROMPT, /focus Execute on generating code, editing files, and running the planned commands\/tests/i)
  assert.match(PROTOCOL_PROMPT, /blocking or non-trivial defect.*request_plan_review/i)
  assert.match(PROTOCOL_PROMPT, /returns to Plan mode for final verification and the user-facing reply/i)
  assert.match(PROTOCOL_PROMPT, /Never prescribe tool_search in an Execute plan/i)
  assert.match(PROTOCOL_PROMPT, /Never prescribe researcher delegates in an Execute plan/i)
  assert.doesNotMatch(protocolPrompt({ hasDelegateTool: false }), /Never prescribe researcher delegates/i)
  assert.match(PROTOCOL_PROMPT, /exact targets, paths, and script\/command behavior are already known in context/i)
  assert.match(PROTOCOL_PROMPT, /not yet in context, inspect it in Plan mode first rather than treating it as a mechanical fast-path/i)
  assert.match(exitPlanResultText(true), /brief factual summary.*final verification and user reply/i)
  assert.match(exitPlanResultText(false), /reply directly to the user when complete/i)
  assert.doesNotMatch(protocolPrompt({ plannerSignoff: false }), /returns to Plan mode for final verification/i)
})

test('isCheckinDue triggers only after elapsed execute time with no pending delegates or handoff limit reached', () => {
  assert.equal(CHECKIN_CUSTOM_TYPE, 'orchestrator-plan-checkin')
  assert.equal(DEFAULT_CHECKIN_MINUTES, 4)
  const okResult = [{ toolCallId: 'c1', toolName: 'bash', isError: false }]
  const execState = { phase: 'execute', failures: 0, handoffs: 1, executorEffort: 'medium' }

  // Triggers at >= 4m elapsed
  assert.equal(isCheckinDue(execState, okResult, { elapsedMs: 240_000, checkinMinutes: 4 }), true)
  assert.equal(isCheckinDue(execState, okResult, { elapsedMs: 239_999, checkinMinutes: 4 }), false)

  // Disabled when checkinMinutes is 0 / off
  assert.equal(isCheckinDue(execState, okResult, { elapsedMs: 600_000, checkinMinutes: 0 }), false)

  // Skipped for plan phase, pending delegates, text-only turn, or reached maxAttempts
  assert.equal(isCheckinDue({ phase: 'plan', failures: 0, handoffs: 1 }, okResult, { elapsedMs: 600_000, checkinMinutes: 4 }), false)
  assert.equal(isCheckinDue(execState, okResult, { elapsedMs: 600_000, checkinMinutes: 4, pendingDelegates: 1 }), false)
  assert.equal(isCheckinDue(execState, [], { elapsedMs: 600_000, checkinMinutes: 4 }), false)
  assert.equal(isCheckinDue(execState, okResult, { elapsedMs: 600_000, checkinMinutes: 4, maxAttempts: 1 }), false)

  // Skipped when already returning via request_plan_review
  assert.equal(isCheckinDue(execState, [{ toolCallId: 'r1', toolName: REVIEW_TOOL, isError: false }], { elapsedMs: 600_000, checkinMinutes: 4 }), false)

  // Prompt & exit_plan_mode allow terse delta handoffs on scheduled check-ins without restating unchanged sections
  assert.match(PROTOCOL_PROMPT, /terse delta handoff.*without restating unchanged sections/i)
  assert.match(PROTOCOL_PROMPT, /keep the same or lower effort unless a concrete blocker warrants raising it/i)
  assert.match(EXIT_PLAN_PLAN_DESCRIPTION, /scheduled check-in.*terse delta handoff/i)
})

test('isExecutorTurnError detects execute-phase provider errors without looping on plan errors', () => {
  const errMsg = { role: 'assistant', stopReason: 'error', errorMessage: 'invalid_prompt' }
  const okMsg = { role: 'assistant', stopReason: 'stop' }
  assert.equal(isExecutorTurnError({ phase: 'execute', failures: 1, handoffs: 1 }, 'error', errMsg), true)
  assert.equal(isExecutorTurnError({ phase: 'execute', failures: 0, handoffs: 1 }, 'error', errMsg), true)
  assert.equal(isExecutorTurnError({ phase: 'plan', failures: 0, handoffs: 1 }, 'error', errMsg), false)
  assert.equal(isExecutorTurnError({ phase: 'execute', failures: 0, handoffs: 1 }, 'completed', okMsg), false)
  assert.equal(isExecutorTurnError({ phase: 'execute', failures: 0, handoffs: 1 }, 'aborted', { stopReason: 'aborted' }), false)
  assert.equal(isExecutorTurnError({ phase: 'execute', failures: 0, handoffs: 1 }, 'error', errMsg, Infinity), false)
})

test('executor guidance gives the Pi bash timeout in seconds with a ten-minute example', () => {
  for (const prompt of [protocolPrompt(), protocolPrompt({ hasDelegateTool: false })]) {
    const execute = prompt.split('- Execute mode:')[1]
    assert.match(execute, /\bbash\b.*\btimeout\b.*\bseconds\b/i)
    assert.match(execute, /timeout: 600\b.*10 minutes/i)
  }
})

test('protocolPrompt adapts statically to available delegate, codemode, and ctx_search tools', () => {
  const minimal = protocolPrompt({
    reviewDelegate: true,
    hasDelegateTool: false,
    hasCodemode: false,
    hasContextSearch: false,
  })
  assert.doesNotMatch(minimal, /reviewer delegate pass/i)
  assert.doesNotMatch(minimal, /Do not prescribe read-only review delegates/i)
  assert.doesNotMatch(minimal, /acp_delegate/i)
  assert.doesNotMatch(minimal, /codemode/i)
  assert.doesNotMatch(minimal, /ctx_search/i)
  assert.match(minimal, /Batch related read-only checks or sequential shell steps into a single shell call/i)

  const noDelegateOff = protocolPrompt({ reviewDelegate: false, hasDelegateTool: false })
  assert.doesNotMatch(noDelegateOff, /review delegates/i)
  assert.doesNotMatch(noDelegateOff, /acp_delegate/i)

  const withAll = protocolPrompt({
    reviewDelegate: true,
    hasDelegateTool: true,
    hasCodemode: true,
    hasContextSearch: true,
  })
  assert.equal(withAll, PROTOCOL_PROMPT)
  assert.match(withAll, /Batch related read-only checks or sequential shell steps into a single codemode or shell call/i)
  assert.match(withAll, /Launch independent acp_delegate calls in a single turn/i)
  assert.match(withAll, /avoid re-reading a delegate output file when complete output is already included inline/i)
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

test('zero-progress stop guard clarifies execute identity, tracks handoff progress, and trips circuit breaker', () => {
  assert.equal(DEFAULT_ZERO_PROGRESS_LIMIT, 2)

  // Clearer exit_plan_mode block message in Execute mode explicitly states Execute is already active
  const execExitBlock = blockReason('execute', EXIT_PLAN_TOOL, 1, Infinity)
  assert.match(execExitBlock, /already in Execute mode/i)
  assert.match(execExitBlock, /Do NOT call exit_plan_mode/i)
  assert.match(execExitBlock, /request_plan_review/i)

  // Circuit-breaker blocks exit_plan_mode in Plan mode once consecutive zero-progress handoffs reach limit
  assert.equal(blockReason('plan', EXIT_PLAN_TOOL, 1, Infinity, undefined, 0), undefined)
  assert.equal(blockReason('plan', EXIT_PLAN_TOOL, 1, Infinity, undefined, 1), undefined)
  assert.match(blockReason('plan', EXIT_PLAN_TOOL, 2, Infinity, undefined, 2), /zero-progress/i)
  assert.equal(blockReason('plan', 'read', 2, Infinity, undefined, 2), undefined)

  // executeHandoffProgress counts only non-denied, non-handoff tool results after the latest accepted exit_plan_mode
  const denials = new Set(['d_exit', 'd_search', 'cm_denied/1'])
  const baseBranch = [
    { type: 'message', message: { role: 'user', content: 'Do task' } },
    { type: 'message', message: { role: 'toolResult', toolCallId: 'old_read', toolName: 'read', isError: false } },
    { type: 'message', message: { role: 'toolResult', toolCallId: 'exit_1', toolName: EXIT_PLAN_TOOL, isError: false } },
  ]
  assert.deepEqual(executeHandoffProgress(baseBranch, denials), { executedTools: 0, deniedExitPlan: false })

  const onlyDeniedExit = [
    ...baseBranch,
    { type: 'message', message: { role: 'toolResult', toolCallId: 'd_exit', toolName: EXIT_PLAN_TOOL, isError: true } },
    { type: 'message', message: { role: 'toolResult', toolCallId: 'd_search', toolName: 'tool_search', isError: true } },
    {
      type: 'message',
      message: {
        role: 'toolResult',
        toolCallId: 'cm_denied',
        toolName: 'codemode',
        isError: true,
        details: { calls: [{ id: 'cm_denied/1', name: EXIT_PLAN_TOOL, status: 'error' }] },
      },
    },
  ]
  assert.deepEqual(executeHandoffProgress(onlyDeniedExit, denials), { executedTools: 0, deniedExitPlan: true })

  const withRealTool = [
    ...onlyDeniedExit,
    { type: 'message', message: { role: 'toolResult', toolCallId: 'real_bash', toolName: 'bash', isError: false } },
  ]
  assert.deepEqual(executeHandoffProgress(withRealTool, denials), { executedTools: 1, deniedExitPlan: true })

  // isZeroProgressStop fires only on clean Execute text-only stops with 0 executed tools when plannerSignoff is on
  const textOnly = [{ type: 'text', text: 'Harness still refuses plan handoff.' }]
  const withToolCall = [{ type: 'toolCall', name: 'bash', arguments: { command: 'ls' } }]
  assert.equal(isZeroProgressStop({ phase: 'execute', failures: 0, handoffs: 1 }, textOnly, [], { executedTools: 0, plannerSignoff: true }), true)
  assert.equal(isZeroProgressStop({ phase: 'execute', failures: 0, handoffs: 1 }, textOnly, [], { executedTools: 1, plannerSignoff: true }), false)
  assert.equal(isZeroProgressStop({ phase: 'execute', failures: 0, handoffs: 1 }, textOnly, [], { executedTools: 0, plannerSignoff: false }), false)
  assert.equal(isZeroProgressStop({ phase: 'execute', failures: 1, handoffs: 1 }, textOnly, [], { executedTools: 0, plannerSignoff: true }), false)
  assert.equal(isZeroProgressStop({ phase: 'execute', failures: 0, handoffs: 1 }, withToolCall, [], { executedTools: 0, plannerSignoff: true }), false)
  assert.equal(isZeroProgressStop({ phase: 'plan', failures: 0, handoffs: 1 }, textOnly, [], { executedTools: 0, plannerSignoff: true }), false)

  // nextState preserves zeroProgressHandoffs into execute and clears it once Execute runs a real tool
  const planAfterZero = { phase: 'plan', failures: 0, handoffs: 1, zeroProgressHandoffs: 1 }
  const retryExec = nextState(planAfterZero, [{ toolCallId: 'e2', toolName: EXIT_PLAN_TOOL, isError: false }], denials)
  assert.deepEqual(retryExec, { phase: 'execute', failures: 0, handoffs: 2, zeroProgressHandoffs: 1 })

  // Policy denial in Execute does NOT clear zeroProgressHandoffs
  const stillZero = nextState(retryExec, [{ toolCallId: 'd_exit', toolName: EXIT_PLAN_TOOL, isError: true }], denials)
  assert.deepEqual(stillZero, retryExec)

  // Any real non-denied tool call clears zeroProgressHandoffs
  const progressed = nextState(retryExec, [{ toolCallId: 'real_1', toolName: 'bash', isError: false }], denials)
  assert.deepEqual(progressed, { phase: 'execute', failures: 0, handoffs: 2 })
  assert.equal('zeroProgressHandoffs' in progressed, false)
})

test('zero-progress retry handoff text and stripZeroProgressThinking break executor confirmation anchoring', () => {
  // Default exitPlanResultText is unchanged; retry mode prepends explicit directive
  assert.equal(exitPlanResultText(true), EXIT_PLAN_RESULT_TEXT)
  assert.doesNotMatch(exitPlanResultText(true), /EXECUTE MODE ACTIVE — PLANNER DIRECTIVE/)
  const retryOn = exitPlanResultText(true, { zeroProgressRetry: true })
  assert.match(retryOn, /\[EXECUTE MODE ACTIVE — PLANNER DIRECTIVE\]/)
  assert.match(retryOn, /no further user confirmation is pending/i)
  assert.match(retryOn, /immediately execute the first tool call/i)
  assert.ok(retryOn.endsWith(EXIT_PLAN_RESULT_TEXT))
  const retryOff = exitPlanResultText(false, { zeroProgressRetry: true })
  assert.match(retryOff, /\[EXECUTE MODE ACTIVE — PLANNER DIRECTIVE\]/)
  assert.ok(retryOff.endsWith(exitPlanResultText(false)))

  // stripZeroProgressThinking strips thinking/redacted_thinking ONLY on assistant messages right before zero-progress reviews
  const normalAssistant = {
    role: 'assistant',
    content: [
      { type: 'thinking', thinking: '**Normal work**', thinkingSignature: 'sig_ok' },
      { type: 'text', text: 'Working on it.' },
    ],
  }
  const zeroStopAssistant = {
    role: 'assistant',
    content: [
      { type: 'thinking', thinking: '**Awaiting user input**', thinkingSignature: 'sig_stale' },
      { type: 'redacted_thinking', data: 'enc' },
      { type: 'text', text: 'Please confirm before I proceed.' },
    ],
  }
  const zeroReview = {
    role: 'custom',
    customType: STALL_CUSTOM_TYPE,
    content: '[plan review]\nExecutor stopped without running any tools since exit_plan_mode (consecutive zero-progress handoffs: 1/2).',
  }
  const failureStallReview = {
    role: 'custom',
    customType: STALL_CUSTOM_TYPE,
    content: '[plan review]\n5 consecutive executor tool rounds failed.',
  }
  const signoffReview = {
    role: 'custom',
    customType: SIGNOFF_CUSTOM_TYPE,
    content: '[plan review]\nExecutor finished the planned work.',
  }

  // No zero-progress review -> undefined (no-op)
  assert.equal(stripZeroProgressThinking([normalAssistant, failureStallReview]), undefined)
  assert.equal(stripZeroProgressThinking([normalAssistant, signoffReview]), undefined)

  // Strips thinking on zeroStopAssistant while leaving normalAssistant untouched
  const stripped = stripZeroProgressThinking([normalAssistant, failureStallReview, zeroStopAssistant, zeroReview])
  assert.ok(stripped)
  assert.equal(stripped[0], normalAssistant)
  assert.deepEqual(stripped[2].content, [{ type: 'text', text: 'Please confirm before I proceed.' }])

  // Never empties a thinking-only assistant content array
  const thinkingOnly = { role: 'assistant', content: [{ type: 'thinking', thinking: 'only' }] }
  assert.equal(stripZeroProgressThinking([thinkingOnly, zeroReview]), undefined)
})

test('protocol prompt and exit_plan_mode instruct multi-file parallel edit/read batching', () => {
  for (const prompt of [PROTOCOL_PROMPT, protocolPrompt({ hasCodemode: false, hasDelegateTool: false })]) {
    assert.match(prompt, /Batch independent read calls across files in a single turn/i)
    assert.match(prompt, /grouped into multi-file batches\/waves of independent test and source files/i)
    const execute = prompt.split('- Execute mode:')[1]
    assert.match(execute, /emit independent read, edit, and write tool calls across separate files in parallel in a single turn/i)
    assert.match(execute, /disjoint hunks in the same file into one edit/i)
  }
  assert.match(PROTOCOL_PROMPT.split('- Execute mode:')[1], /parallel top-level edit\/write calls over codemode JS wrappers/i)
  assert.doesNotMatch(protocolPrompt({ hasCodemode: false }), /codemode JS wrappers/i)
  assert.match(EXIT_PLAN_PLAN_DESCRIPTION, /grouped into multi-file batches\/waves of independent files/i)
  assert.match(EXIT_PLAN_PLAN_DESCRIPTION, /batching independent TDD red tests and independent green source edits per wave/i)
  assert.match(EXIT_PLAN_RESULT_TEXT, /Batch independent read, edit, and write tool calls across separate files into a single turn/i)
  assert.match(EXIT_PLAN_RESULT_TEXT, /disjoint hunks in one file via edit's edits array/i)
  assert.match(PROTOCOL_PROMPT, /batch independent red test edits into one turn.*batch independent source edits into one turn/i)
  assert.match(PROTOCOL_PROMPT, /set -o pipefail in bash only, since ctx_execute shell runs POSIX sh without pipefail/i)
  assert.match(protocolPrompt({ hasContextSearch: false }), /set -o pipefail in bash only, never POSIX sh/i)
  assert.doesNotMatch(protocolPrompt({ hasContextSearch: false }), /ctx_execute shell/i)
})
