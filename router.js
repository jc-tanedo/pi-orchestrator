export const EXIT_PLAN_TOOL = 'exit_plan_mode'
export const REVIEW_TOOL = 'request_plan_review'
export const STALL_CUSTOM_TYPE = 'orchestrator-plan-review'
export const SIGNOFF_CUSTOM_TYPE = 'orchestrator-plan-signoff'
export const CHECKIN_CUSTOM_TYPE = 'orchestrator-plan-checkin'
export const DEFAULT_STALL_LIMIT = 5
export const DEFAULT_CHECKIN_MINUTES = 4
export const DEFAULT_ZERO_PROGRESS_LIMIT = 2
export const EXECUTOR_EFFORTS = Object.freeze(['low', 'medium', 'high'])
export const INITIAL_STATE = Object.freeze({ phase: 'plan', failures: 0, handoffs: 0 })
export const EDIT_TOOLS = new Set(['edit', 'write', 'apply_patch'])
export const COMMAND_TOOLS = new Set(['bash', 'ctx_execute', 'ctx_batch'])
const THINKING_LEVEL_ORDER = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']
const normalizeExecutorEffort = value => (EXECUTOR_EFFORTS.includes(value) ? value : undefined)

const VERIFICATION_GUIDANCE = 'For a clear in-scope verification failure (lint, type error, command typo or wrong timeout units), make one local correction and rerun the failed gate once. Preserve scope, coverage, assertions and safeguards. Call request_plan_review immediately for an unclear cause, a design decision, a plan conflict or an explicit re-plan trigger, and if the retry fails.'

export const EXIT_PLAN_PLAN_DESCRIPTION = 'Prescriptive, self-contained execution plan grounded in inspected code—not a rephrase of the user request and never an "inspect files and implement" or read-only bounce handoff solely to return via request_plan_review. Use 1-2 sentences only for mechanical operations, no-edit previews/demos, or edits whose exact files, symbols, changes, and verification commands are already spelled out earlier in context (approving high-level Q&A or direction does not qualify). On scheduled check-in [plan review] turns where the concrete plan is already in context, use a terse delta handoff (remaining steps and any course-corrections) instead of restating unchanged sections. For code changes, bug fixes, or refactors, specify exact target files and symbols, chosen design and invariants, ordered concrete edits grouped into multi-file batches/waves of independent files (batching independent TDD red tests and independent green source edits per wave rather than single-file rebuild loops; include key edge cases and tests), exact fail-fast verification commands covering every touched package/workspace with expected outcomes, pitfalls/non-goals, and a "Re-plan if:" list. Reserve "Re-plan if" for scope changes, missing decisions, invalid assumptions or unresolved failures. Leave routine verification corrections to Execute. Resolve blocking read-only prerequisites (versions, registry/API lookups, schemas) in Plan mode first rather than embedding them as step 1 of Execute. For investigative or conditional ops ("check/diagnose X and fix if wrong"), confirm endpoints, credentials, actual state, and root cause in Plan mode first—never hand off an open-ended "check and fix if needed" plan.'
export function exitPlanResultText(plannerSignoff = true, { zeroProgressRetry = false } = {}) {
  const completionClause = plannerSignoff
    ? 'verify every planned requirement and final-reply caveat is covered, and return a brief factual summary of changes and verification results (control returns to Plan mode for final verification and user reply).'
    : 'verify every planned requirement and final-reply caveat is covered, and reply directly to the user when complete.'
  const base = `Plan mode is now off. Treat the plan above as authoritative—follow its chosen approach, edits, and invariants in order, batch independent read, edit, and write tool calls across separate files into a single turn (and combine disjoint hunks in one file via edit's edits array) instead of spending one turn per file, run its exact verification commands (never dismissing a failing gate as pre-existing without verifying against HEAD), ${completionClause} ${VERIFICATION_GUIDANCE} Call request_plan_review before editing if a non-trivial coding plan is too high-level (missing concrete target files/symbols, design/API choices, or verification commands), or if you hit a blocker, need a decision, find codebase reality contradicts the plan, or trigger a "Re-plan if" condition. Never reply to the user that the planned task could not be completed without first calling request_plan_review.`
  if (!zeroProgressRetry) return base
  return `[EXECUTE MODE ACTIVE — PLANNER DIRECTIVE] The planner reviewed your previous message and resolved any open questions or sign-off gaps; no further user confirmation is pending. Do NOT stop with a text-only reply or ask the user to confirm again—immediately execute the first tool call from the plan above (or call request_plan_review if genuinely blocked).\n\n${base}`
}
export const EXIT_PLAN_RESULT_TEXT = exitPlanResultText(true)
export const REVIEW_TOOL_DESCRIPTION = 'Executor only: call alone to return control to plan mode on a blocker, missing decision, underspecified high-level coding plan, assumption mismatch, unresolved verification failure, or Re-plan trigger.'

