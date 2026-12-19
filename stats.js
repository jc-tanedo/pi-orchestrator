import { EXIT_PLAN_TOOL, REVIEW_TOOL, STALL_CUSTOM_TYPE, exitPlanEffort, isDelegateNotice } from './router.js'

const ORCHESTRATOR_PROVIDERS = new Set(['orchestrator', 'orchestrator-chatgpt', 'orchestrator-anthropic'])

export function computeTokenCost(costRates, usage) {
  if (!costRates || !usage) return 0
  const input = usage.input ?? 0
  const output = usage.output ?? 0
  const cacheRead = usage.cacheRead ?? 0
  const cacheWrite = usage.cacheWrite ?? 0
  const totalInput = input + cacheRead + cacheWrite

  let rates = costRates
  if (Array.isArray(costRates.tiers) && costRates.tiers.length > 0) {
    let bestThreshold = -Infinity
    for (const tier of costRates.tiers) {
      if (typeof tier?.inputTokensAbove === 'number' && totalInput > tier.inputTokensAbove && tier.inputTokensAbove > bestThreshold) {
        bestThreshold = tier.inputTokensAbove
        rates = tier
      }
    }
  }

  const imageTokens = usage.imageOutputTokens ?? 0
  const textOutput = Math.max(0, output - imageTokens)
  const imageRate = rates.imageOutput ?? rates.output ?? 0
  const longWrite = usage.cacheWrite1h ?? 0
  const normalWrite = Math.max(0, cacheWrite - longWrite)

  const total = (
    (rates.input ?? 0) * input
    + (rates.output ?? 0) * textOutput
    + imageRate * imageTokens
    + (rates.cacheRead ?? 0) * cacheRead
    + (rates.cacheWrite ?? 0) * normalWrite
    + (rates.input ?? 0) * 2 * longWrite
  ) / 1e6

  return Number.isFinite(total) && total > 0 ? total : 0
}

const metrics = () => ({
  durationMs: 0,
  calls: 0,
  handoffs: 0,
  exitPlanHandoffs: 0,
  reviewEscalations: 0,
  stallEscalations: 0,
  failures: 0,
  blocked: 0,
  toolCounts: {},
  modelCounts: {},
  effortCounts: {},
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
  cost: 0,
  plannerEquivalentCost: 0,
  reasoning: null,
})

const row = () => ({ ...metrics(), requests: 0, phases: {} })

function summarize(value) {
  const tokens = value.input + value.cacheRead + value.cacheWrite
  const equiv = value.plannerEquivalentCost ?? 0
  const actual = value.cost ?? 0
  const estimatedSavingsUsd = equiv > 0 ? Math.max(0, equiv - actual) : null
  const estimatedSavingsPct = equiv > 0 ? (equiv - actual) / equiv : null
  return {
    ...value,
    cacheHitRate: tokens ? value.cacheRead / tokens : null,
    estimatedSavingsUsd,
    estimatedSavingsPct,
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
    } else if (key === 'toolCounts' || key === 'modelCounts' || key === 'effortCounts') {
      for (const [name, count] of Object.entries(value)) target[key][name] = (target[key][name] ?? 0) + count
    } else if (typeof value === 'number') {
      target[key] = (target[key] ?? 0) + value
    }
  }
}

function formatCost(usd) {
  if (!usd || usd <= 0) return null
  return '$' + (usd >= 1 ? usd.toFixed(2) : usd.toFixed(4))
}

function formatCountMap(map, limit = 5, shorten = name => name) {
  const entries = Object.entries(map ?? {}).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).slice(0, limit)
  if (!entries.length) return null
  return entries.map(([name, count]) => `${shorten(name)} ×${count}`).join(', ')
}

