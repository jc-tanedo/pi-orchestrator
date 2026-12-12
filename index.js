import { Agent } from '@earendil-works/pi-agent-core'
import { readFile, writeFile } from 'node:fs/promises'
import { Type } from 'typebox'
import { runParallelTasks, maxWorkers } from './parallel.js'

const maxAttempts = 3
const initial = { executing: false, attempts: 0, failures: 0, mode: 'auto' }
const modes = ['auto', 'sequential', 'parallel']
const handoff = 'orchestrator_handoff'
const parallelTool = 'orchestrator_parallel'
const selected = ctx => ctx.model?.provider === 'orchestrator'

const pairs = [['Astra', 'Luna'], ['Sol', 'Luna'], ['Astra', 'Sol']]

const modelPattern = family => new RegExp('^chatgpt/gpt-(\\d+(?:\\.\\d+)*)-' + family.toLowerCase() + '$')
const repeatedCallResult = result => result.isError && result.content?.some(item => item.type === 'text' && item.text.includes('Repeated failed tool call'))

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
      const difference = (a.version[index] ?? 0) - (b.version[index] ?? 0)
      if (difference !== 0) return difference
    }
    return 0
  })
  const latest = candidates.at(-1)?.model
  if (!latest) throw new Error('No stable LiteLLM model found for family ' + family)
  return latest
}

function versionedFamily(snapshot, family) {
  const model = snapshot.get(family)
  if (!model) return family
  return family + ' ' + model.id.match(modelPattern(family))[1]
}

