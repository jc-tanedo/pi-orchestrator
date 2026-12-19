import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'

export const CONFIG_SCHEMA_VERSION = 1

export const configPath = agentDir => join(agentDir, 'orchestrator.json')

export function parsePositiveLimit(value) {
  if (typeof value === 'number') {
    if (value === Infinity) return Infinity
    return Number.isSafeInteger(value) && value >= 1 ? value : undefined
  }
  if (typeof value !== 'string') return undefined
  const normalized = value.trim().toLowerCase()
  if (normalized === 'unlimited') return Infinity
  if (!/^[1-9]\d*$/.test(normalized)) return undefined
  const limit = Number(normalized)
  return Number.isSafeInteger(limit) ? limit : undefined
}

export const formatLimit = limit => (limit === Infinity ? 'unlimited' : String(limit))

export function parseBooleanToggle(value) {
  if (typeof value === 'boolean') return value
  if (typeof value !== 'string') return undefined
  const normalized = value.trim().toLowerCase()
  if (['on', 'true', '1', 'yes'].includes(normalized)) return true
  if (['off', 'false', '0', 'no'].includes(normalized)) return false
  return undefined
}

function serializeLimit(value) {
  return value === Infinity ? 'unlimited' : value
}

function readRawConfig(agentDir) {
  const path = configPath(agentDir)
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8'))
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('Expected a JSON object')
    }
    return parsed
  } catch (error) {
    if (error.code !== 'ENOENT') {
      console.warn(`Cannot load orchestrator config ${path}: ${error.message}`)
    }
    return undefined
  }
}

export function loadConfig(agentDir) {
  const raw = readRawConfig(agentDir)
  if (!raw) return {}
  const result = {}
  if ('maxAttempts' in raw) {
    const parsed = parsePositiveLimit(raw.maxAttempts)
    if (parsed !== undefined) result.maxAttempts = parsed
  }
  if ('stallLimit' in raw) {
    const parsed = parsePositiveLimit(raw.stallLimit)
    if (parsed !== undefined) result.stallLimit = parsed
  }
  if ('reviewDelegate' in raw) {
    const parsed = parseBooleanToggle(raw.reviewDelegate)
    if (parsed !== undefined) result.reviewDelegate = parsed
  }
  return result
}

export function saveConfig(agentDir, patch) {
  const path = configPath(agentDir)
  const existing = readRawConfig(agentDir) ?? {}
  const next = { ...existing, schemaVersion: CONFIG_SCHEMA_VERSION }
  if ('maxAttempts' in patch) next.maxAttempts = serializeLimit(patch.maxAttempts)
  if ('stallLimit' in patch) next.stallLimit = serializeLimit(patch.stallLimit)
  if ('reviewDelegate' in patch) next.reviewDelegate = Boolean(patch.reviewDelegate)

  mkdirSync(agentDir, { recursive: true, mode: 0o700 })
  const temporary = path + '.' + randomUUID() + '.tmp'
  try {
    writeFileSync(temporary, JSON.stringify(next, null, 2) + '\n', { flag: 'wx', mode: 0o600 })
    renameSync(temporary, path)
  } finally {
    try {
      unlinkSync(temporary)
    } catch (error) {
      if (error.code !== 'ENOENT') throw error
    }
  }
}

function readEnvSetting(env, name, parse, expected, fallback) {
  const raw = env?.[name]?.trim()
  if (!raw) return fallback
  const parsed = parse(raw)
  if (parsed !== undefined) return parsed
  console.warn(`Ignoring invalid ${name}; expected ${expected}.`)
  return fallback
}

export function resolveSettings({ persisted = {}, env = process.env, defaults }) {
  return {
    maxAttempts: readEnvSetting(
      env,
      'PI_ORCHESTRATOR_MAX_ATTEMPTS',
      parsePositiveLimit,
      'a positive integer or "unlimited"',
      persisted.maxAttempts ?? defaults.maxAttempts,
    ),
    stallLimit: readEnvSetting(
      env,
      'PI_ORCHESTRATOR_STALL_LIMIT',
      parsePositiveLimit,
      'a positive integer or "unlimited"',
      persisted.stallLimit ?? defaults.stallLimit,
    ),
    reviewDelegate: readEnvSetting(
      env,
      'PI_ORCHESTRATOR_REVIEW_DELEGATE',
      parseBooleanToggle,
      '"on" or "off"',
      persisted.reviewDelegate ?? defaults.reviewDelegate,
    ),
  }
}
