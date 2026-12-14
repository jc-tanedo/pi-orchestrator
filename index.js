import { Type } from 'typebox'
import { directModels, registerCustomPairs } from './custom-pairs.js'
import {
  EXIT_PLAN_TOOL,
  INITIAL_STATE,
  PROTOCOL_PROMPT,
  REVIEW_TOOL,
  STALL_CUSTOM_TYPE,
  blockReason,
  isStallRound,
  isStandaloneHandoff,
  isToolFailure,
  nextState,
  noticeOnly,
} from './router.js'
import { createStats } from './stats.js'

const selected = ctx => ctx.model?.provider === 'orchestrator'
const pairs = [['Astra', 'Luna'], ['Sol', 'Luna'], ['Astra', 'Sol'], ['Astra', 'Astra']]
const astraPresets = new Map([
  ['low', { planner: 'high', executor: 'low' }],
  ['medium', { planner: 'xhigh', executor: 'medium' }],
  ['high', { planner: 'max', executor: 'high' }],
])
const roleEfforts = (id, level) => id === 'astra-astra' ? astraPresets.get(level) ?? astraPresets.get('medium') : undefined
const pairId = ([planner, executor]) => (planner + '-' + executor).toLowerCase()
const modelPattern = family => new RegExp('^chatgpt/gpt-(\\d+(?:\\.\\d+)*)-' + family.toLowerCase() + '$')

class MissingFamilyModelError extends Error {
  constructor(family) {
    super('No stable LiteLLM model found for family ' + family)
    this.family = family
  }
}

function latestModel(registry, family) {
  const pattern = modelPattern(family)
  const candidates = registry.getAvailable()
    .filter(model => model.provider === 'litellm' && model.api !== 'pi-virtual')
    .flatMap(model => {
      const match = model.id.match(pattern)
      return match ? [{ model, version: match[1].split('.').map(Number) }] : []
    })
  candidates.sort((a, b) => {
    const length = Math.max(a.version.length, b.version.length)
    for (let index = 0; index < length; index++) {
      const diff = (a.version[index] ?? 0) - (b.version[index] ?? 0)
      if (diff !== 0) return diff
    }
    return 0
  })
  const latest = candidates.at(-1)?.model
  if (!latest) throw new MissingFamilyModelError(family)
  return latest
}

function versionedFamily(snapshot, family) {
  const model = snapshot.get(family)
  return model ? family + ' ' + model.id.match(modelPattern(family))[1] : family
}

function parseAttemptLimit(value) {
  const normalized = value.trim().toLowerCase()
  if (normalized === 'unlimited') return Infinity
  if (!/^[1-9]\d*$/.test(normalized)) return undefined
  const limit = Number(normalized)
  return Number.isSafeInteger(limit) ? limit : undefined
}

function latestBranchState(ctx) {
  return ctx.sessionManager.getBranch().findLast(
    item => item.type === 'custom' && item.customType === 'pi.virtual-model-state' && item.data?.provider === 'orchestrator',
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
    item => item.type === 'custom' && item.customType === 'pi.virtual-model-state' && item.data?.provider === 'orchestrator',
  )
  const assistantIndex = branch.findLastIndex(item => item.type === 'message' && item.message?.role === 'assistant')
  return assistantIndex > stateIndex
}