const shortModelName = model => model.split('/').filter(Boolean).at(-1) ?? model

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

  function reset() {
    totals.clear()
    active = undefined
    last = undefined
    current = undefined
    since = undefined
  }

  function route(key, role, start, options = {}) {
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
    current = {
      row: pair,
      phase,
      pairPhase,
      role,
      plannerCost: options.plannerCost,
      modelCost: options.modelCost,
    }
    since = Math.round(performance.now())
  }

  function message(msg) {
    if (!active || !current || msg.role !== 'assistant') return
    const usage = msg.usage ?? {}
    const model = typeof msg.model === 'string' ? msg.model : msg.model?.id ?? msg.modelId
    const actualCost = typeof usage.cost?.total === 'number'
      ? usage.cost.total
      : computeTokenCost(current.modelCost, usage)
    const plannerEquiv = current.role === 'plan'
      ? actualCost
      : (current.plannerCost ? computeTokenCost(current.plannerCost, usage) : actualCost)
    count(target => {
      if (model) target.modelCounts[model] = (target.modelCounts[model] ?? 0) + 1
      target.calls++
      for (const key of ['input', 'output', 'cacheRead', 'cacheWrite']) {
        if (usage[key] != null) target[key] += usage[key]
      }
      if (actualCost > 0) target.cost += actualCost
      if (plannerEquiv > 0) target.plannerEquivalentCost += plannerEquiv
      if (usage.reasoning != null) target.reasoning = (target.reasoning ?? 0) + usage.reasoning
    })
  }

  function toolCall(name) {
    count(target => { target.toolCounts[name] = (target.toolCounts[name] ?? 0) + 1 })
  }

  function result(failed) {
    if (failed) {
      count(target => { target.failures++ })
    }
  }

  function blocked() {
    count(target => { target.blocked++ })
  }

  function handoff(kind = 'exit_plan', effort) {
    count(target => {
      target.handoffs++
      if (kind === 'review') {
        target.reviewEscalations++
      } else {
        target.exitPlanHandoffs++
        const bucket = effort ?? 'default'
        target.effortCounts[bucket] = (target.effortCounts[bucket] ?? 0) + 1
      }
    })
  }

  function stall() {
    count(target => { target.stallEscalations++ })
  }

  function hydrateFromBranch(branch, resolvePairInfo) {
    if (!Array.isArray(branch) || !branch.length) return
    reset()
    let currentKey
    let currentPhase
    let currentOptions = {}
    let pendingNewRequest = true
    let lastAssistantCalls = new Map()

    for (const entry of branch) {
      if (entry.type === 'custom' && entry.customType === 'pi.virtual-model-state' && ORCHESTRATOR_PROVIDERS.has(entry.data?.provider)) {
        const provider = entry.data.provider
        const modelId = entry.data.modelId
        currentKey = provider === 'orchestrator' ? modelId : `${provider}/${modelId}`
        currentPhase = entry.data.state?.phase ?? 'plan'
        currentOptions = resolvePairInfo?.(provider, modelId) ?? {}
        route(currentKey, currentPhase, pendingNewRequest, currentOptions)
        pendingNewRequest = false
        continue
      }
      if (entry.type === 'custom_message' && entry.customType === STALL_CUSTOM_TYPE) {
        if (active) stall()
        continue
      }
      if (entry.type !== 'message' || !entry.message) continue
      const msg = entry.message
      if (msg.role === 'user' && !isDelegateNotice(msg)) {
        if (active?.calls > 0) finish()
        else { active = undefined; current = undefined }
        pendingNewRequest = true
        lastAssistantCalls = new Map()
        continue
      }
      if (msg.role === 'assistant' && currentKey && currentPhase) {
        if (!active) {
          route(currentKey, currentPhase, pendingNewRequest, currentOptions)
          pendingNewRequest = false
        }
        message(msg)
        lastAssistantCalls = new Map()
        for (const part of msg.content ?? []) {
          if (part?.type === 'toolCall') {
            toolCall(part.name)
            lastAssistantCalls.set(part.id, { name: part.name, effort: exitPlanEffort(msg.content) })
          }
        }
        continue
      }
      if (msg.role === 'toolResult' && active) {
        if (msg.isError) result(true)
        const call = lastAssistantCalls.get(msg.toolCallId)
        if (!msg.isError && call?.name === EXIT_PLAN_TOOL) handoff('exit_plan', call.effort)
        else if (!msg.isError && call?.name === REVIEW_TOOL) handoff('review')
      }
    }
    if (active?.calls > 0) finish()
    else { active = undefined; current = undefined }
  }

  return {
    route,
    message,
    toolCall,
    result,
    blocked,
    handoff,
    stall,
    finish,
    reset,
    hasData: () => Boolean(last || active || totals.size > 0),
    hydrateFromBranch,
    report(json) {
      const rows = [...totals.entries()].map(([key, value]) => [key, summarize(value)])
      if (json) return JSON.stringify({ last: last ?? null, totals: Object.fromEntries(rows) })
      if (!last) return 'No completed orchestrator requests yet.'
      const handoffText = value => {
        const base = value.handoffs + ' handoffs'
        if (!value.reviewEscalations && !value.stallEscalations) return base
        const parts = [`${value.exitPlanHandoffs} exit`]
        if (value.reviewEscalations) parts.push(`${value.reviewEscalations} review`)
        if (value.stallEscalations) parts.push(`${value.stallEscalations} stall`)
        return `${base} (${parts.join(', ')})`
      }
      const costText = value => {
        const spent = formatCost(value.cost)
        if (!spent) return null
        if (value.estimatedSavingsPct != null && value.estimatedSavingsPct > 0.005) {
          return `${spent} (saved ${Math.round(value.estimatedSavingsPct * 100)}%)`
        }
        return spent
      }
      const line = value => [
        (value.durationMs / 1000).toFixed(2) + 's',
        value.calls + ' calls',
        handoffText(value),
        value.failures + ' tool errors',
        value.blocked + ' blocked',
        'cache ' + (value.cacheHitRate == null ? 'n/a' : Math.round(value.cacheHitRate * 100) + '%'),
        costText(value),
        'reasoning tokens ' + (value.reasoning ?? 'n/a'),
      ].filter(Boolean).join(' · ')
      const detailLines = value => {
        const lines = []
        const models = formatCountMap(value.modelCounts, 5, shortModelName)
        if (models) lines.push('models: ' + models)
        const tools = formatCountMap(value.toolCounts, 6)
        if (tools) lines.push('tools: ' + tools)
        const efforts = formatCountMap(value.effortCounts, 4)
        if (efforts) lines.push('effort: ' + efforts)
        return lines
      }
      const pairLines = (pairs, requests = false) => Object.entries(pairs).flatMap(([key, value]) => [
        `${key} · ${requests ? value.requests + ' requests · ' : ''}${line(value)}`,
        ...Object.entries(value.phases).map(([name, phase]) => `  ${name} · ${line(phase)}`),
      ])
      const pairNames = Object.keys(last.pairs)
      return [
        'Last request · ' + pairNames.join(', '),
        line(last),
        ...Object.entries(last.phases).map(([name, phase]) => `${name} · ${line(phase)}`),
        ...detailLines(last),
        ...(pairNames.length > 1 ? pairLines(last.pairs) : []),
        'Session totals',
        ...pairLines(Object.fromEntries(rows), true),
      ].join('\n')
    },
  }
}