export function protocolPrompt({
  reviewDelegate = true,
  plannerSignoff = true,
  hasDelegateTool = true,
  hasContextSearch = true,
  hasCodemode = true,
} = {}) {
  const planReviewGuidance = !hasDelegateTool
    ? ''
    : reviewDelegate
      ? ' For large or multi-file changes, include a single read-only reviewer delegate pass (checking the git diff against the plan\'s requirements and invariants) before running slow full-suite verification gates. For large changes, assign 2-4 reviewers in parallel to distinct relevant risks (e.g. gameplay correctness, multiplayer state, operational safety). Use one reviewer for a narrow diff.'
      : ' Do not prescribe read-only review delegates in the plan.'
  const executeReviewGuidance = !hasDelegateTool
    ? ''
    : reviewDelegate
      ? ' For a parallel review, launch all acp_delegate calls with agent="reviewer" and async=true before waiting. Collect findings from all reviewers and reconcile overlaps; if any reviewer reports a blocking or non-trivial defect (anything beyond a trivial typo/lint fix), call request_plan_review with the reconciled findings so Plan mode triages which findings are real and prescribes the exact fix. If you use read-only review delegates, run the review pass before slow full-suite verification gates (so fixes are verified once), wait for a pre-gate review pass to finish (with a realistic wait timeout rather than starting the gated build, launch, or slow suite while it is still running), brief the reviewer with the plan\'s requirements and target files rather than your own unverified assumptions, and run at most one focused review pass unless a blocking defect requires re-checking; do not chase speculative edge cases.'
      : ' Do not run read-only review delegate passes unless the user explicitly asks.'
  const codemodeClause = hasCodemode
    ? ', and do not pass scripts or state across the handoff via codemode store/load'
    : ''
  const contextSearchClause = hasContextSearch
    ? ' query any truncated command output via its retrieval handle (e.g. ctx_search) instead of re-running the command,'
    : ''
  const pipefailClause = hasContextSearch
    ? 'set -o pipefail in bash only, since ctx_execute shell runs POSIX sh without pipefail'
    : 'set -o pipefail in bash only, never POSIX sh'
  const executeFinishClause = plannerSignoff
    ? 'give a brief factual summary of changes and verification results—control returns to Plan mode for final verification and the user-facing reply.'
    : 'reply directly to the user when finished.'
  const batchChecksClause = hasCodemode
    ? ' Batch related read-only checks or sequential shell steps into a single codemode or shell call instead of spending one turn per probe.'
    : ' Batch related read-only checks or sequential shell steps into a single shell call instead of spending one turn per probe.'
  const batchEditNote = hasCodemode
    ? ' (preferring parallel top-level edit/write calls over codemode JS wrappers so each file gets clean matching and LSP diagnostics)'
    : ''
  const delegateBatchClause = hasDelegateTool
    ? ' Launch independent acp_delegate calls in a single turn rather than sequentially, and avoid re-reading a delegate output file when complete output is already included inline.'
    : ''
  const planDelegateRule = hasDelegateTool
    ? ' Never prescribe researcher delegates in an Execute plan (Execute blocks them; use reviewer or worker delegates if Execute needs subagents).'
    : ''
  return `Two-phase orchestration: Plan mode runs on the planner model; Execute mode runs on the executor model.

Every new user message and every [plan review] hand-back starts in Plan mode. Minimize round-trips:${batchChecksClause} Batch independent read calls across files in a single turn.${delegateBatchClause}
- Plan mode: Plan mode is strictly read-only: editing tools (edit, write, apply_patch) are refused, and you must never run state-changing or external commands with side effects (e.g. git commit/push, rm, installs, plugin/config/service changes, CLI/API writes) in Plan mode. Read-only external lookups (e.g. registry, API, or docs GET requests) are allowed—do not forbid them when delegating to read-only researchers. Any action that modifies state or has external effects must go through exit_plan_mode, however small. Use observational tools to inspect the relevant code before making design or implementation decisions.
  - Pure questions or explanations answerable from context or a single quick read-only lookup (no side effects, no multi-command inspection): answer directly without calling exit_plan_mode.
  - Mechanical operations whose exact targets, paths, and script/command behavior are already known in context, no-edit visual previews/demos/screenshots, or edits already spelled out in full earlier in context (e.g. applying an already-written diff/spec, committing/pushing, capturing previews, running a routine or multi-command verification/audit check): do not re-read files already in context or run pre-checks—call exit_plan_mode alone on your first step with a 1-2 sentence plan. If a target host path, repo location, or script's behavior is not yet in context, inspect it in Plan mode first rather than treating it as a mechanical fast-path. Approving high-level direction or Q&A answers (e.g. "yes to all", "go ahead" after design questions) is not a concrete plan—you must still inspect the code and write a full prescriptive plan below.
  - Code changes, bug fixes, refactors, or any task requiring design/implementation judgment (even single-file): inspect the relevant files, symbols, callers, and tests first so your plan is grounded in the actual codebase, resolve ambiguity with the user, then call exit_plan_mode alone with a prescriptive, self-contained plan—never just a rephrase of the user's request and never an "inspect files and implement" handoff that punts code or API design to Execute mode. Make the concrete engineering decisions up front: exact target files and symbols, chosen approach and data flow/invariants, ordered step-by-step edits grouped into multi-file batches/waves of independent test and source files (for multiple independent TDD fixes, batch independent red test edits into one turn and one focused red run, then batch independent source edits into one turn and one build/green run instead of repeating single-file rebuild loops; include key edge cases and tests to add/update), exact fail-fast verification commands covering every touched package/workspace with expected outcomes, pitfalls/non-goals, and a "Re-plan if:" list.${planReviewGuidance} Leave routine read-only checks, red-green/TDD test runs, and verification execution to Execute mode${codemodeClause}. Resolve blocking read-only prerequisites (e.g. target versions, registry/API lookups, schemas) in Plan mode before calling exit_plan_mode rather than embedding them as step 1 of an Execute plan. Never prescribe tool_search in an Execute plan (Execute blocks it; load any needed tools in Plan mode first).${planDelegateRule} For investigative or conditional ops ("check/diagnose X and fix if wrong"), confirm endpoints, credentials, actual state, and root cause in Plan mode first; only call exit_plan_mode once the exact mutation is known (or answer directly if no change is needed or a user decision is required). Never hand off a read-only lookup to Execute mode solely to return the findings via request_plan_review—run that lookup in Plan mode so you can hand off a concrete execution plan.
  - On [plan review]: compare observed progress against the plan and any new user input, then call exit_plan_mode with remaining or revised steps (for a scheduled progress check-in where the plan is already in context, send a terse delta handoff without restating unchanged sections and keep the same or lower effort unless a concrete blocker warrants raising it), or answer directly if complete and verified.
  - When calling exit_plan_mode, optionally set effort (capped at the user's selected thinking level)—lean toward lower effort because large changes get reviewer checks and failures escalate back to Plan mode: low by default for straightforward plans, mechanical edits, previews/demos, git/release ops, routine checks, CLI/API ops, and most concrete well-specified edits; medium for multi-file implementation, red-green TDD, or work needing local judgment; high only for post-review/post-stall retries or unusually tricky debugging.
- Execute mode: Treat the latest plan as authoritative—focus Execute on generating code, editing files, and running the planned commands/tests rather than open-ended research, tool discovery, or silently redesigning or dropping requirements. If you delegate part of the plan to workers, pass exact file paths, symbol/API names, and invariants verbatim instead of paraphrasing them. Implement in order, run the exact final verification commands in the plan (dropping red-phase test filters like --test-name-pattern, avoiding unrequested full-suite re-runs, and using fail-fast commands with && or ${pipefailClause} for pipelines),${contextSearchClause} verify every planned requirement and final-reply caveat is covered, and ${executeFinishClause}${executeReviewGuidance}
  - Batch file operations: emit independent read, edit, and write tool calls across separate files in parallel in a single turn${batchEditNote}, and combine disjoint hunks in the same file into one edit({ path, edits: [...] }) call instead of spending one turn per file.
  - Pi's bash tool takes timeout in seconds. Use timeout: 600 for 10 minutes. Convert millisecond values to seconds before passing them to bash.
  - ${VERIFICATION_GUIDANCE}
  - Never dismiss a failing type-check, build, lint, or test gate as pre-existing without verifying against HEAD. Fix obvious syntax, regex, or CLI flag typos in your own one-off probe commands locally before escalating.
  - Do not call exit_plan_mode in Execute mode.
  - Call request_plan_review alone before editing if a non-trivial coding plan is too high-level (omits concrete target files/symbols, API/interface choices, or verification commands and leaves you to inspect and design the solution—do not escalate mechanical or already-specified 1-2 sentence tasks), or whenever blocked, missing a design decision, codebase reality contradicts plan assumptions, or hitting a "Re-plan if:" trigger (repeated consecutive failing tool rounds also return to Plan mode). Never reply to the user that the planned task could not be completed without first calling request_plan_review.

Speak as one assistant; do not announce internal role switches unless asked.`
}

