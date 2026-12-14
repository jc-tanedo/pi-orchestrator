const metrics = () => ({
  durationMs: 0,
  calls: 0,
  handoffs: 0,
  failures: 0,
  blocked: 0,
  toolCounts: {},
  modelCounts: {},
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
  reasoning: null,
})

const row = () => ({ ...metrics(), requests: 0, phases: {} })

function summarize(value) {
  const tokens = value.input + value.cacheRead + value.cacheWrite
  return {
    ...value,
    cacheHitRate: tokens ? value.cacheRead / tokens : null,
    phases: Object.fromEntries(Object.entries(value.phases ?? {}).map(([name, phase]) => [name, summarize(phase)])),
  }
}

function add(target, source) {
  for (const [key, value] of Object.entries(source)) {
    if (key === 'phases') {
      for (const [name, phase] of Object.entries(value)) {
        target.phases[name] ??= metrics()
        add(target.phases[name], phase)
      }
    } else if (key === 'toolCounts' || key === 'modelCounts') {
      for (const [name, count] of Object.entries(value)) target[key][name] = (target[key][name] ?? 0) + count
    } else if (typeof value === 'number') {
      target[key] = (target[key] ?? 0) + value
    }
  }
}

export function createStats() {
  const totals = new Map()
  let active, last, current, since

  function elapsed() {
    if (!active || !current) return
    const now = Math.round(performance.now())
    const delta = now - since
    active.durationMs += delta
    current.row.durationMs += delta
    current.phase.durationMs += delta
    current.pairPhase.durationMs += delta
    since = now
  }

  function finish() {
    if (!active) return
    elapsed()
    for (const [key, stats] of active.byKey) {
      const total = totals.get(key) ?? row()
      add(total, stats)
      totals.set(key, total)
    }
    const { byKey, ...completed } = active
    last = {
      ...summarize(completed),
      pairs: Object.fromEntries([...byKey].map(([key, value]) => [key, summarize(value)])),
    }
    active = undefined
    current = undefined
  }

  function count(action) {
    if (!active || !current) return
    action(active)
    action(current.row)
    action(current.phase)
    action(current.pairPhase)
  }

  return {
    route(key, role, start) {
      if (start) finish()
      else elapsed()
      if (!active) {
        active = { ...row(), requests: 1, phases: {}, byKey: new Map(), key }
        since = Math.round(performance.now())
      }
      let pair = active.byKey.get(key)
      if (!pair) {
        pair = row()
        pair.requests = 1
        active.byKey.set(key, pair)
      }
      const phase = active.phases[role] ??= metrics()
      const pairPhase = pair.phases[role] ??= metrics()
      current = { row: pair, phase }
      // Keep the phase-level session totals under the same pair/preset key.
      current.pairPhase = pairPhase
      since = Math.round(performance.now())
    },
    message(message) {
      if (!active || message.role !== 'assistant') return
      const usage = message.usage ?? {}
      const model = typeof message.model === 'string' ? message.model : message.model?.id ?? message.modelId
      count(target => {
        if (model) target.modelCounts[model] = (target.modelCounts[model] ?? 0) + 1
        target.calls++
        for (const key of ['input', 'output', 'cacheRead', 'cacheWrite']) {
          if (usage[key] != null) target[key] += usage[key]
        }
        if (usage.reasoning != null) target.reasoning = (target.reasoning ?? 0) + usage.reasoning
      })
    },
    toolCall(name) {
      count(target => { target.toolCounts[name] = (target.toolCounts[name] ?? 0) + 1 })
    },
    result(failed) {
      if (failed) {
        count(target => { target.failures++ })
      }
    },
    blocked() {
      count(target => { target.blocked++ })
    },
    handoff() {
      count(target => { target.handoffs++ })
    },
    finish,
    report(json) {
      const rows = [...totals.entries()].map(([key, value]) => [key, summarize(value)])
      if (json) return JSON.stringify({ last: last ?? null, totals: Object.fromEntries(rows) })
      if (!last) return 'No completed orchestrator requests yet.'
      const line = value => [
        (value.durationMs / 1000).toFixed(2) + 's',
        value.calls + ' calls',
        value.handoffs + ' handoffs',
        value.failures + ' tool errors',
        value.blocked + ' blocked',
        'cache ' + (value.cacheHitRate == null ? 'n/a' : Math.round(value.cacheHitRate * 100) + '%'),
        'reasoning tokens ' + (value.reasoning ?? 'n/a'),
      ].join(' · ')
      const pairLines = (pairs, requests = false) => Object.entries(pairs).flatMap(([key, value]) => [
        `${key} · ${requests ? value.requests + ' requests · ' : ''}${line(value)}`,
        ...Object.entries(value.phases).map(([name, phase]) => `  ${name} · ${line(phase)}`),
      ])
      const pairNames = Object.keys(last.pairs)
      return [
        'Last request · ' + pairNames.join(', '),
        line(last),
        ...Object.entries(last.phases).map(([name, phase]) => `${name} · ${line(phase)}`),
        ...(pairNames.length > 1 ? pairLines(last.pairs) : []),
        'Session totals',
        ...pairLines(Object.fromEntries(rows), true),
      ].join('\n')
    },
  }
}
