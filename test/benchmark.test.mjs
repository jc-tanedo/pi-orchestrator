import test from 'node:test'
import assert from 'node:assert/strict'
import { readdirSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { scenarios, grade } from '../benchmark.mjs'

test('benchmark covers eight task categories and rejects a plausible regression', () => {
  assert.deepEqual(scenarios.map(s => s.name), ['question', 'git', 'bug', 'feature', 'refactor', 'multi', 'ambiguity', 'recovery'])
  const task = scenarios.find(s => s.name === 'feature')
  const result = grade(task, { 'routes.json': '{"old":"/home","help":"/docs"}' }, 'Done')
  assert.equal(result.accepted, false)
  assert(result.regressions > 0)
  assert.equal(grade(task, task.files, 'Done').accepted, false)
})

test('offline comparison runs Pi twice in separate fixtures with measured usage', () => {
  const report = JSON.parse(execFileSync(process.execPath, ['benchmark.mjs', '--case=bug'], { encoding: 'utf8' }))
  assert.equal(report.mode, 'scripted')
  assert.deepEqual(report.rows.map(r => r.variant), ['direct', 'orchestrated'])
  assert.notEqual(report.rows[0].workspace, report.rows[1].workspace)
  for (const row of report.rows) {
    assert.deepEqual(readdirSync(row.workspace).sort(), ['.git', 'links.json', 'routes.json'])
    assert.equal(row.accepted, true)
    assert.equal(row.regressions, 0)
    assert(row.durationMs > 0 && row.calls > 0 && row.reasoning > 0)
    assert.equal(row.cacheHitRate, 0.75)
  }
})