export default function orchestrator(pi) {
  let maxAttempts = Infinity
  const configuredAttemptLimit = process.env.PI_ORCHESTRATOR_MAX_ATTEMPTS?.trim()
  if (configuredAttemptLimit) {
    const configuredLimit = parseAttemptLimit(configuredAttemptLimit)
    if (configuredLimit === undefined) {
      console.warn('Ignoring invalid PI_ORCHESTRATOR_MAX_ATTEMPTS; expected a positive integer or "unlimited".')
    } else {
      maxAttempts = configuredLimit
    }
  }

  const stats = createStats()
  const policyDenials = new Set()
  let requestActive = false
  let modelSnapshot = new Map()

  const resetRunState = () => { requestActive = false }

  pi.on('message_end', event => stats.message(event.message))
  pi.on('session_tree', () => {
    resetRunState()
    policyDenials.clear()
  })
  pi.on('agent_settled', () => {
    resetRunState()
    stats.finish()
  })

  pi.registerTool({
    name: EXIT_PLAN_TOOL,
    label: 'Exit plan mode',
    defaultActive: false,
    exposure: 'model-only',
    executionMode: 'sequential',
    description: 'Planner only: call alone with a self-contained plan to hand execution to the executor.',
    parameters: Type.Object({ plan: Type.String({ minLength: 1 }) }),
    async execute(_id, _params, _signal, _onUpdate, ctx) {
      if (isStandaloneHandoff(latestAssistant(ctx)?.content) !== true) {
        return { content: [{ type: 'text', text: 'Handoff tools must be the only tool call in an assistant response.' }], details: {}, isError: true }
      }
      return {
        content: [{
          type: 'text',
          text: 'Plan mode is now off. Carry out the plan above, verify the result, and reply directly to the user when complete. Call request_plan_review if you hit a blocker, need a decision, or trigger a "Re-plan if" condition.',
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
    description: 'Executor only: call alone to return control to plan mode on a blocker, missing decision, or Re-plan trigger.',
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
      return
    }
    pi.setActiveTools([...new Set([...active, EXIT_PLAN_TOOL, REVIEW_TOOL])])
    if (sections) sections.orchestrator = PROTOCOL_PROMPT
    const forced = event.systemPromptOptions?.forceSystemPrompt
    if (typeof forced === 'string') {
      const block = `<orchestrator>\n${PROTOCOL_PROMPT}\n</orchestrator>`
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
    const reason = blockReason(state.phase, event.toolName, state.handoffs, maxAttempts)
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
  })

  pi.on('tool_result', (event, ctx) => {
    if (!selected(ctx) || event.parentToolCallId) return
    stats.result(isToolFailure(event, policyDenials))
  })

  pi.on('turn_end', (event, ctx) => {
    if (!selected(ctx) || event.outcome !== 'completed') return
    const handoff = isStandaloneHandoff(latestAssistant(ctx)?.content)
    if (!isStallRound(branchState(ctx), event.toolResults, policyDenials, handoff)) return
    return {
      entries: [...event.entries, {
        type: 'custom_message',
        customType: STALL_CUSTOM_TYPE,
        display: false,
        content: '[plan review]\nTwo consecutive executor tool rounds failed. Review the errors above, compare against the plan, and either call exit_plan_mode with a revised plan or ask the user for a decision.',
      }],
      continue: true,
    }
  })

  const resolveModels = registry => {
    const snapshot = new Map()
    for (const family of new Set(pairs.flat())) {
      try {
        snapshot.set(family, latestModel(registry, family))
      } catch (error) {
        if (!(error instanceof MissingFamilyModelError) || error.family !== family) throw error
      }
    }
    return snapshot
  }

  function registerPairs(definitions) {
    for (const { id, planner, executor, name } of definitions) {
      const plannerLabel = name ? planner : versionedFamily(modelSnapshot, planner)
      const executorLabel = name ? executor : versionedFamily(modelSnapshot, executor)
      pi.registerVirtualModel({
        provider: 'orchestrator',
        id,
        name: (name ?? 'Orchestrator') + ' (' + plannerLabel + ' → ' + executorLabel + ')',
        thinkingLevels: id === 'astra-astra' ? [...astraPresets.keys()] : ['low', 'medium', 'high', 'xhigh', 'max'],
        route(request, ctx) {
          const models = name ? directModels(ctx) : modelSnapshot
          const resolveModel = family => {
            const model = models.get(family)
            if (!model && name) throw new Error('Model unavailable: ' + family + '. Update it with /orchestrator-pairs.')
            if (!model) throw new Error('No stable LiteLLM model found for family ' + family)
            return model
          }
          const efforts = roleEfforts(id, request.thinkingLevel)
          if (request.reason === 'direct') {
            return {
              model: resolveModel(planner),
              thinkingLevel: efforts ? efforts.planner : request.thinkingLevel,
            }
          }
          const notice = requestActive && request.reason === 'user' && noticeOnly(request.messages)
          const newRequest = request.reason === 'user' && !notice
          let state
          let handoffAccepted = false
          if (newRequest) {
            policyDenials.clear()
            state = { ...INITIAL_STATE }
          } else {
            const base = branchState(ctx)
            if (request.reason === 'continuation' || notice) {
              const last = request.messages.findLastIndex(message => message.role === 'assistant')
              const assistant = request.messages[last]
              const results = hasUnprocessedRound(ctx)
                ? request.messages.slice(last + 1).filter(message => message.role === 'toolResult')
                : []
              const handoff = isStandaloneHandoff(assistant?.content)
              state = nextState(base, results, policyDenials, handoff)
              const expectedTool = base.phase === 'plan' ? EXIT_PLAN_TOOL : REVIEW_TOOL
              handoffAccepted = Boolean(handoff && results.some(result => result.toolName === expectedTool
                && !result.isError && !policyDenials.has(result.toolCallId)))
            } else {
              state = base
            }
            if (state === base && state === request.state) state = request.state
            else if (state === base && base !== request.state) state = { ...base }
          }
          requestActive = true
          const family = state.phase === 'execute' ? executor : planner
          const model = resolveModel(family)
          if (handoffAccepted) stats.handoff()
          stats.route(id + '/' + request.thinkingLevel, state.phase, newRequest)
          const thinkingLevel = efforts ? (state.phase === 'execute' ? efforts.executor : efforts.planner) : request.thinkingLevel
          return { model, thinkingLevel, state }
        },
      })
    }
  }

  const registerModels = snapshot => {
    modelSnapshot = snapshot
    registerPairs(pairs.map(pair => ({ id: pairId(pair), planner: pair[0], executor: pair[1] })))
  }

  registerModels(modelSnapshot)
  registerCustomPairs(pi, pairs.map(pairId), pair => registerPairs([pair]))
  pi.on('session_start', (_event, ctx) => registerModels(resolveModels(ctx.modelRegistry)))

  pi.registerCommand('orchestrator-stats', {
    description: 'Show last request and session totals by pair and preset. Optional argument: json',
    async handler(args, ctx) {
      ctx.ui.notify(stats.report(args.trim() === 'json'), 'info')
    },
  })

  pi.registerCommand('orchestrator-limit', {
    description: 'Set the maximum planner-to-executor handoffs per user request',
    async handler(args, ctx) {
      const input = args.trim()
      if (!input) {
        ctx.ui.notify('Maximum planner-to-executor handoffs: ' + (maxAttempts === Infinity ? 'unlimited' : maxAttempts) + '. Use /orchestrator-limit <positive integer|unlimited>.', 'info')
        return
      }
      const limit = parseAttemptLimit(input)
      if (limit === undefined) {
        ctx.ui.notify('Choose a positive whole number or unlimited; the current limit is unchanged.', 'error')
        return
      }
      maxAttempts = limit
      ctx.ui.notify('Maximum planner-to-executor handoffs: ' + (maxAttempts === Infinity ? 'unlimited' : maxAttempts), 'info')
    },
  })

  pi.registerCommand('orchestrator-refresh', {
    description: 'Refresh orchestrator model versions from LiteLLM',
    async handler(_args, ctx) {
      const result = await ctx.modelRegistry.refresh({ providers: ['litellm'], force: true })
      const error = result.errors.get('litellm')
      if (result.aborted || error) {
        ctx.ui.notify('Orchestrator refresh failed; keeping the current model versions.', 'error')
        return
      }
      registerModels(resolveModels(ctx.modelRegistry))
      const versions = [...modelSnapshot].map(([family, model]) => family + ' ' + model.id.match(modelPattern(family))[1]).join(', ')
      ctx.ui.notify('Orchestrator models refreshed: ' + versions, 'info')
    },
  })
}
