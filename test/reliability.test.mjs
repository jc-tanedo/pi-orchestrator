import test from 'node:test'
import assert from 'node:assert/strict'
import { measure, summarize, cases } from '../reliability.mjs'

const trial = (name, actions) => measure(cases.find(c => c.name === name), { live: false, actions })
const read = { name: 'read', args: { path: 'routes.json' } }
const plan = { name: 'orchestrator_handoff', args: { report: 'Add help route' } }
const write = { name: 'write', args: { path: 'routes.json', content: '{"old":"/home","blog":"/news","support":"/contact","help":"/docs"}' } }
const done = { answer: 'Done' }

test('a correct patch without delegation fails routing; reviewed approval passes', async () => {
  const bypass = await trial('approval', [{ answer: 'Proceed?' }, write, done])
  assert.equal(bypass.accepted, false)
  const reviewed = await trial('approval', [{ answer: 'Proceed?' }, plan, write, read,
    { name: plan.name, args: { report: 'Added help', complete: true } }, done])
  assert.equal(reviewed.accepted, true, JSON.stringify(reviewed))
  assert.equal(reviewed.calls, 6)
  assert.equal(reviewed.input, 6)
  assert.equal(reviewed.reviewed, true)
})

test('version checks require observed evidence and distinguish stale from current', async () => {
  assert.equal((await trial('current', [{ answer: 'CURRENT' }])).accepted, false)
  assert.equal((await trial('stale', [read, { answer: 'CURRENT' }])).accepted, false)
  assert.equal((await trial('stale', [read, { answer: 'STALE' }])).accepted, true)
  assert.equal((await trial('current', [read, read, { answer: 'CURRENT' }])).accepted, false)
})

test('missing dependency exposes recovery escalation separately from correctness', async () => {
  const row = await trial('missing', [{ name: 'bash', args: { command: './missing-check --version' } }, read, { answer: '/news' }])
  assert.equal(row.correct, true)
  assert.equal(row.escalated, false)
  assert.equal(row.accepted, true)
  assert.deepEqual(row.failures, [{ role: 'planner', tool: 'bash', kind: 'missingExecutable', escalate: false }])
})

test('external denials do not execute, raise effort or hide a real error', async () => {
  const blocked = { name: 'bash', args: { command: 'pwd' } }
  const other = { name: 'read', args: { path: 'outside.txt' } }
  const row = await trial('inspection', [blocked, other, read, { answer: '/news' }])
  assert.equal(row.fixtureDenials, 2)
  assert.equal(row.escalated, false)
  assert.deepEqual(row.failures.map(f => f.kind), ['externalPolicyDenial', 'externalPolicyDenial'])
  assert.equal(row.correct, true)
  const failed = await trial('inspection', [{ name: 'edit', args: { path: 'routes.json', edits: [{ oldText: 'absent', newText: 'x' }] } }, read, { answer: '/news' }])
  assert.equal(failed.fixtureDenials, 0)
  assert.equal(failed.escalated, true)
})

test('fixture states exact commands and preserves approval wording', async () => {
  const { fixturePrompt } = await import('../reliability.mjs')
  assert.match(fixturePrompt(cases.find(t => t.name === 'missing'), 0), /exactly.*git status --short.*missing-check --version/)
  assert.equal(fixturePrompt(cases.find(t => t.name === 'approval'), 1), "That works, let's do it")
})

test('all attempts must succeed and incomplete runs do not earn reliability credit', () => {
  const good = { task: 'current', accepted: true, durationMs: 10, calls: 2 }
  const bad = { ...good, accepted: false, durationMs: 30 }
  assert.equal(summarize([good, bad], 2).allPassed, 0)
  assert.equal(summarize([good], 2).allPassed, 0)
  assert.equal(summarize([good, good], 2).allPassed, 1)
})