export const PROTOCOL_PROMPT = protocolPrompt()

export function blockReason(phase, toolName, handoffs = 0, maxAttempts = Infinity, input, zeroProgressHandoffs = 0, zeroProgressLimit = DEFAULT_ZERO_PROGRESS_LIMIT) {
  if (phase === 'plan') {
    if (EDIT_TOOLS.has(toolName)) {
      return 'Editing tools are disabled in plan mode. Inspect if needed, then call exit_plan_mode with a plan.'
    }
    if (toolName === REVIEW_TOOL) return 'request_plan_review is only available in execute mode.'
    if (toolName === EXIT_PLAN_TOOL && handoffs >= maxAttempts) {
      return 'Execution limit reached. Summarize progress and remaining blockers.'
    }
    if (toolName === EXIT_PLAN_TOOL && zeroProgressHandoffs >= zeroProgressLimit) {
      return 'Zero-progress loop guard triggered: executor stopped without running any tools repeatedly. Do not call exit_plan_mode again; summarize the current state and ask the user how to proceed.'
    }
    return undefined
  }
  if (toolName === EXIT_PLAN_TOOL) {
    return 'You are ALREADY in Execute mode — Plan mode is already exited. Do NOT call exit_plan_mode; execute the plan directly with edit, write, bash, or ctx_execute (or call request_plan_review only if blocked).'
  }
  if (toolName === 'tool_search') {
    return 'tool_search is only available in plan mode. Use request_plan_review if you need a tool that was not loaded in the plan.'
  }
  if (toolName === 'acp_delegate' && typeof input?.agent === 'string' && input.agent.trim().toLowerCase() === 'researcher') {
    return 'Researcher delegates are only available in plan mode. Use request_plan_review so the planner can run open-ended research and update the plan.'
  }
  return undefined
}

