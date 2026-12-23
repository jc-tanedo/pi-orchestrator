import { homedir } from 'node:os'
import { Type } from 'typebox'
import { getAgentDir } from '@earendil-works/pi-coding-agent'
import {
  formatCheckinMinutes,
  formatLimit,
  loadConfig,
  parseBooleanToggle,
  parseCheckinMinutes,
  parsePositiveLimit,
  resolveSettings,
  saveConfig,
} from './config.js'
import { directModels, registerCustomPairs } from './custom-pairs.js'
import { createDelegateTracker, expandDelegateNoticeMessage, expandDelegateOutput } from './delegates.js'
import { applyPluginTuning, formatTuningSummary, planPluginTuning } from './plugin-settings.js'
import {
  CHECKIN_CUSTOM_TYPE,
  DEFAULT_CHECKIN_MINUTES,
  DEFAULT_STALL_LIMIT,
  DEFAULT_ZERO_PROGRESS_LIMIT,
  EXECUTOR_EFFORTS,
  EXIT_PLAN_PLAN_DESCRIPTION,
  EXIT_PLAN_TOOL,
  INITIAL_STATE,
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
  isExecutorTurnError,
  isPlannerSignoff,
  isStandaloneHandoff,
  isToolFailure,
  isUnresolvedSurrender,
  isZeroProgressStop,
  nextState,
  noticeOnly,
  protocolPrompt,
  stallReason,
  stripZeroProgressThinking,
} from './router.js'
import { createStats } from './stats.js'

const ORCHESTRATOR_PROVIDERS = new Set(['orchestrator', 'orchestrator-chatgpt', 'orchestrator-anthropic'])
const isOrchestratorProvider = provider => ORCHESTRATOR_PROVIDERS.has(provider)
const selected = ctx => isOrchestratorProvider(ctx.model?.provider)
const gptPairs = [['Astra', 'Luna'], ['Sol', 'Luna'], ['Astra', 'Sol'], ['Astra', 'Astra']]
const anthropicPairs = [
  ['Fable', 'Haiku'], ['Fable', 'Sonnet'], ['Fable', 'Fable'],
  ['Opus', 'Haiku'], ['Opus', 'Sonnet'], ['Sonnet', 'Haiku'], ['Opus', 'Opus'],
]
const sameModelPresets = new Map([
  ['low', { planner: 'high', executor: 'low' }],
  ['medium', { planner: 'xhigh', executor: 'medium' }],
  ['high', { planner: 'max', executor: 'high' }],
])
const roleEfforts = (planner, executor, custom, level) => !custom && planner === executor
  ? sameModelPresets.get(level) ?? sameModelPresets.get('medium')
  : undefined
const pairId = ([planner, executor]) => (planner + '-' + executor).toLowerCase()
const gptPattern = (prefix, family) => new RegExp('^' + prefix + 'gpt-(\\d+(?:\\.\\d+)*)-' + family.toLowerCase() + '$')
const claudePattern = (prefix, family) => new RegExp('^' + prefix + 'claude-' + family.toLowerCase() + '-(\\d{1,3}(?:[.-]\\d{1,3})*)$')
const presetGroups = [
  { virtualProvider: 'orchestrator', sourceProvider: 'litellm', pairs: gptPairs, pattern: family => gptPattern('chatgpt/', family) },
  { virtualProvider: 'orchestrator', sourceProvider: 'litellm', pairs: anthropicPairs, pattern: family => claudePattern('(?:anthropic/)?', family) },
  { virtualProvider: 'orchestrator-chatgpt', sourceProvider: 'openai-codex', pairs: gptPairs, pattern: family => gptPattern('', family) },
  { virtualProvider: 'orchestrator-anthropic', sourceProvider: 'anthropic', pairs: anthropicPairs, pattern: family => claudePattern('', family) },
]
const snapshotKey = (sourceProvider, family) => `${sourceProvider}:${family}`

class MissingFamilyModelError extends Error {
  constructor(sourceProvider, family) {
    super(`No stable ${sourceProvider} model found for family ${family}`)
    this.sourceProvider = sourceProvider
    this.family = family
  }
}

function latestModel(registry, sourceProvider, family, pattern) {
  const regex = pattern(family)
  const candidates = registry.getAvailable()
    .filter(model => model.provider === sourceProvider && model.api !== 'pi-virtual')
    .flatMap(model => {
      const match = model.id.match(regex)
      return match ? [{ model, version: match[1].split(/[.-]/).map(Number) }] : []
    })
  candidates.sort((a, b) => {
    const length = Math.max(a.version.length, b.version.length)
    for (let index = 0; index < length; index++) {
      const diff = (a.version[index] ?? 0) - (b.version[index] ?? 0)
      if (diff !== 0) return diff
    }
    return a.model.id.localeCompare(b.model.id)
  })
  const latest = candidates.at(-1)
  if (!latest) throw new MissingFamilyModelError(sourceProvider, family)
  return { model: latest.model, version: latest.version.join('.') }
}

function versionedFamily(snapshot, sourceProvider, family) {
  const entry = snapshot.get(snapshotKey(sourceProvider, family))
  return entry ? family + ' ' + entry.version : family
}

const shortModelLabel = key => key.split('/').filter(Boolean).at(-1) ?? key

