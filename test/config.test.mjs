import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  CONFIG_SCHEMA_VERSION,
  configPath,
  formatCheckinMinutes,
  loadConfig,
  parseBooleanToggle,
  parseCheckinMinutes,
  parsePositiveLimit,
  resolveSettings,
  saveConfig,
} from '../config.js'

function makeTempDir(t) {
  const dir = mkdtempSync(join(tmpdir(), 'pi-orchestrator-config-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

test('loadConfig returns empty object when missing and warns without mutating malformed JSON', t => {
  const dir = makeTempDir(t)
  assert.equal(configPath(dir), join(dir, 'orchestrator.json'))
  assert.deepEqual(loadConfig(dir), {})

  writeFileSync(configPath(dir), '{ bad json')
  assert.deepEqual(loadConfig(dir), {})
  assert.equal(readFileSync(configPath(dir), 'utf8'), '{ bad json')
})

test('saveConfig writes schemaVersion 1 atomically and round-trips limits and booleans', t => {
  const dir = makeTempDir(t)
  saveConfig(dir, { maxAttempts: 4, stallLimit: Infinity, reviewDelegate: false, plannerSignoff: false, checkinMinutes: 0 })

  const raw = JSON.parse(readFileSync(configPath(dir), 'utf8'))
  assert.deepEqual(raw, {
    schemaVersion: CONFIG_SCHEMA_VERSION,
    maxAttempts: 4,
    stallLimit: 'unlimited',
    reviewDelegate: false,
    plannerSignoff: false,
    checkinMinutes: 'off',
  })

  assert.deepEqual(loadConfig(dir), {
    maxAttempts: 4,
    stallLimit: Infinity,
    reviewDelegate: false,
    plannerSignoff: false,
    checkinMinutes: 0,
  })

  // Partial update preserves existing keys and unknown future keys
  writeFileSync(configPath(dir), JSON.stringify({ ...raw, customFutureField: { keep: true } }))
  saveConfig(dir, { reviewDelegate: true })
  const merged = JSON.parse(readFileSync(configPath(dir), 'utf8'))
  assert.equal(merged.schemaVersion, 1)
  assert.equal(merged.maxAttempts, 4)
  assert.equal(merged.stallLimit, 'unlimited')
  assert.equal(merged.reviewDelegate, true)
  assert.deepEqual(merged.customFutureField, { keep: true })
})

test('resolveSettings prioritizes valid env vars over persisted config over defaults', () => {
  const defaults = { maxAttempts: Infinity, stallLimit: 5, reviewDelegate: true, plannerSignoff: true, checkinMinutes: 4 }
  const persisted = { maxAttempts: 3, stallLimit: 2, reviewDelegate: false, plannerSignoff: false, checkinMinutes: 5 }

  assert.deepEqual(resolveSettings({ persisted, env: {}, defaults }), {
    maxAttempts: 3,
    stallLimit: 2,
    reviewDelegate: false,
    plannerSignoff: false,
    checkinMinutes: 5,
  })

  assert.deepEqual(resolveSettings({
    persisted,
    env: {
      PI_ORCHESTRATOR_MAX_ATTEMPTS: 'unlimited',
      PI_ORCHESTRATOR_STALL_LIMIT: '7',
      PI_ORCHESTRATOR_REVIEW_DELEGATE: 'on',
      PI_ORCHESTRATOR_PLANNER_SIGNOFF: 'on',
      PI_ORCHESTRATOR_CHECKIN_MINUTES: 'off',
    },
    defaults,
  }), {
    maxAttempts: Infinity,
    stallLimit: 7,
    reviewDelegate: true,
    plannerSignoff: true,
    checkinMinutes: 0,
  })

  // Invalid env vars fall back to persisted config, then defaults
  assert.deepEqual(resolveSettings({
    persisted,
    env: {
      PI_ORCHESTRATOR_MAX_ATTEMPTS: 'zero',
      PI_ORCHESTRATOR_STALL_LIMIT: '-1',
      PI_ORCHESTRATOR_REVIEW_DELEGATE: 'maybe',
      PI_ORCHESTRATOR_PLANNER_SIGNOFF: 'sometimes',
      PI_ORCHESTRATOR_CHECKIN_MINUTES: '-2',
    },
    defaults,
  }), {
    maxAttempts: 3,
    stallLimit: 2,
    reviewDelegate: false,
    plannerSignoff: false,
    checkinMinutes: 5,
  })

  assert.equal(parseCheckinMinutes('4'), 4)
  assert.equal(parseCheckinMinutes('4m'), 4)
  assert.equal(parseCheckinMinutes('off'), 0)
  assert.equal(parseCheckinMinutes('0'), 0)
  assert.equal(parseCheckinMinutes('-1'), undefined)
  assert.equal(parseCheckinMinutes('nope'), undefined)
  assert.equal(formatCheckinMinutes(4), '4m')
  assert.equal(formatCheckinMinutes(0), 'off')

  assert.equal(parsePositiveLimit('unlimited'), Infinity)
  assert.equal(parsePositiveLimit('5'), 5)
  assert.equal(parsePositiveLimit('0'), undefined)
  assert.equal(parseBooleanToggle('on'), true)
  assert.equal(parseBooleanToggle('off'), false)
  assert.equal(parseBooleanToggle('maybe'), undefined)
})
