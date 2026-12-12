import { Type } from 'typebox'

const maxAttempts = 3
const initial = { executing: false, attempts: 0, failures: 0 }
const handoff = 'orchestrator_handoff'
const selected = ctx => ctx.model?.provider === 'orchestrator'

const models = {
  Astra: 'chatgpt/gpt-6.3-astra',
  Sol: 'chatgpt/gpt-6.2-sol',
  Luna: 'chatgpt/gpt-6-luna',
}

const pairs = [['Astra', 'Luna'], ['Sol', 'Luna'], ['Astra', 'Sol']]

export default function orchestrator(pi) {
  // Pi persists the routing state on each branch. Hooks use the current dispatch.
  let current = initial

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

  pi.on('before_agent_start', (event, ctx) => {
    const active = pi.getActiveTools()
    if (!selected(ctx)) {
      if (active.includes(handoff)) pi.setActiveTools(active.filter(name => name !== handoff))
      return
    }
    if (!active.includes(handoff)) pi.setActiveTools([...active, handoff])
    event.systemPromptOptions.appendSystemPrompt += `
Start each user request as the read-only planner. Answer questions directly.
For changes, inspect with read, grep, find or ls. Call orchestrator_handoff alone
with the plan, verification steps and conditions for returning to the planner.
As executor, carry out the plan using permitted tools. Report unexpected decisions
or blockers via orchestrator_handoff. When done, summarize results for review.
As reviewing planner, check the evidence, delegate corrections if necessary,
or give the user a final answer with results and outstanding limitations.`
  })

  pi.on('tool_call', (event, ctx) => {
    if (!selected(ctx) || current.executing) return
    if (event.toolName === handoff && current.attempts >= maxAttempts) {
      return { block: true, reason: 'Execution limit reached. Summarize progress and remaining blockers.' }
    }
    if (!['read', 'grep', 'find', 'ls', handoff].includes(event.toolName)) {
      return { block: true, reason: 'Planner is read-only. Delegate execution via ' + handoff }
    }
  })

  pi.on('turn_end', (event, ctx) => {
    if (!selected(ctx) || !current.executing || event.outcome !== 'completed') return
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

  for (const [planner, executor] of pairs) {
    pi.registerVirtualModel({
      provider: 'orchestrator',
      id: (planner + '-' + executor).toLowerCase(),
      name: 'Orchestrator (' + planner + ' → ' + executor + ')',
      thinkingLevels: ['high'],
      route(request, ctx) {
        let state = request.reason === 'user' ? initial : request.state ?? initial
        if (request.reason === 'continuation') {
          const last = request.messages.findLastIndex(m => m.role === 'assistant')
          const results = request.messages.slice(last + 1).filter(m => m.role === 'toolResult')
          if (results.some(m => m.toolName === handoff && !m.isError)) {
            state = {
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
        const id = models[state.executing ? executor : planner]
        const model = ctx.modelRegistry.find('litellm', id)
        if (!model) throw new Error('Missing Pi model litellm/' + id)
        return { model, thinkingLevel: 'high', state }
      },
    })
  }
}