export default function orchestrator(pi) {
  // Pi persists the routing state on each branch. Hooks use the current dispatch.
  let current = initial
  let modelSnapshot = new Map()
  let selectedPair = pairs[0]
  const failedCalls = new Set()
  const callFingerprints = new Map()

  pi.registerTool({
    name: parallelTool,
    label: 'Parallel workers',
    defaultActive: false,
    description: 'Run up to 5 independent tasks in fresh worker contexts. For edits, assign disjoint files. Use readOnly for independent reviews or investigations.',
    parameters: Type.Object({
      tasks: Type.Array(Type.Object({
        name: Type.String({ minLength: 1 }),
        task: Type.String({ minLength: 1 }),
        readOnly: Type.Optional(Type.Boolean()),
      }), { minItems: 1, maxItems: maxWorkers }),
    }),
    async execute(_id, { tasks }, signal, _onUpdate, ctx) {
      if (tasks.length > maxWorkers) return { content: [{ type: 'text', text: 'Parallel task limit is a maximum of ' + maxWorkers }], details: { isError: true } }
      if (current.mode === 'sequential') return { content: [{ type: 'text', text: 'Parallel workers are disabled in Sequential mode.' }], details: { isError: true } }
      if (!current.executing && tasks.some(task => !task.readOnly)) return { content: [{ type: 'text', text: 'The planner may dispatch read-only parallel tasks only.' }], details: { isError: true } }
      const executor = modelSnapshot.get(selectedPair[1])
      if (!executor) return { content: [{ type: 'text', text: 'No pinned executor model is available.' }], details: { isError: true } }
      try {
        const results = await runParallelTasks(tasks, async (task, abortSignal) => {
          const allowedNames = task.readOnly ? ['read', 'grep', 'find', 'ls'] : ['read', 'grep', 'find', 'ls', 'bash', 'edit', 'write']
          const activeNames = new Set(pi.getActiveTools())
          const tools = pi.getAllTools().filter(tool => allowedNames.includes(tool.name) && activeNames.has(tool.name)).map(tool => ({
            name: tool.name,
            label: tool.name,
            description: tool.description,
            parameters: tool.parameters,
            execute: async (_toolCallId, params, workerSignal) => {
              const outcome = await ctx.executeTool(tool.name, params, { signal: workerSignal })
              return outcome.result
            },
          }))
          const agent = new Agent({
            initialState: {
              model: executor,
              thinkingLevel: ctx.thinkingLevel,
              systemPrompt: 'You are an independent worker in a fresh context. Complete only the assigned task. Do not delegate, orchestrate, or refer to internal roles. Use only the provided tools and respect the assigned scope.',
              tools,
              messages: [],
            },
            streamFn: (model, context, options) => ctx.modelRegistry.streamSimple(model, context, options),
          })
          let failedRounds = 0
          const unsubscribe = agent.subscribe(event => {
            if (event.type !== 'turn_end') return
            failedRounds = event.toolResults.some(result => result.isError) ? failedRounds + 1 : 0
            if (failedRounds >= 2) agent.abort()
          })
          const abort = () => agent.abort()
          abortSignal?.addEventListener('abort', abort, { once: true })
          if (abortSignal?.aborted) abort()
          try {
            await agent.prompt(task.task)
            const last = agent.state.messages.findLast(message => message.role === 'assistant')
            const text = Array.isArray(last?.content) ? last.content.filter(item => item.type === 'text').map(item => item.text).join('\n') : ''
            return task.name + ':\n' + (text || '(no final text)')
          } finally {
            abortSignal?.removeEventListener('abort', abort)
            unsubscribe()
            agent.abort()
          }
        }, signal)
        return { content: [{ type: 'text', text: results.join('\n\n') }], details: { count: results.length, maxWorkers } }
      } catch (error) {
        return { content: [{ type: 'text', text: error instanceof Error ? error.message : String(error) }], details: { isError: true } }
      }
    },
  })

  pi.registerTool({
    name: handoff,
    label: 'Orchestrator handoff',
    defaultActive: false,
    description: 'Pass a concrete plan to the executor or report a blocker to the planner. Call alone.',
    parameters: Type.Object({ report: Type.String({ minLength: 1 }) }),
    async execute(_id, { report }) {
      const role = current.executing ? 'Planner: reassess the blocker.' : 'Executor: implement and verify this plan.'
      return { content: [{ type: 'text', text: role + '\n' + report }], details: {} }
    },
  })

  pi.on('before_agent_start', async (event, ctx) => {
    const active = pi.getActiveTools()
    if (!selected(ctx)) {
      pi.setActiveTools(active.filter(name => name !== handoff && name !== parallelTool))
      return
    }
    const modeFile = process.env.PI_ORCHESTRATOR_MODE_FILE
    if (modeFile) {
      await new Promise(resolve => setTimeout(resolve, 25))
      try {
        const stored = JSON.parse(await readFile(modeFile, 'utf8')).mode
        if (modes.includes(stored)) current = { ...current, mode: stored }
      } catch {}
    }
    const mode = current.mode
    const allowed = mode === 'sequential' ? [handoff] : [handoff, parallelTool]
    pi.setActiveTools([...new Set([...active.filter(name => name !== handoff && name !== parallelTool), ...allowed])])
    return { systemPrompt: event.systemPrompt + `
Start each user request as the read-only planner. Answer questions directly.
Execution mode is ${mode}. Auto may use parallel workers for independent tasks;
Sequential must not use them; Parallel should use them when tasks are independent. The planner
may dispatch read-only reviews in parallel. A maximum of ${maxWorkers} fresh workers is enforced.
For changes, inspect with read, grep, find or ls. Call orchestrator_handoff alone
with the plan, verification steps and conditions for returning to the planner.
As executor, carry out the plan using permitted tools. Report unexpected decisions
or blockers via orchestrator_handoff. When done, summarize results for review.
As reviewing planner, check the evidence, delegate corrections if necessary,
or give the user a final answer with results and outstanding limitations.
Speak as one assistant. Describe progress, results, and blockers directly. Do not
announce handoffs, internal roles, or receiving reports unless the user asks about
orchestration.` }
  })

  pi.on('tool_call', (event, ctx) => {
    if (!selected(ctx)) return
    const fingerprint = JSON.stringify([event.toolName, event.input])
    const block = reason => {
      failedCalls.add(fingerprint)
      callFingerprints.delete(event.toolCallId)
      return { block: true, reason }
    }
    callFingerprints.set(event.toolCallId, fingerprint)
    if (failedCalls.has(fingerprint)) {
      return block('Repeated failed tool call. Stop retrying it and replan with a different approach.')
    }
    if (current.executing) return
    if (event.toolName === handoff && current.attempts >= maxAttempts) {
      return block('Execution limit reached. Summarize progress and remaining blockers.')
    }
    if (!['read', 'grep', 'find', 'ls', handoff, parallelTool].includes(event.toolName)) {
      return block('Planner is read-only. Delegate execution via ' + handoff)
    }
  })

  pi.on('tool_result', event => {
    const fingerprint = callFingerprints.get(event.toolCallId) || JSON.stringify([event.toolName, event.input])
    callFingerprints.delete(event.toolCallId)
    if (event.isError) failedCalls.add(fingerprint)
    else failedCalls.clear()
    if (event.toolName === parallelTool && event.details?.isError) return { isError: true }
  })

  pi.on('turn_end', (event, ctx) => {
    if (!selected(ctx) || event.outcome !== 'completed') return
    if (!current.executing && event.toolResults.some(repeatedCallResult)) {
      ctx.abort()
      return {
        entries: [...event.entries, {
          type: 'custom_message', customType: 'orchestrator-loop-guard', display: true,
          content: 'Stopped after the same failed tool call was repeated. Change the request or report the blocker.',
        }],
        continue: false,
      }
    }
    if (!current.executing) return
    const stalled = current.failures === 1 && event.toolResults.some(m => m.isError)
    if (!stalled && (event.message.stopReason !== 'stop' || event.toolResults.length)) return
    return {
      entries: [...event.entries, {
        type: 'custom_message', customType: 'orchestrator-review', display: false,
        content: stalled
          ? 'Planner: two consecutive tool rounds failed. Reassess and revise the plan.'
          : 'Planner: review the executor report and verify the result against the plan.',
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
        if (!(error instanceof Error) || error.message !== 'No stable LiteLLM model found for family ' + family) throw error
      }
    }
    return snapshot
  }

  const registerModels = snapshot => {
    modelSnapshot = snapshot
    for (const [planner, executor] of pairs) {
      const plannerLabel = versionedFamily(snapshot, planner)
      const executorLabel = versionedFamily(snapshot, executor)
      pi.registerVirtualModel({
        provider: 'orchestrator',
        id: (planner + '-' + executor).toLowerCase(),
        name: 'Orchestrator (' + plannerLabel + ' → ' + executorLabel + ')',
        thinkingLevels: ['low', 'medium', 'high', 'xhigh', 'max'],
        route(request, ctx) {
          let state = request.reason === 'user' ? { ...initial, mode: current.mode } : request.state ?? initial
          selectedPair = [planner, executor]
          if (request.reason === 'continuation') {
            const last = request.messages.findLastIndex(m => m.role === 'assistant')
            const results = request.messages.slice(last + 1).filter(m => m.role === 'toolResult')
            if (results.some(repeatedCallResult)) {
              state = { ...state, executing: false, failures: 0 }
            } else if (results.some(m => m.toolName === handoff && !m.isError)) {
              state = {
                ...state,
                executing: !state.executing,
                attempts: state.attempts + (state.executing ? 0 : 1),
                failures: 0,
              }
            } else if (state.executing) {
              const failures = results.some(m => m.isError) ? state.failures + 1 : 0
              if (failures >= 2 || request.messages[last]?.stopReason === 'stop') {
                state = { ...state, executing: false, failures: 0 }
              } else if (failures !== state.failures) {
                state = { ...state, failures }
              }
            }
          }
          if (request.reason !== 'direct') current = state
          if (request.reason === 'user') {
            failedCalls.clear()
            callFingerprints.clear()
          }
          const family = state.executing ? executor : planner
          const model = modelSnapshot.get(family)
          if (!model) throw new Error('No stable LiteLLM model found for family ' + family)
          return { model, thinkingLevel: request.thinkingLevel, state }
        },
      })
    }
  }

  registerModels(modelSnapshot)
  pi.on('session_start', (_event, ctx) => registerModels(resolveModels(ctx.modelRegistry)))
  pi.registerCommand('orchestrator-mode', {
    description: 'Set orchestrator execution mode: auto, sequential, or parallel',
    async handler(args, ctx) {
      const mode = args.trim().toLowerCase()
      if (!modes.includes(mode)) {
        ctx.ui.notify('Choose auto, sequential, or parallel.', 'error')
        return
      }
      current = { ...current, mode }
      const path = process.env.PI_ORCHESTRATOR_MODE_FILE
      if (path) await writeFile(path, JSON.stringify({ mode }), { encoding: 'utf8', mode: 0o600 })
      ctx.ui.notify('Orchestrator execution mode: ' + mode, 'info')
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
