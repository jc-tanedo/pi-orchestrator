import { resolve } from 'node:path'

// Fixtures contain only these two regular files. No user-provided shell commands.
export default function guard(pi) {
  const reliability = process.env.PI_RELIABILITY_FIXTURE === '1'
  if (reliability) {
    let seen = 0
    pi.on('agent_end', (_event, ctx) => {
      const entries = ctx.sessionManager.getEntries()
      const states = entries.slice(seen).filter(e => e.customType === 'pi.virtual-model-state')
        .map(e => e.data.state)
      seen = entries.length
      ctx.ui.notify('fixture-routes:' + JSON.stringify(states), 'info')
    })
  }
  pi.on('tool_call', ({ toolName, input, toolCallId }, ctx) => {
    const deny = reason => {
      if (reliability) {
        pi.events.emit('orchestrator:policy-denial', { toolCallId })
        ctx.ui.notify('fixture-denial:' + toolCallId, 'info')
      }
      return { block: true, reason }
    }
    if (reliability && toolName === 'orchestrator_parallel') return deny('No workers in this fixture.')
    if (reliability && toolName === 'bash' && input.command === './missing-check --version') return
    if (['orchestrator_handoff', 'orchestrator_parallel'].includes(toolName)) return
    if (toolName === 'bash' && input.command === 'git status --short') return
    if (['read', 'write', 'edit'].includes(toolName) &&
        ['routes.json', 'links.json'].some(file => resolve(ctx.cwd, file) === resolve(ctx.cwd, input.path))) return
    return deny('Only use the two fixture JSON files or git status --short.')
  })
}
