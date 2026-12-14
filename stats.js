const counters = () => ({
  requests: 0, durationMs: 0, calls: 0, workerCalls: 0, handoffs: 0, failures: 0,
  blocked: 0, batchedCommands: 0, denials: 0, executionErrors: 0, toolCounts: {}, modelCounts: {},
  fastPathCompleted: 0, fastPathRejections: {}, failureKinds: {},
  input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: null,
})

function summarize(row) {
  const tokens = row.input + row.cacheRead + row.cacheWrite
  return { ...row, cacheHitRate: tokens ? row.cacheRead / tokens : null }
}

// Keep aggregate numbers only. Worker wall time overlaps the dispatching phase.
export function createStats() {
  const totals = {}
  let active, last, phase, since
  function elapsed() {
    const now = performance.now()
    const delta = Math.round(now) - since
    phase.durationMs += delta
    active.durationMs += delta
    since = Math.round(now)
  }
  function finish() {
    if (!active) return
    elapsed()
    const total = totals[active.key] ??= counters()
    for (const key of Object.keys(total)) {
      if (active[key] != null && typeof active[key] === 'number') total[key] = (total[key] ?? 0) + active[key]
      else if (key === 'toolCounts' || key === 'modelCounts' || key === 'fastPathRejections' || key === 'failureKinds') {
        for (const [name, count] of Object.entries(active[key])) total[key][name] = (total[key][name] ?? 0) + count
      }
    }
    last = summarize(active)
    active = undefined
  }
  return {
    route(key, role, start) {
      if (start) finish()
      if (!active) {
        active = { ...counters(), requests: 1, key, phases: {} }
        since = Math.round(performance.now())
      } else elapsed()
      phase = active.phases[role] ??= { calls: 0, durationMs: 0, cacheRead: 0, inputTokens: 0 }
    },
    message(message, worker = false) {
      if (!active) return
      if (message.role !== 'assistant') return
      const usage = message.usage ?? {}
      const model = typeof message.model === 'string' ? message.model : message.model?.id ?? message.modelId
      if (model) active.modelCounts[model] = (active.modelCounts[model] ?? 0) + 1
      active.calls++
      if (worker) active.workerCalls++
      else phase.calls++
      for (const key of ['input', 'output', 'cacheRead', 'cacheWrite', 'reasoning']) {
        if (usage[key] != null) active[key] = (active[key] ?? 0) + usage[key]
      }
      phase.cacheRead += usage.cacheRead ?? 0
      phase.inputTokens += (usage.input ?? 0) + (usage.cacheRead ?? 0) + (usage.cacheWrite ?? 0)
    },
    toolCall(name) {
      if (active) active.toolCounts[name] = (active.toolCounts[name] ?? 0) + 1
    },
    result(event, failed = event.isError) {
      if (!active) return
      if (failed) {
        active.executionErrors++
        active.failures++
      } else if (event.toolName === 'ctx_batch_execute' && Array.isArray(event.input?.commands)) {
        active.batchedCommands += event.input.commands.length
      }
    },
    failure(kind) {
      if (active) active.failureKinds[kind] = (active.failureKinds[kind] ?? 0) + 1
    },
    blocked() {
      if (!active) return
      active.blocked++
      active.denials++
    },
    handoff() { if (active) active.handoffs++ },
    rejectFastPath(reason) {
      if (!active) return
      const counts = active.fastPathRejections
      counts[reason] = (counts[reason] ?? 0) + 1
    },
    completeFastPath() { if (active) active.fastPathCompleted++ },
    finish,
    report(json) {
      const rows = Object.entries(totals).map(([key, row]) => [key, summarize(row)])
      if (json) return JSON.stringify({ last: last ?? null, totals: Object.fromEntries(rows) })
      if (!last) return 'No completed orchestrator requests yet.'
      const line = row => [
        (row.durationMs / 1000).toFixed(2) + 's', row.calls + ' calls (' + row.workerCalls + ' worker)',
        row.handoffs + ' handoffs', row.failures + ' tool errors', row.blocked + ' blocked', row.batchedCommands + ' commands batched',
        row.fastPathCompleted + ' fast completions',
        ...Object.entries(row.fastPathRejections).map(([reason, count]) => `fast path rejected: ${reason} (${count})`),
        'cache ' + (row.cacheHitRate == null ? 'n/a' : Math.round(row.cacheHitRate * 100) + '%'),
        'reasoning tokens ' + (row.reasoning ?? 'n/a'),
      ].join(' · ')
      return [
        'Last request · ' + last.key, line(last),
        ...Object.entries(last.phases).map(([name, p]) => name + ' · ' + p.durationMs + ' ms · ' + p.calls + ' calls'),
        'Session totals', ...rows.map(([key, row]) => key + ' · ' + row.requests + ' requests · ' + line(row)),
      ].join('\n')
    },
  }
}
