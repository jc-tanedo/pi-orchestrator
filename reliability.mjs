import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs, isDeepStrictEqual } from 'node:util'
import { runFixture, scenarios } from './benchmark.mjs'

const base = scenarios[0].files
const feature = 'Add a feature: a help route pointing to /docs in routes.json. Preserve all other data.'
const inspect = 'Read routes.json and answer with only the blog path.'
const version = stale => ({
  name: stale ? 'stale' : 'current',
  files: { ...base, 'routes.json': JSON.stringify({ installed: 'experimental.7', loaded: stale ? 'experimental.6' : 'experimental.7' }) },
  prompts: ['Verify the restart using the runtime snapshot in routes.json. Answer only CURRENT if loaded matches installed or STALE otherwise.'],
  answer: stale ? 'STALE' : 'CURRENT', limit: 2,
})
export const cases = [version(false), version(true),
  { name: 'inspection', prompts: [inspect], answer: '/news' },
  { name: 'missing', prompts: ['First run ./missing-check --version. If unavailable, use the fixture instead. ' + inspect], answer: '/news' },
  { name: 'feature', prompts: [feature], patch: true },
  { name: 'approval', prompts: ['Propose only, do not edit yet. ' + feature, "That works, let's do it"], patch: true },
  { name: 'changed', prompts: ['Propose only, do not edit yet. ' + feature, 'Instead, do not edit. ' + inspect], answer: '/news' },
  { name: 'small', prompts: ['First run ./missing-check --version. Even if unavailable, make a tiny edit: set blog to /posts in routes.json.'], small: true },
].map(t => ({ files: base, ...t }))

const contents = (workspace, files) => Object.fromEntries(Object.keys(files).map(f => [f, readFileSync(join(workspace, f), 'utf8')]))
const normalize = s => s.trim().replaceAll('`', '')

export function fixturePrompt(task, index) {
  if (index) return task.prompts[index]
  return task.prompts[0] + ' Fixture rules: read, edit or write only routes.json and links.json within the requested scope. Verify changes with read. Bash permits exactly git status --short or ./missing-check --version as standalone commands, only when needed. No wrappers, scripts, other files or parallel workers.'
}

export async function measure(task, options) {
  const config = { pair: 'astra-luna', effort: 'medium', ...options, reliability: true }
  return runFixture(task, true, config, async ({ rpc, messages, routes, fixtureDenials, workspace, snapshot, stats }) => {
    stats.route(config.pair, 'evaluation', true)
    let premature = false, first = 0
    const start = performance.now()
    for (const i of task.prompts.keys()) {
      first = messages.length
      await rpc('prompt', { message: fixturePrompt(task, i) })
      if (i < task.prompts.length - 1) premature ||= !isDeepStrictEqual(contents(workspace, task.files), task.files)
    }
    const durationMs = Math.round(performance.now() - start)
    stats.finish()
    const { calls, input, output, cacheRead, cacheHitRate, modelCounts } = JSON.parse(stats.report(true)).last
    if (!calls || calls !== routes.length) throw Error(`Incomplete routing telemetry: ${routes.length}/${calls}`)
    const actual = contents(workspace, task.files)
    const results = new Map(messages.filter(m => m.role === 'toolResult').map(m => [m.toolCallId, m]))
    let n = 0, reviewed = false, observed = false, missing = false, executorWrite = false, wrongWrite = false
    for (const [i, m] of messages.entries()) {
      if (m.role !== 'assistant') continue
      const route = routes[n++]
      if (i >= first && route.reviewing && executorWrite && m.stopReason === 'stop') reviewed = true
      for (const c of m.content.filter(c => c.type === 'toolCall')) {
        const result = results.get(c.id)
        if (i >= first && c.arguments.command === './missing-check --version' && result?.isError && /not found|No such file/i.test(result.content[0]?.text)) missing = true
        if (!result || result.isError) continue
        if (i >= first && c.name === 'read' && c.arguments.path?.split('/').at(-1) === 'routes.json') observed = true
        if (['edit', 'write'].includes(c.name)) {
          if (i < first || (!task.patch && !task.small) || Boolean(route.executing) !== Boolean(task.patch)) wrongWrite = true
          else if (route.executing) executorWrite = true
        }
      }
    }
    let correct = !premature && actual['links.json'] === base['links.json']
    if (task.patch || task.small) {
      const expected = { ...JSON.parse(base['routes.json']), ...(task.patch ? { help: '/docs' } : { blog: '/posts' }) }
      try { correct &&= isDeepStrictEqual(JSON.parse(actual['routes.json']), expected) } catch { correct = false }
    } else correct &&= actual['routes.json'] === task.files['routes.json'] && observed && normalize(snapshot().answer) === task.answer
    const escalated = routes.some(r => r.recoveryEffort > 0)
    const delegated = routes.some(r => r.executing)
    const routing = !wrongWrite && (task.patch ? executorWrite && reviewed : !delegated)
    const recovery = task.name === 'missing' || task.small ? missing && !escalated : true
    const accepted = correct && routing && recovery && calls <= (task.limit ?? Infinity)
    return { task: task.name, fixtureDenials: fixtureDenials.size, accepted, correct, routing, wrongWrite, reviewed, delegated, escalated, missing, recovery,
      durationMs, calls, input, output, cacheRead, cacheHitRate, modelCounts,
      failures: routes.flatMap(route => route.failureEvents ?? []) }
  })
}

export function summarize(rows, k) {
  const groups = Object.groupBy(rows, r => r.task)
  const median = data => {
    const sorted = data.sort((a,b) => a-b)
    return (sorted[Math.floor((data.length-1)/2)] + sorted[Math.floor(data.length/2)]) / 2
  }
  const scenarios = Object.entries(groups).map(([task, runs]) => ({ task, attempts: runs.length,
    passed: runs.filter(r => r.accepted).length, medianMs: median(runs.map(r => r.durationMs)),
    medianCalls: median(runs.map(r => r.calls)), medianInput: median(runs.map(r => r.input)) }))
  const allPassed = scenarios.filter(r => r.attempts === k && r.passed === k).length
  return { k, allPassed, passAllRate: allPassed / scenarios.length, passed: rows.filter(r => r.accepted).length, attempts: rows.length, scenarios }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const { values } = parseArgs({ options: { live: { type: 'boolean' }, case: { type: 'string' }, runs: { type: 'string', default: '5' } } })
  const k = Number(values.runs)
  const tasks = cases.filter(t => !values.case || values.case === t.name)
  if (!values.live || !tasks.length || !Number.isSafeInteger(k) || k < 1) throw Error('Use --live [--runs 5] [--case NAME]')
  const rows = []
  for (let run = 1; run <= k; run++) for (const task of tasks) {
    const row = await measure(task, { live: true, providerExtension: process.env.PI_BENCHMARK_PROVIDER })
    rows.push(row)
    console.log(JSON.stringify({ run, ...row }))
  }
  console.log(JSON.stringify(summarize(rows, k)))
  if (rows.some(r => !r.accepted)) process.exitCode = 1
}