function minPositive(...values) {
  const valid = values.filter(value => typeof value === 'number' && Number.isFinite(value) && value > 0)
  return valid.length ? Math.min(...valid) : undefined
}

function latestBranchState(ctx) {
  return ctx.sessionManager.getBranch().findLast(
    item => item.type === 'custom' && item.customType === 'pi.virtual-model-state' && isOrchestratorProvider(item.data?.provider),
  )
}

function branchState(ctx) {
  return latestBranchState(ctx)?.data?.state ?? INITIAL_STATE
}

function latestAssistant(ctx) {
  return ctx.sessionManager.getBranch().findLast(
    item => item.type === 'message' && item.message?.role === 'assistant',
  )?.message
}

function hasUnprocessedRound(ctx) {
  const branch = ctx.sessionManager.getBranch()
  const stateIndex = branch.findLastIndex(
    item => item.type === 'custom' && item.customType === 'pi.virtual-model-state' && isOrchestratorProvider(item.data?.provider),
  )
  const assistantIndex = branch.findLastIndex(item => item.type === 'message' && item.message?.role === 'assistant')
  return assistantIndex > stateIndex
}

export default function orchestrator(pi) {
  const agentDir = getAgentDir()
  let { maxAttempts, stallLimit, reviewDelegate, plannerSignoff, checkinMinutes } = resolveSettings({
    persisted: loadConfig(agentDir),
    defaults: {
      maxAttempts: Infinity,
      stallLimit: DEFAULT_STALL_LIMIT,
      reviewDelegate: true,
      plannerSignoff: true,
      checkinMinutes: DEFAULT_CHECKIN_MINUTES,
    },
  })
  const persistSetting = patch => {
    try {
      saveConfig(agentDir, patch)
    } catch (error) {
      console.warn(`Cannot save orchestrator config: ${error.message}`)
    }
  }

  const stats = createStats()
  const delegates = createDelegateTracker()
  const policyDenials = new Set()
  const correctedTimeouts = new Set()
  const noticeCache = new Map()
  let requestActive = false
  let executeStartedAt = null
  let modelSnapshot = new Map()
  const pairPlanners = new Map()

  const resetRunState = () => {
    requestActive = false
    executeStartedAt = null
  }
  const hasTool = name => pi.getActiveTools().includes(name)
    || pi.getAllTools().some(tool => tool.name === name && tool.exposure !== 'hidden')

  function formatStatus(state) {
    const phase = state.phase === 'execute'
      ? `EXEC${state.executorEffort ? ` (${state.executorEffort})` : ''}`
      : 'PLAN'
    const parts = [`orchestrator: ${phase}`]
    const fails = Math.max(state.failures ?? 0, state.commandFailures ?? 0)
    if (state.phase === 'execute' && fails > 0) parts.push(`fails ${fails}/${formatLimit(stallLimit)}`)
    const pending = delegates.pendingCount()
    if (pending > 0) parts.push(`delegates ${pending}`)
    return parts.join(' · ')
  }

  function updateStatus(ctx, overrideState) {
    if (!selected(ctx)) {
      ctx.ui.setStatus('orchestrator', undefined)
      return
    }
    ctx.ui.setStatus('orchestrator', formatStatus(overrideState ?? branchState(ctx)))
  }

  pi.on('message_end', (event, ctx) => {
    stats.message(event.message)
    delegates.onMessage(event.message)
    if (selected(ctx)) updateStatus(ctx)
  })
  pi.on('session_tree', (_event, ctx) => {
    resetRunState()
    policyDenials.clear()
    delegates.reset()
    stats.reset()
    updateStatus(ctx)
  })
  pi.on('model_select', (_event, ctx) => updateStatus(ctx))
  pi.on('agent_settled', (_event, ctx) => {
    resetRunState()
    stats.finish()
    updateStatus(ctx)
  })

  pi.registerTool({
    name: EXIT_PLAN_TOOL,
    label: 'Exit plan mode',
    defaultActive: false,
    exposure: 'model-only',
    executionMode: 'sequential',
    description: 'Planner only: call alone with a prescriptive, self-contained plan to hand execution to the executor.',
    parameters: Type.Object({
      plan: Type.String({ minLength: 1, description: EXIT_PLAN_PLAN_DESCRIPTION }),
      effort: Type.Optional(Type.Union(
        EXECUTOR_EFFORTS.map(level => Type.Literal(level)),
        {
          description: 'Optional executor reasoning effort (capped at the selected thinking level)—lean lower since reviewers and plan-review escalation catch issues: low by default for straightforward mechanical edits/commands/git/routine checks and most concrete plans, medium for multi-file implementation/TDD, high only for post-review/post-stall retries or unusually tricky debugging.',
        },
      )),
    }),
    async execute(_id, _params, _signal, _onUpdate, ctx) {
      if (isStandaloneHandoff(latestAssistant(ctx)?.content) !== true) {
        return { content: [{ type: 'text', text: 'Handoff tools must be the only tool call in an assistant response.' }], details: {}, isError: true }
      }
      const zeroProgressRetry = (branchState(ctx).zeroProgressHandoffs ?? 0) > 0
      return {
        content: [{
          type: 'text',
          text: exitPlanResultText(plannerSignoff, { zeroProgressRetry }),
        }],
        details: {},
      }
    },
  })

  pi.registerTool({
    name: REVIEW_TOOL,
    label: 'Request plan review',
    defaultActive: false,
    exposure: 'model-only',
    executionMode: 'sequential',
    description: REVIEW_TOOL_DESCRIPTION,
    parameters: Type.Object({ report: Type.String({ minLength: 1 }) }),
    async execute(_id, { report }, _signal, _onUpdate, ctx) {
      if (isStandaloneHandoff(latestAssistant(ctx)?.content) !== true) {
        return { content: [{ type: 'text', text: 'Handoff tools must be the only tool call in an assistant response.' }], details: {}, isError: true }
      }
      return {
        content: [{
          type: 'text',
          text: `[plan review]\n${report}\n\nCompare progress against the plan (and any new user input). Call exit_plan_mode with remaining or corrected steps, or answer the user directly if already complete and verified.`,
        }],
        details: {},
      }
    },
  })

  pi.on('before_agent_start', (event, ctx) => {
    const active = pi.getActiveTools()
    const sections = event.systemPromptOptions?.sections
    if (!selected(ctx)) {
      pi.setActiveTools(active.filter(name => name !== EXIT_PLAN_TOOL && name !== REVIEW_TOOL))
      if (sections) delete sections.orchestrator
      updateStatus(ctx)
      return
    }
    pi.setActiveTools([...new Set([...active, EXIT_PLAN_TOOL, REVIEW_TOOL])])
    const prompt = protocolPrompt({
      reviewDelegate,
      plannerSignoff,
      hasDelegateTool: hasTool('acp_delegate'),
      hasContextSearch: hasTool('ctx_search'),
      hasCodemode: hasTool('codemode'),
    })
    if (sections) sections.orchestrator = prompt
    updateStatus(ctx)
    const forced = event.systemPromptOptions?.forceSystemPrompt
    if (typeof forced === 'string') {
      const block = `<orchestrator>\n${prompt}\n</orchestrator>`
      if (!forced.includes(block)) {
        const trimmed = forced.trimEnd()
        return { systemPrompt: trimmed ? `${trimmed}\n\n${block}` : block }
      }
    }
  })

  pi.on('tool_call', (event, ctx) => {
    if (!selected(ctx)) return
    if (!event.parentToolCallId) stats.toolCall(event.toolName)
    const state = branchState(ctx)
    const reason = blockReason(state.phase, event.toolName, state.handoffs, maxAttempts, event.input, state.zeroProgressHandoffs ?? 0)
    if (reason) {
      policyDenials.add(event.toolCallId)
      stats.blocked()
      return { block: true, reason }
    }
    if ([EXIT_PLAN_TOOL, REVIEW_TOOL].includes(event.toolName) && isStandaloneHandoff(latestAssistant(ctx)?.content) !== true) {
      policyDenials.add(event.toolCallId)
      stats.blocked()
      return { block: true, reason: 'Handoff tools must be the only tool call in an assistant response.' }
    }
    const delegateBlock = delegates.blockReason(state.phase, event.toolName)
    if (delegateBlock) {
      policyDenials.add(event.toolCallId)
      stats.blocked()
      return { block: true, reason: delegateBlock }
    }
    // Pi bash takes seconds, even inside codemode; ctx_execute takes milliseconds. Leave delegate waits alone.
    if (event.toolName === 'bash') {
      const { timeout } = event.input
      if (Number.isSafeInteger(timeout) && timeout >= 10000 && timeout % 1000 === 0) {
        event.input.timeout = timeout / 1000
        const key = `bash:${timeout}`
        if (!correctedTimeouts.has(key)) {
          correctedTimeouts.add(key)
          ctx.ui.notify(`Orchestrator interpreted bash timeout ${timeout} as milliseconds and used ${event.input.timeout} seconds.`, 'warning')
        }
      }
    }
    if (event.toolName === 'ctx_execute') {
      const { timeoutMs } = event.input
      if (Number.isSafeInteger(timeoutMs) && timeoutMs > 0 && timeoutMs < 1000) {
        event.input.timeoutMs = timeoutMs * 1000
        const key = `ctx_execute:${timeoutMs}`
        if (!correctedTimeouts.has(key)) {
          correctedTimeouts.add(key)
          ctx.ui.notify(`Orchestrator interpreted ctx_execute timeoutMs ${timeoutMs} as seconds and used ${event.input.timeoutMs} ms.`, 'warning')
        }
      }
    }
  })

  pi.on('context', (event, ctx) => {
    if (!selected(ctx) || !Array.isArray(event.messages)) return
    let changed = false
    let messages = event.messages.map(message => {
      const expanded = expandDelegateNoticeMessage(message, { cache: noticeCache })
      if (!expanded) return message
      changed = true
      return expanded
    })
    const stripped = stripZeroProgressThinking(messages)
    if (stripped) {
      messages = stripped
      changed = true
    }
    if (changed) return { messages }
  })

  pi.on('tool_result', (event, ctx) => {
    if (!selected(ctx)) return
    if (!event.parentToolCallId) stats.result(isToolFailure(event, policyDenials))
    delegates.onToolResult(event)
    updateStatus(ctx)
    const content = expandDelegateOutput(event)
    if (content) return { content }
  })

  pi.on('turn_end', (event, ctx) => {
    if (!selected(ctx) || event.outcome !== 'completed') return
    const state = branchState(ctx)
    const content = (event.message ?? latestAssistant(ctx))?.content
    const handoff = isStandaloneHandoff(content)
    const reason = stallReason(state, event.toolResults, policyDenials, handoff, stallLimit)
    if (reason) {
      executeStartedAt = null
      stats.stall()
      delegates.reset()
      const summary = reason === 'command'
        ? (stallLimit === 1 ? '1 failing command run without a passing command.' : `${stallLimit} failing command runs without a passing command.`)
        : (stallLimit === 1 ? '1 executor tool round failed.' : `${stallLimit} consecutive executor tool rounds failed.`)
      return {
        entries: [...event.entries, {
          type: 'custom_message',
          customType: STALL_CUSTOM_TYPE,
          display: false,
          content: `[plan review]\n${summary} Review the errors above, compare against the plan, and either call exit_plan_mode with a revised plan or ask the user for a decision.`,
        }],
        continue: true,
      }
    }
    if (isUnresolvedSurrender(state, content, event.toolResults, stallLimit)) {
      executeStartedAt = null
      stats.stall()
      delegates.reset()
      const next = { phase: 'plan', failures: 0, handoffs: state.handoffs }
      pi.appendEntry('pi.virtual-model-state', {
        provider: ctx.model.provider,
        modelId: ctx.model.id,
        state: next,
      })
      updateStatus(ctx, next)
      return {
        entries: [...event.entries, {
          type: 'custom_message',
          customType: STALL_CUSTOM_TYPE,
          display: false,
          content: '[plan review]\nExecutor stopped after unresolved tool failure(s) without calling request_plan_review. Review what failed, recover or revise the plan, or answer the user directly.',
        }],
        continue: true,
      }
    }
    const progress = state.phase === 'execute' && event.toolResults.length === 0
      ? executeHandoffProgress(ctx.sessionManager.getBranch(), policyDenials)
      : undefined
    if (progress && isZeroProgressStop(state, content, event.toolResults, {
      executedTools: progress.executedTools,
      plannerSignoff,
    })) {
      executeStartedAt = null
      stats.stall()
      delegates.reset()
      const zeroProgressHandoffs = (state.zeroProgressHandoffs ?? 0) + 1
      const next = { phase: 'plan', failures: 0, handoffs: state.handoffs, zeroProgressHandoffs }
      pi.appendEntry('pi.virtual-model-state', {
        provider: ctx.model.provider,
        modelId: ctx.model.id,
        state: next,
      })
      updateStatus(ctx, next)
      const exitPlanNote = progress.deniedExitPlan
        ? ' (executor mistakenly tried to call exit_plan_mode while already in Execute mode)'
        : ''
      const detail = zeroProgressHandoffs >= DEFAULT_ZERO_PROGRESS_LIMIT
        ? `Executor stopped without running any tools ${zeroProgressHandoffs} times in a row${exitPlanNote} (circuit-breaker triggered). Further exit_plan_mode handoffs are paused for this request to prevent a zero-progress loop. Summarize the current state and blockers directly for the user instead of calling exit_plan_mode again.`
        : `Executor stopped without running any tools since exit_plan_mode${exitPlanNote} (consecutive zero-progress handoffs: ${zeroProgressHandoffs}/${DEFAULT_ZERO_PROGRESS_LIMIT}). Do NOT mechanically re-emit the same exit_plan_mode plan. If the executor stopped to ask the user a confirmation/decision question, either ask the user directly (if genuinely needed) or explicitly answer and override that question in the revised plan—do not ignore it. If only read-only checks remain, run them directly in Plan mode instead of calling exit_plan_mode; otherwise specify the concrete first tool call for Execute mode.`
      return {
        entries: [...event.entries, {
          type: 'custom_message',
          customType: STALL_CUSTOM_TYPE,
          display: false,
          content: `[plan review]\n${detail}`,
        }],
        continue: true,
      }
    }
    if (isPlannerSignoff(state, content, event.toolResults, plannerSignoff)) {
      executeStartedAt = null
      delegates.reset()
      const next = { phase: 'plan', failures: 0, handoffs: state.handoffs }
      pi.appendEntry('pi.virtual-model-state', {
        provider: ctx.model.provider,
        modelId: ctx.model.id,
        state: next,
      })
      updateStatus(ctx, next)
      return {
        entries: [...event.entries, {
          type: 'custom_message',
          customType: SIGNOFF_CUSTOM_TYPE,
          display: false,
          content: '[plan review]\nExecutor finished the planned work. Verify the results and diff against the plan, then write the final reply to the user (or call exit_plan_mode only if edits or mutating actions were missed). If only quick read-only verification checks were missed, run them directly in Plan mode instead of calling exit_plan_mode. Do not re-run verification commands whose passing output is already visible in the executor\'s tool results above unless something looks incomplete or inconsistent.',
        }],
        continue: true,
      }
    }
    const elapsedMs = executeStartedAt === null ? 0 : Date.now() - executeStartedAt
    if (isCheckinDue(state, event.toolResults, {
      elapsedMs,
      checkinMinutes,
      pendingDelegates: delegates.pendingCount(),
      maxAttempts,
      policyDenials,
      standaloneHandoff: handoff,
    })) {
      executeStartedAt = null
      delegates.reset()
      const next = { phase: 'plan', failures: 0, handoffs: state.handoffs }
      pi.appendEntry('pi.virtual-model-state', {
        provider: ctx.model.provider,
        modelId: ctx.model.id,
        state: next,
      })
      updateStatus(ctx, next)
      const label = formatCheckinMinutes(checkinMinutes)
      return {
        entries: [...event.entries, {
          type: 'custom_message',
          customType: CHECKIN_CUSTOM_TYPE,
          display: false,
          content: `[plan review]\nScheduled progress check-in (${label} elapsed in Execute mode). Briefly summarize progress so far for the user in 1-2 sentences, verify the executor is on track against the plan, and either answer directly if complete or call exit_plan_mode with a terse delta handoff (remaining steps and any course-corrections—do not restate unchanged sections already in context; keep the same or lower effort unless a concrete blocker warrants raising it).`,
        }],
        continue: true,
      }
    }
  })

  pi.on('agent_before_settle', (event, ctx) => {
    if (!selected(ctx)) return
    const state = branchState(ctx)
    const assistant = latestAssistant(ctx)
    if (!isExecutorTurnError(state, event.outcome, assistant, stallLimit)) return
    executeStartedAt = null
    stats.stall()
    delegates.reset()
    const next = { phase: 'plan', failures: 0, handoffs: state.handoffs }
    pi.appendEntry('pi.virtual-model-state', {
      provider: ctx.model.provider,
      modelId: ctx.model.id,
      state: next,
    })
    updateStatus(ctx, next)
    const rawDetail = typeof assistant?.errorMessage === 'string' ? assistant.errorMessage.trim() : ''
    const detail = rawDetail.length > 200 ? rawDetail.slice(0, 199).trimEnd() + '…' : (rawDetail || 'provider error')
    return {
      entries: [...event.entries, {
        type: 'custom_message',
        customType: STALL_CUSTOM_TYPE,
        display: false,
        content: `[plan review]\nExecutor turn failed with a provider error (${detail}). Review the error and prior progress, then call exit_plan_mode with a revised plan or answer the user directly.`,
      }],
      continue: true,
    }
  })

  const resolveModels = (registry, sourceProviders) => {
    const snapshot = new Map()
    for (const group of presetGroups) {
      if (sourceProviders && !sourceProviders.has(group.sourceProvider)) continue
      for (const family of new Set(group.pairs.flat())) {
        const key = snapshotKey(group.sourceProvider, family)
        if (snapshot.has(key)) continue
        try {
          snapshot.set(key, latestModel(registry, group.sourceProvider, family, group.pattern))
        } catch (error) {
          if (!(error instanceof MissingFamilyModelError) || error.sourceProvider !== group.sourceProvider || error.family !== family) throw error
        }
      }
    }
    return snapshot
  }

  function registerPairs(definitions, directRegistry) {
    for (const { virtualProvider = 'orchestrator', sourceProvider = 'litellm', id, planner, executor, name } of definitions) {
      pairPlanners.set(`${virtualProvider}:${id}`, { sourceProvider, planner, executor, custom: Boolean(name) })
      const plannerLabel = name ? shortModelLabel(planner) : versionedFamily(modelSnapshot, sourceProvider, planner)
      const executorLabel = name ? shortModelLabel(executor) : versionedFamily(modelSnapshot, sourceProvider, executor)
      const pairLabel = plannerLabel + ' → ' + executorLabel
      const sameModel = !name && planner === executor
      const plannerInfo = name ? directRegistry?.get(planner) : modelSnapshot.get(snapshotKey(sourceProvider, planner))?.model
      const executorInfo = name ? directRegistry?.get(executor) : modelSnapshot.get(snapshotKey(sourceProvider, executor))?.model
      const contextWindow = minPositive(plannerInfo?.contextWindow, executorInfo?.contextWindow)
      const maxTokens = minPositive(plannerInfo?.maxTokens, executorInfo?.maxTokens)
      pi.registerVirtualModel({
        provider: virtualProvider,
        id,
        name: name ? `${name} (${pairLabel})` : pairLabel,
        thinkingLevels: sameModel ? [...sameModelPresets.keys()] : ['low', 'medium', 'high', 'xhigh', 'max'],
        ...(contextWindow ? { contextWindow } : {}),
        ...(maxTokens ? { maxTokens } : {}),
        route(request, ctx) {
          const models = name ? directModels(ctx) : modelSnapshot
          const resolveModel = family => {
            if (name) {
              const model = models.get(family)
              if (!model) throw new Error('Model unavailable: ' + family + '. Update it with /orchestrator-pairs.')
              return model
            }
            const entry = models.get(snapshotKey(sourceProvider, family))
            if (!entry) throw new Error(`No stable ${sourceProvider} model found for family ${family}`)
            return entry.model
          }
          const efforts = roleEfforts(planner, executor, name, request.thinkingLevel)
          if (request.reason === 'direct') {
            return {
              model: resolveModel(planner),
              thinkingLevel: efforts ? efforts.planner : request.thinkingLevel,
            }
          }
          const base = branchState(ctx)
          const canContinueNotice = requestActive || base.phase === 'execute'
          const notice = canContinueNotice && request.reason === 'user' && noticeOnly(request.messages)
          const newRequest = request.reason === 'user' && !notice
          let state
          let handoffAccepted = false
          if (newRequest) {
            policyDenials.clear()
            delegates.reset()
            state = { ...INITIAL_STATE }
          } else {
            if (request.reason === 'continuation' || notice) {
              const last = request.messages.findLastIndex(message => message.role === 'assistant')
              const assistant = request.messages[last]
              const results = hasUnprocessedRound(ctx)
                ? request.messages.slice(last + 1).filter(message => message.role === 'toolResult')
                : []
              const handoff = isStandaloneHandoff(assistant?.content)
              state = nextState(base, results, policyDenials, handoff, {
                stallLimit,
                executorEffort: exitPlanEffort(assistant?.content),
              })
              const expectedTool = base.phase === 'plan' ? EXIT_PLAN_TOOL : REVIEW_TOOL
              handoffAccepted = Boolean(handoff && results.some(result => result.toolName === expectedTool
                && !result.isError && !policyDenials.has(result.toolCallId)))
            } else {
              state = base
            }
            if (base.phase === 'execute' && state.phase === 'plan') delegates.reset()
            if (state === base && state === request.state) state = request.state
            else if (state === base && base !== request.state) state = { ...base }
          }
          requestActive = true
          if (state.phase === 'plan') executeStartedAt = null
          else if (handoffAccepted || executeStartedAt === null) executeStartedAt = Date.now()
          const family = state.phase === 'execute' ? executor : planner
          const model = resolveModel(family)
          let plannerModel
          if (state.phase === 'plan') {
            plannerModel = model
          } else {
            try { plannerModel = resolveModel(planner) } catch {}
          }
          if (handoffAccepted) {
            if (base.phase === 'plan') stats.handoff('exit_plan', state.executorEffort)
            else stats.handoff('review')
          }
          const statsKey = (virtualProvider === 'orchestrator' ? id : `${virtualProvider}/${id}`) + '/' + request.thinkingLevel
          stats.route(statsKey, state.phase, newRequest, {
            plannerCost: plannerModel?.cost,
            modelCost: model?.cost,
          })
          updateStatus(ctx, state)
          const baseExecutorEffort = efforts ? efforts.executor : request.thinkingLevel
          const thinkingLevel = state.phase === 'execute'
            ? capThinkingLevel(state.executorEffort, baseExecutorEffort)
            : (efforts ? efforts.planner : request.thinkingLevel)
          return { model, thinkingLevel, state }
        },
      })
    }
  }

  const syncBuiltInModels = (snapshot, prune) => {
    modelSnapshot = snapshot
    for (const { virtualProvider, sourceProvider, pairs } of presetGroups) {
      for (const pair of pairs) {
        const id = pairId(pair)
        const [planner, executor] = pair
        if (!prune || (snapshot.has(snapshotKey(sourceProvider, planner)) && snapshot.has(snapshotKey(sourceProvider, executor)))) {
          registerPairs([{ virtualProvider, sourceProvider, id, planner, executor }])
        } else {
          pi.unregisterVirtualModel(virtualProvider, id)
        }
      }
    }
  }

  const reservedIds = [...new Set([...gptPairs, ...anthropicPairs].map(pairId))]
  syncBuiltInModels(modelSnapshot, false)
  const customPairs = registerCustomPairs(pi, reservedIds, (pair, ctx) => registerPairs([pair], ctx ? directModels(ctx) : undefined))
  pi.on('session_start', (_event, ctx) => {
    syncBuiltInModels(resolveModels(ctx.modelRegistry), true)
    customPairs.sync(ctx)
    updateStatus(ctx)
  })

  const resolvePlannerCostForPair = (provider, modelId, ctx) => {
    const info = pairPlanners.get(`${provider}:${modelId}`)
    if (!info) return {}
    const model = info.custom
      ? directModels(ctx).get(info.planner)
      : modelSnapshot.get(snapshotKey(info.sourceProvider, info.planner))?.model
    return model?.cost ? { plannerCost: model.cost } : {}
  }

  pi.registerCommand('orchestrator-stats', {
    description: 'Show last request and session totals by pair and preset. Optional argument: json',
    async handler(args, ctx) {
      if (!stats.hasData()) {
        stats.hydrateFromBranch(ctx.sessionManager.getBranch(), (provider, modelId) => resolvePlannerCostForPair(provider, modelId, ctx))
      }
      ctx.ui.notify(stats.report(args.trim() === 'json'), 'info')
    },
  })

  pi.registerCommand('orchestrator-replan', {
    description: 'Return from execute mode to plan mode with a [plan review] turn. Optional argument: reason',
    async handler(args, ctx) {
      if (!selected(ctx)) {
        ctx.ui.notify('Select an orchestrator model first.', 'error')
        return
      }
      const state = branchState(ctx)
      const reason = args.trim()
      if (state.phase === 'plan' && !reason) {
        ctx.ui.notify('Already in plan mode.', 'info')
        return
      }
      const next = { phase: 'plan', failures: 0, handoffs: state.handoffs }
      pi.appendEntry('pi.virtual-model-state', {
        provider: ctx.model.provider,
        modelId: ctx.model.id,
        state: next,
      })
      policyDenials.clear()
      delegates.reset()
      executeStartedAt = null
      updateStatus(ctx, next)
      const detail = reason
        ? `User requested replan: ${reason}`
        : 'User requested a return to plan mode.'
      pi.sendMessage({
        customType: STALL_CUSTOM_TYPE,
        display: false,
        content: `[plan review]\n${detail}\nCompare observed progress against the plan, then call exit_plan_mode with remaining or revised steps, or answer the user directly if complete and verified.`,
      }, { triggerTurn: true, deliverAs: 'steer' })
      ctx.ui.notify('Returning to plan mode.', 'info')
    },
  })

  function registerLimitCommand(name, description, label, get, set) {
    pi.registerCommand(name, {
      description,
      async handler(args, ctx) {
        const input = args.trim()
        if (!input) {
          ctx.ui.notify(`${label}: ${formatLimit(get())}. Use /${name} <positive integer|unlimited>.`, 'info')
          return
        }
        const limit = parsePositiveLimit(input)
        if (limit === undefined) {
          ctx.ui.notify('Choose a positive whole number or unlimited; the current limit is unchanged.', 'error')
          return
        }
        set(limit, ctx)
        ctx.ui.notify(`${label}: ${formatLimit(limit)}`, 'info')
      },
    })
  }

  registerLimitCommand(
    'orchestrator-limit',
    'Set the maximum planner-to-executor handoffs per user request',
    'Maximum planner-to-executor handoffs',
    () => maxAttempts,
    limit => {
      maxAttempts = limit
      persistSetting({ maxAttempts: limit })
    },
  )

  registerLimitCommand(
    'orchestrator-stall-limit',
    'Set consecutive executor tool failures before returning to plan mode',
    'Consecutive executor failures before plan review',
    () => stallLimit,
    (limit, ctx) => {
      stallLimit = limit
      persistSetting({ stallLimit: limit })
      updateStatus(ctx)
    },
  )

  pi.registerCommand('orchestrator-review', {
    description: 'Toggle planned read-only review delegate passes on large/multi-file changes',
    async handler(args, ctx) {
      const input = args.trim()
      const suffix = hasTool('acp_delegate') ? '' : ' (no delegate tool active in this session)'
      if (!input) {
        ctx.ui.notify(`Planned review delegate pass: ${reviewDelegate ? 'on' : 'off'}${suffix}. Use /orchestrator-review <on|off>.`, 'info')
        return
      }
      const next = parseBooleanToggle(input)
      if (next === undefined) {
        ctx.ui.notify('Choose on or off; the current setting is unchanged.', 'error')
        return
      }
      reviewDelegate = next
      persistSetting({ reviewDelegate: next })
      ctx.ui.notify(`Planned review delegate pass: ${reviewDelegate ? 'on' : 'off'}${suffix}`, 'info')
    },
  })

  pi.registerCommand('orchestrator-signoff', {
    description: 'Toggle planner final sign-off after non-off executor completions',
    async handler(args, ctx) {
      const input = args.trim()
      if (!input) {
        ctx.ui.notify(`Planner final sign-off: ${plannerSignoff ? 'on' : 'off'}. Use /orchestrator-signoff <on|off>.`, 'info')
        return
      }
      const next = parseBooleanToggle(input)
      if (next === undefined) {
        ctx.ui.notify('Choose on or off; the current setting is unchanged.', 'error')
        return
      }
      plannerSignoff = next
      persistSetting({ plannerSignoff: next })
      ctx.ui.notify(`Planner final sign-off: ${plannerSignoff ? 'on' : 'off'}`, 'info')
    },
  })

  pi.registerCommand('orchestrator-checkin', {
    description: 'Set periodic planner progress check-in interval during Execute mode (minutes or off)',
    async handler(args, ctx) {
      const input = args.trim()
      if (!input) {
        ctx.ui.notify(`Planner check-in interval: ${formatCheckinMinutes(checkinMinutes)}. Use /orchestrator-checkin <minutes|off>.`, 'info')
        return
      }
      const next = parseCheckinMinutes(input)
      if (next === undefined) {
        ctx.ui.notify('Choose a positive number of minutes or off; the current interval is unchanged.', 'error')
        return
      }
      checkinMinutes = next
      persistSetting({ checkinMinutes: next })
      ctx.ui.notify(`Planner check-in interval: ${formatCheckinMinutes(checkinMinutes)}`, 'info')
    },
  })

  function collectModelLimits(ctx) {
    const direct = directModels(ctx)
    const resolvePairModel = (info, family) => (info.custom
      ? direct.get(family)
      : modelSnapshot.get(snapshotKey(info.sourceProvider, family))?.model)
    const byModel = new Map()
    const record = (model, capWindow) => {
      if (!model?.baseUrl || !model?.id) return
      const contextWindow = minPositive(model.contextWindow, capWindow)
      if (!contextWindow) return
      const maxTokens = minPositive(model.maxTokens)
      const key = `${model.baseUrl}\0${model.id}`
      const existing = byModel.get(key)
      byModel.set(key, {
        baseUrl: model.baseUrl,
        id: model.id,
        contextWindow: minPositive(existing?.contextWindow, contextWindow),
        maxTokens: minPositive(existing?.maxTokens, maxTokens),
      })
    }

    for (const entry of modelSnapshot.values()) record(entry.model)
    for (const info of pairPlanners.values()) {
      if (!info.custom) continue
      record(resolvePairModel(info, info.planner))
      record(resolvePairModel(info, info.executor))
    }
    if (selected(ctx)) {
      const activeInfo = pairPlanners.get(`${ctx.model.provider}:${ctx.model.id}`)
      if (activeInfo) {
        const plannerModel = resolvePairModel(activeInfo, activeInfo.planner)
        const executorModel = resolvePairModel(activeInfo, activeInfo.executor)
        const pairWindow = minPositive(plannerModel?.contextWindow, executorModel?.contextWindow)
        if (pairWindow) {
          record(plannerModel, pairWindow)
          record(executorModel, pairWindow)
        }
      }
    }
    return [...byModel.values()]
  }

  pi.registerCommand('orchestrator-tune-plugins', {
    description: 'Check or apply recommended settings for compatible plugins (optional: check | apply)',
    async handler(args, ctx) {
      const mode = args.trim().toLowerCase()
      if (!['', 'check', 'dry-run', '--dry-run', 'apply', 'yes', '--yes'].includes(mode)) {
        ctx.ui.notify('Use /orchestrator-tune-plugins [check|apply].', 'error')
        return
      }
      const activeTools = [
        ...pi.getActiveTools(),
        ...pi.getAllTools().filter(tool => tool.exposure !== 'hidden').map(tool => tool.name),
      ]
      const plan = planPluginTuning({
        agentDir,
        homeDir: process.env.HOME || homedir(),
        activeTools,
        modelLimits: collectModelLimits(ctx),
      })
      const summary = formatTuningSummary(plan)
      const isCheck = ['check', 'dry-run', '--dry-run'].includes(mode)
      if (!plan.changes.length) {
        const prefix = plan.errors.length ? 'Could not inspect all plugin configs.' : 'Plugin settings already match recommendations.'
        ctx.ui.notify(summary ? `${prefix}\n${summary}` : prefix, plan.errors.length ? 'error' : 'info')
        return
      }
      if (isCheck) {
        ctx.ui.notify(`Recommended plugin settings:\n${summary}`, plan.errors.length ? 'error' : 'info')
        return
      }
      const autoApply = ['apply', 'yes', '--yes'].includes(mode)
      if (!autoApply && !await ctx.ui.confirm('Apply recommended plugin settings?', summary)) {
        ctx.ui.notify('No plugin settings were changed.', 'info')
        return
      }
      const result = applyPluginTuning(plan)
      const header = result.writtenPaths.length
        ? `Updated ${result.writtenPaths.length} file(s) (${plan.changes.length} setting(s)). Run /reload or start a new session for Pi settings to take effect.`
        : 'No plugin settings were updated.'
      const tail = [
        ...result.advisories.map(advisory => `Advisory: ${advisory}`),
        ...result.errors.map(error => `Error: ${error}`),
      ].join('\n')
      ctx.ui.notify(tail ? `${header}\n${tail}` : header, result.errors.length ? 'error' : 'info')
    },
  })

  const sourceProviders = [...new Set(presetGroups.map(group => group.sourceProvider))]
  const formatSnapshotSummary = snapshot => {
    const byProvider = new Map()
    for (const [key, entry] of snapshot) {
      const sep = key.indexOf(':')
      const provider = key.slice(0, sep)
      const family = key.slice(sep + 1)
      let items = byProvider.get(provider)
      if (!items) {
        items = []
        byProvider.set(provider, items)
      }
      items.push(`${family} ${entry.version}`)
    }
    if (byProvider.size <= 1) return [...byProvider.values()].flat().join(', ')
    return [...byProvider].map(([provider, items]) => `${provider} (${items.join(', ')})`).join('; ')
  }

  pi.registerCommand('orchestrator-refresh', {
    description: 'Refresh orchestrator model versions from configured providers',
    async handler(_args, ctx) {
      const previousSnapshot = modelSnapshot
      const result = await ctx.modelRegistry.refresh({ providers: sourceProviders, force: true })
      if (result.aborted) {
        ctx.ui.notify('Orchestrator refresh failed; keeping the current model versions.', 'error')
        return
      }
      const previousProviders = new Set([...previousSnapshot.keys()].map(key => key.split(':', 1)[0]))
      const failedProviders = new Set([...result.errors.keys()])
      const refreshedProviders = new Set(sourceProviders.filter(provider => !failedProviders.has(provider)))
      const nextSnapshot = resolveModels(ctx.modelRegistry, refreshedProviders)
      for (const [key, value] of previousSnapshot) {
        const provider = key.split(':', 1)[0]
        if (failedProviders.has(provider)) nextSnapshot.set(key, value)
      }
      if (failedProviders.size > 0 && (nextSnapshot.size === 0 || (previousProviders.size > 0 && [...previousProviders].every(provider => failedProviders.has(provider))))) {
        ctx.ui.notify('Orchestrator refresh failed; keeping the current model versions.', 'error')
        return
      }
      syncBuiltInModels(nextSnapshot, true)
      customPairs.sync(ctx)
      const versions = formatSnapshotSummary(nextSnapshot)
      ctx.ui.notify(versions ? 'Orchestrator models refreshed: ' + versions : 'Orchestrator models refreshed: none available.', 'info')
    },
  })
}
