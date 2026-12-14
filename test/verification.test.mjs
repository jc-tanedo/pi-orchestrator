import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createVerification } from '../verification.js'

const git = (cwd, ...args) => execFileSync('git', args, { cwd, stdio: 'ignore' })

test('an unsuccessful or incomplete rerun supersedes prior passing evidence', async () => {
  const cwd = mkdtempSync(join(tmpdir(), 'verification-rerun-'))
  git(cwd, 'init', '-q')
  const verification = createVerification()
  const check = { toolName: 'bash', input: { command: 'npm test' }, isError: false }
  for (const result of [{ isError: true }, { details: { exitCode: 1 } }, { details: { incompleteExecution: true } },
    { details: { staleChecks: true } }, { details: { isError: true } }]) {
    await verification.record(check, cwd)
    assert.equal((await verification.review(cwd)).stale, false)
    await verification.record({ ...check, ...result }, cwd)
    const review = await verification.review(cwd)
    assert.equal(review.stale, true)
    assert.doesNotMatch(review.text, /reuse|previously passed/)
  }
})

test('an ignored npm install invalidates an otherwise unchanged check', async () => {
  const cwd = mkdtempSync(join(tmpdir(), 'verification-install-'))
  git(cwd, 'init', '-q')
  writeFileSync(join(cwd, '.gitignore'), 'node_modules/\n')
  mkdirSync(join(cwd, 'node_modules'))
  const lock = join(cwd, 'node_modules/.package-lock.json')
  writeFileSync(lock, '{}')
  const verification = createVerification()
  await verification.record({ toolName: 'bash', input: { command: 'npm test' }, isError: false }, cwd)
  assert.equal((await verification.review(cwd)).stale, false)
  writeFileSync(lock, '{"packages":{}}')
  assert.equal((await verification.review(cwd)).stale, true)
})

test('verification evidence goes stale when package dependencies change', async t => {
  const cwd = mkdtempSync(join(tmpdir(), 'verification-deps-'))
  git(cwd, 'init', '-q')
  writeFileSync(join(cwd, 'sample.js'), 'export const value = 1\n')
  git(cwd, 'add', 'sample.js')
  const verification = createVerification()
  await verification.record({ toolName: 'bash', input: { command: 'npm test' }, isError: false,
    details: { exitCode: 0 } }, cwd)
  writeFileSync(join(cwd, 'package-lock.json'), '{"lockfileVersion":3}\n')
  const review = await verification.review(cwd)
  assert.equal(review.stale, true)
  assert.match(review.text, /package-lock.json/)
})

test('verification evidence goes stale when its safe runtime environment changes', async t => {
  const cwd = mkdtempSync(join(tmpdir(), 'verification-env-'))
  git(cwd, 'init', '-q')
  writeFileSync(join(cwd, 'sample.js'), 'export const value = 1\n')
  git(cwd, 'add', 'sample.js')
  const before = { nodeEnv: process.env.NODE_ENV, nodeOptions: process.env.NODE_OPTIONS }
  t.after(() => {
    if (before.nodeEnv === undefined) delete process.env.NODE_ENV; else process.env.NODE_ENV = before.nodeEnv
    if (before.nodeOptions === undefined) delete process.env.NODE_OPTIONS; else process.env.NODE_OPTIONS = before.nodeOptions
  })
  process.env.NODE_ENV = 'test-a'
  process.env.NODE_OPTIONS = '--no-warnings'
  const verification = createVerification()
  await verification.record({ toolName: 'bash', input: { command: 'node --test' }, isError: false,
    details: { exitCode: 0 } }, cwd)
  process.env.NODE_OPTIONS = '--no-deprecation'
  assert.equal((await verification.review(cwd)).stale, true)
})