const CTX_EXECUTE_NONZERO_EXIT = /^exit [1-9]\d* · /

function resultText(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content.find(part => part?.type === 'text' && typeof part.text === 'string')?.text ?? ''
}

export function isToolFailure(result, policyDenials) {
  if (policyDenials?.has(result.toolCallId)) return false
  if (result.toolName === 'codemode') {
    const errored = (result.details?.calls ?? []).filter(call => call.status === 'error')
    if (errored.length > 0) return !errored.every(call => policyDenials?.has(call.id))
  }
  if (result.toolName === 'ctx_execute' && CTX_EXECUTE_NONZERO_EXIT.test(resultText(result.content))) {
    return true
  }
  return Boolean(result.isError)
}

const succeededTool = (results, toolName, policyDenials) => results.some(
  result => result.toolName === toolName && !result.isError && !policyDenials?.has(result.toolCallId),
)

export function isStandaloneHandoff(content) {
  const calls = content?.filter(part => part.type === 'toolCall') ?? []
  if (!calls.some(call => [EXIT_PLAN_TOOL, REVIEW_TOOL].includes(call.name))) return undefined
  return calls.length === 1 && [EXIT_PLAN_TOOL, REVIEW_TOOL].includes(calls[0].name)
}

function effectiveResults(results, standaloneHandoff) {
  return standaloneHandoff === false
    ? results.filter(result => ![EXIT_PLAN_TOOL, REVIEW_TOOL].includes(result.toolName))
    : results
}

