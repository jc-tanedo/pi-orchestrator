import test from 'node:test'
import assert from 'node:assert/strict'
import { computeTokenCost, createStats } from '../stats.js'
import { EXIT_PLAN_TOOL, REVIEW_TOOL, STALL_CUSTOM_TYPE } from '../router.js'

const astraCost = { input: 10, output: 30, cacheRead: 1, cacheWrite: 12.5 }
const lunaCost = { input: 0.5, output: 1.5, cacheRead: 0.05, cacheWrite: 0.625 }

test('computeTokenCost calculates token cost with tier support without mutating usage', () => {
  const usage = { input: 100_000, output: 10_000, cacheRead: 500_000, cacheWrite: 0 }
  const snapshot = structuredClone(usage)
  // input: 1.0, output: 0.3, cacheRead: 0.5 => 1.8
  assert.ok(Math.abs(computeTokenCost(astraCost, usage) - 1.8) < 1e-9)
  assert.deepEqual(usage, snapshot)

  const tiered = {
    input: 2,
    output: 10,
    cacheRead: 0.2,
    cacheWrite: 2.5,
    tiers: [{ inputTokensAbove: 200_000, input: 4, output: 20, cacheRead: 0.4, cacheWrite: 5 }],
  }
  // total input tokens = 250_000 > 200_000 => uses high tier: 0.4 + 0.2 + 0.06 = 0.66
  assert.ok(Math.abs(computeTokenCost(tiered, { input: 100_000, output: 10_000, cacheRead: 150_000, cacheWrite: 0 }) - 0.66) < 1e-9)
  assert.equal(computeTokenCost(null, usage), 0)
})

test('createStats tracks cost, estimated savings, split handoff/review/stall counts, effort counts, and human report details', () => {
  const stats = createStats()
  stats.route('astra-luna/high', 'plan', true, { plannerCost: astraCost, modelCost: astraCost })
  stats.message({
    role: 'assistant',
    model: 'chatgpt/gpt-6.3-astra',
    usage: { input: 10_000, output: 1_000, cacheRead: 0, cacheWrite: 0, cost: { total: 0.13 } },
  })
  stats.handoff('exit_plan', 'medium')
  stats.route('astra-luna/high', 'execute', false, { plannerCost: astraCost, modelCost: lunaCost })
  stats.toolCall('edit')
  stats.toolCall('bash')
  stats.message({
    role: 'assistant',
    model: 'chatgpt/gpt-6-luna',
    usage: { input: 20_000, output: 5_000, cacheRead: 100_000, cacheWrite: 0, cost: { total: 0.0225 } },
  })
  stats.handoff('review')
  stats.stall()
  stats.finish()

  const parsed = JSON.parse(stats.report(true))
  assert.equal(parsed.last.handoffs, 2)
  assert.equal(parsed.last.exitPlanHandoffs, 1)
  assert.equal(parsed.last.reviewEscalations, 1)
  assert.equal(parsed.last.stallEscalations, 1)
  assert.deepEqual(parsed.last.effortCounts, { medium: 1 })
  // Actual cost: 0.13 + 0.0225 = 0.1525
  assert.ok(Math.abs(parsed.last.cost - 0.1525) < 1e-9)
  // Planner-equivalent cost: 0.13 (plan) + (20k*10 + 5k*30 + 100k*1)/1e6 = 0.13 + 0.45 = 0.58
  assert.ok(Math.abs(parsed.last.plannerEquivalentCost - 0.58) < 1e-9)
  assert.ok(Math.abs(parsed.last.estimatedSavingsUsd - 0.4275) < 1e-9)
  assert.ok(parsed.last.estimatedSavingsPct > 0.73 && parsed.last.estimatedSavingsPct < 0.74)

  const text = stats.report(false)
  assert.match(text, /\$0\.1525/)
  assert.match(text, /saved 74%/)
  assert.match(text, /1 exit, 1 review, 1 stall/)
  assert.match(text, /models:.*gpt-6-luna ×1.*gpt-6\.3-astra ×1/i)
  assert.match(text, /tools:.*bash ×1.*edit ×1/i)
  assert.match(text, /effort:.*medium ×1/i)

  stats.reset()
  assert.equal(stats.hasData(), false)
  assert.equal(stats.report(false), 'No completed orchestrator requests yet.')
})

test('hydrateFromBranch reconstructs session stats from persisted branch entries after reload', () => {
  const stats = createStats()
  const branch = [
    { type: 'message', message: { role: 'user', content: 'Build feature' } },
    { type: 'custom', customType: 'pi.virtual-model-state', data: { provider: 'orchestrator', modelId: 'astra-luna', state: { phase: 'plan', failures: 0, handoffs: 0 } } },
    {
      type: 'message',
      message: {
        role: 'assistant',
        provider: 'litellm',
        model: 'chatgpt/gpt-6.3-astra',
        content: [{ type: 'toolCall', id: 'tc1', name: EXIT_PLAN_TOOL, arguments: { plan: 'Step 1', effort: 'low' } }],
        usage: { input: 1_000, output: 500, cacheRead: 0, cacheWrite: 0, cost: { total: 0.025 } },
      },
    },
    { type: 'message', message: { role: 'toolResult', toolCallId: 'tc1', toolName: EXIT_PLAN_TOOL, isError: false } },
    { type: 'custom', customType: 'pi.virtual-model-state', data: { provider: 'orchestrator', modelId: 'astra-luna', state: { phase: 'execute', failures: 0, handoffs: 1, executorEffort: 'low' } } },
    {
      type: 'message',
      message: {
        role: 'assistant',
        provider: 'litellm',
        model: 'chatgpt/gpt-6-luna',
        content: [{ type: 'toolCall', id: 'tc2', name: 'edit', arguments: {} }],
        usage: { input: 1_000, output: 500, cacheRead: 9_000, cacheWrite: 0, cost: { total: 0.0017 } },
      },
    },
    { type: 'message', message: { role: 'toolResult', toolCallId: 'tc2', toolName: 'edit', isError: false } },
    { type: 'custom_message', customType: STALL_CUSTOM_TYPE, content: '[plan review]\nstall' },
    { type: 'custom', customType: 'pi.virtual-model-state', data: { provider: 'orchestrator', modelId: 'astra-luna', state: { phase: 'plan', failures: 0, handoffs: 1 } } },
    {
      type: 'message',
      message: {
        role: 'assistant',
        provider: 'litellm',
        model: 'chatgpt/gpt-6.3-astra',
        content: [{ type: 'toolCall', id: 'tc3', name: REVIEW_TOOL, arguments: { report: 'r' } }],
        usage: { input: 500, output: 100, cacheRead: 1_500, cacheWrite: 0, cost: { total: 0.0095 } },
      },
    },
  ]

  stats.hydrateFromBranch(branch, () => ({ plannerCost: astraCost }))
  assert.equal(stats.hasData(), true)
  const parsed = JSON.parse(stats.report(true))
  assert.equal(parsed.last.calls, 3)
  assert.equal(parsed.last.phases.plan.calls, 2)
  assert.equal(parsed.last.phases.execute.calls, 1)
  assert.equal(parsed.last.exitPlanHandoffs, 1)
  assert.equal(parsed.last.stallEscalations, 1)
  assert.deepEqual(parsed.last.effortCounts, { low: 1 })
  assert.equal(parsed.last.toolCounts.edit, 1)
  assert.ok(parsed.last.cost > 0)
  assert.equal(parsed.totals['astra-luna'].requests, 1)
})
