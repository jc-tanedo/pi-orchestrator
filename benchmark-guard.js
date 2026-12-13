import { resolve } from 'node:path'

// Fixtures contain only these two regular files. No user-provided shell commands.
export default function guard(pi) {
  pi.on('tool_call', ({ toolName, input }, ctx) => {
    if (['orchestrator_handoff', 'orchestrator_parallel'].includes(toolName)) return
    if (toolName === 'bash' && input.command === 'git status --short') return
    if (['read', 'write', 'edit'].includes(toolName) &&
        ['routes.json', 'links.json'].some(file => resolve(ctx.cwd, file) === resolve(ctx.cwd, input.path))) return
    return { block: true, reason: 'Only use the two fixture JSON files or git status --short.' }
  })
}