/** Extract a valid optional executor effort from an assistant's exit_plan_mode tool call. */
export function exitPlanEffort(content) {
  const call = content?.find(part => part.type === 'toolCall' && part.name === EXIT_PLAN_TOOL)
  return normalizeExecutorEffort(call?.arguments?.effort)
}

/** Cap a requested thinking level so it never exceeds the user-selected ceiling. */
export function capThinkingLevel(requested, cap) {
  const requestedIndex = THINKING_LEVEL_ORDER.indexOf(requested)
  if (requestedIndex === -1) return cap
  const capIndex = THINKING_LEVEL_ORDER.indexOf(cap)
  if (capIndex === -1) return requested
  return requestedIndex <= capIndex ? requested : cap
}

function isCommandFailure(result, policyDenials) {
  if (policyDenials?.has(result.toolCallId)) return false
  if (COMMAND_TOOLS.has(result.toolName)) return isToolFailure(result, policyDenials)
  if (result.toolName === 'codemode') {
    const calls = result.details?.calls ?? []
    return calls.some(call => COMMAND_TOOLS.has(call.name) && call.status === 'error' && !policyDenials?.has(call.id))
  }
  return false
}

function isCommandSuccess(result, policyDenials) {
  if (policyDenials?.has(result.toolCallId)) return false
  if (COMMAND_TOOLS.has(result.toolName)) return !isToolFailure(result, policyDenials)
  if (result.toolName === 'codemode') {
    const calls = result.details?.calls ?? []
    return !isCommandFailure(result, policyDenials)
      && calls.some(call => COMMAND_TOOLS.has(call.name) && call.status === 'ok' && !policyDenials?.has(call.id))
  }
  return false
}

function nextCommandFailureCount(state, effective, policyDenials) {
  const previous = state.commandFailures ?? 0
  if (effective.some(result => isCommandFailure(result, policyDenials))) return previous + 1
  if (effective.some(result => isCommandSuccess(result, policyDenials))) return 0
  return previous
}

export function stallReason(state, results, policyDenials, standaloneHandoff = true, stallLimit = DEFAULT_STALL_LIMIT) {
  const effective = effectiveResults(results, standaloneHandoff)
  if (state.phase !== 'execute' || succeededTool(effective, REVIEW_TOOL, policyDenials)) return undefined
  if (effective.some(result => isToolFailure(result, policyDenials)) && state.failures + 1 >= stallLimit) {
    return 'consecutive'
  }
  if (effective.some(result => isCommandFailure(result, policyDenials)) && (state.commandFailures ?? 0) + 1 >= stallLimit) {
    return 'command'
  }
  return undefined
}

export function isStallRound(state, results, policyDenials, standaloneHandoff = true, stallLimit = DEFAULT_STALL_LIMIT) {
  return stallReason(state, results, policyDenials, standaloneHandoff, stallLimit) !== undefined
}

export function isUnresolvedSurrender(state, content, results = [], stallLimit = DEFAULT_STALL_LIMIT) {
  if (state.phase !== 'execute' || stallLimit === Infinity) return false
  if ((state.failures ?? 0) <= 0 && (state.commandFailures ?? 0) <= 0) return false
  if (results.length > 0) return false
  const calls = content?.filter(part => part.type === 'toolCall') ?? []
  return calls.length === 0
}

function isPolicyDeniedToolResult(result, policyDenials) {
  if (policyDenials?.has(result.toolCallId)) return true
  if (result.toolName === EXIT_PLAN_TOOL || result.toolName === REVIEW_TOOL) return true
  if (result.toolName === 'codemode') {
    const calls = result.details?.calls ?? []
    if (calls.length > 0 && calls.every(call => policyDenials?.has(call.id) || call.name === EXIT_PLAN_TOOL || call.name === REVIEW_TOOL)) {
      return true
    }
  }
  return false
}

export function executeHandoffProgress(branch, policyDenials) {
  let executedTools = 0
  let deniedExitPlan = false
  if (!Array.isArray(branch)) return { executedTools, deniedExitPlan }
  for (let i = branch.length - 1; i >= 0; i--) {
    const entry = branch[i]
    const msg = entry?.type === 'message' ? entry.message : entry
    if (!msg) continue
    if (msg.role === 'user' && !isDelegateNotice(msg)) break
    if (msg.role !== 'toolResult') continue
    if (msg.toolName === EXIT_PLAN_TOOL && !msg.isError && !policyDenials?.has(msg.toolCallId)) break
    if (msg.toolName === EXIT_PLAN_TOOL && msg.isError) {
      deniedExitPlan = true
      continue
    }
    if (msg.toolName === 'codemode' && (msg.details?.calls ?? []).some(call => call.name === EXIT_PLAN_TOOL && call.status === 'error')) {
      deniedExitPlan = true
    }
    if (!isPolicyDeniedToolResult(msg, policyDenials)) executedTools++
  }
  return { executedTools, deniedExitPlan }
}

const ZERO_PROGRESS_MARKER = 'Executor stopped without running any tools'
const THINKING_PART_TYPES = new Set(['thinking', 'redacted_thinking'])

function isZeroProgressReviewMessage(message) {
  if (!message || message.role !== 'custom' || message.customType !== STALL_CUSTOM_TYPE) return false
  return resultText(message.content).includes(ZERO_PROGRESS_MARKER)
}

export function stripZeroProgressThinking(messages) {
  if (!Array.isArray(messages) || messages.length < 2) return undefined
  let changed = false
  const next = messages.slice()
  for (let i = 1; i < next.length; i++) {
    if (!isZeroProgressReviewMessage(next[i])) continue
    const prev = next[i - 1]
    if (!prev || prev.role !== 'assistant' || !Array.isArray(prev.content)) continue
    if (!prev.content.some(part => THINKING_PART_TYPES.has(part?.type))) continue
    const filtered = prev.content.filter(part => !THINKING_PART_TYPES.has(part?.type))
    if (filtered.length === 0) continue
    next[i - 1] = { ...prev, content: filtered }
    changed = true
  }
  return changed ? next : undefined
}

export function isZeroProgressStop(state, content, results = [], options = {}) {
  const { executedTools = 0, plannerSignoff = true } = options
  if (!plannerSignoff || state.phase !== 'execute') return false
  if ((state.failures ?? 0) > 0 || (state.commandFailures ?? 0) > 0) return false
  if (results.length > 0) return false
  const calls = content?.filter(part => part.type === 'toolCall') ?? []
  return calls.length === 0 && executedTools === 0
}

export function isPlannerSignoff(state, content, results = [], plannerSignoff = true) {
  if (!plannerSignoff || state.phase !== 'execute') return false
  if ((state.failures ?? 0) > 0 || (state.commandFailures ?? 0) > 0) return false
  if (results.length > 0) return false
  const calls = content?.filter(part => part.type === 'toolCall') ?? []
  return calls.length === 0
}

export function isExecutorTurnError(state, outcome, assistant, stallLimit = DEFAULT_STALL_LIMIT) {
  return state.phase === 'execute'
    && outcome === 'error'
    && stallLimit !== Infinity
    && assistant?.stopReason === 'error'
}

export function isCheckinDue(state, results = [], options = {}) {
  const {
    elapsedMs = 0,
    checkinMinutes = DEFAULT_CHECKIN_MINUTES,
    pendingDelegates = 0,
    maxAttempts = Infinity,
    policyDenials,
    standaloneHandoff = true,
  } = options
  if (state.phase !== 'execute') return false
  if (!Number.isFinite(checkinMinutes) || checkinMinutes <= 0) return false
  if (state.handoffs >= maxAttempts || pendingDelegates > 0) return false
  const effective = effectiveResults(results, standaloneHandoff)
  if (effective.length === 0 || succeededTool(effective, REVIEW_TOOL, policyDenials)) return false
  return elapsedMs >= checkinMinutes * 60_000
}

export function nextState(state, results, policyDenials, standaloneHandoff = true, options = {}) {
  const { stallLimit = DEFAULT_STALL_LIMIT, executorEffort } = options
  const effective = effectiveResults(results, standaloneHandoff)
  if (state.phase === 'plan') {
    if (!succeededTool(effective, EXIT_PLAN_TOOL, policyDenials)) return state
    const effort = normalizeExecutorEffort(executorEffort)
    return {
      phase: 'execute',
      failures: 0,
      handoffs: state.handoffs + 1,
      ...(effort ? { executorEffort: effort } : {}),
      ...(state.zeroProgressHandoffs > 0 ? { zeroProgressHandoffs: state.zeroProgressHandoffs } : {}),
    }
  }
  if (succeededTool(effective, REVIEW_TOOL, policyDenials)) {
    return { phase: 'plan', failures: 0, handoffs: state.handoffs }
  }
  const hasFailure = effective.some(result => isToolFailure(result, policyDenials))
  const hasSuccess = !hasFailure && effective.some(result => !policyDenials?.has(result.toolCallId))
  const hasExecuted = effective.some(result => !isPolicyDeniedToolResult(result, policyDenials))
  const failures = hasFailure ? state.failures + 1 : (hasSuccess ? 0 : state.failures)
  const commandFailures = nextCommandFailureCount(state, effective, policyDenials)
  if ((hasFailure && failures >= stallLimit) || (commandFailures > (state.commandFailures ?? 0) && commandFailures >= stallLimit)) {
    return { phase: 'plan', failures: 0, handoffs: state.handoffs }
  }
  const zeroProgressHandoffs = hasExecuted ? 0 : (state.zeroProgressHandoffs ?? 0)
  if (failures === state.failures
    && commandFailures === (state.commandFailures ?? 0)
    && zeroProgressHandoffs === (state.zeroProgressHandoffs ?? 0)) {
    return state
  }
  const next = { phase: 'execute', failures, handoffs: state.handoffs }
  if (commandFailures > 0) next.commandFailures = commandFailures
  if (state.executorEffort) next.executorEffort = state.executorEffort
  if (zeroProgressHandoffs > 0) next.zeroProgressHandoffs = zeroProgressHandoffs
  return next
}

// ACP can steer via a structured custom message or a legacy user-shaped envelope (single or batched, with optional recovery prefix).
const DELEGATE_NOTICE_HEADER = /^(?:⚠️ Recovery notice: \d+ earlier delegate results? never reached you \(notification delivery failed\)[^\n]*\n\n)?(?:\[acp_delegate (?:completed|FAILED[^\]]*|cancelled)\] |\[acp_delegate\] \d+ delegates finished \()/

export function isDelegateNotice(message) {
  if (message.role === 'custom') return message.customType === 'billion-context:delegate-notification'
  if (message.role !== 'user') return false
  const content = message.content
  const text = typeof content === 'string' ? content : content?.length === 1 && content[0].text
  return typeof text === 'string'
    && DELEGATE_NOTICE_HEADER.test(text)
    && /^\[acp_delegate (?:completed|FAILED[^\]]*|cancelled)\] /m.test(text)
    && /\brunId `del_[\w-]+`/.test(text)
    && /This is an automated system (?:message, NOT a user request|notification, NOT a user message)\./.test(text)
}

export function noticeOnly(messages) {
  const tail = messages.slice(messages.findLastIndex(message => message.role === 'assistant') + 1)
  return tail.some(isDelegateNotice) && !tail.some(message => message.role === 'user' && !isDelegateNotice(message))
}
