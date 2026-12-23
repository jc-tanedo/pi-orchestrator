import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { dirname, join } from 'node:path'

export const RECOMMENDED_NUDGE_GROWTH_TOKENS = 130000
const MIN_TUNED_NUDGE_TOKENS = 100000
const MAX_TUNED_NUDGE_TOKENS = 150000

function readJsonObject(path) {
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8'))
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { ok: false, error: `Cannot parse ${path}: expected a JSON object` }
    }
    return { ok: true, exists: true, data: parsed }
  } catch (error) {
    if (error.code === 'ENOENT') return { ok: true, exists: false, data: {} }
    return { ok: false, error: `Cannot parse ${path}: ${error.message}` }
  }
}

function atomicWriteJson(path, data) {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
  const temporary = path + '.' + randomUUID() + '.tmp'
  try {
    writeFileSync(temporary, JSON.stringify(data, null, 2) + '\n', { flag: 'wx', mode: 0o600 })
    renameSync(temporary, path)
  } finally {
    try {
      unlinkSync(temporary)
    } catch (error) {
      if (error.code !== 'ENOENT') throw error
    }
  }
}

const isPlainObject = value => Boolean(value) && typeof value === 'object' && !Array.isArray(value)

function providerOrigin(baseUrl) {
  if (typeof baseUrl !== 'string' || !baseUrl.trim()) return undefined
  try {
    const parsed = new URL(baseUrl)
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return undefined
    const host = parsed.hostname.toLowerCase()
    if (host === 'localhost' || host === '127.0.0.1' || host === '::1' || host === '[::1]' || host === '0.0.0.0') {
      return undefined
    }
    return parsed.origin
  } catch {
    return undefined
  }
}

export function planPluginTuning({ agentDir, homeDir, activeTools = [], modelLimits = [] }) {
  const settingsPath = join(agentDir, 'settings.json')
  const biliConfigPath = join(homeDir, '.config', 'billion-context', 'billion-context.json')
  const tools = new Set(activeTools)
  const changes = []
  const advisories = []
  const errors = []
  const writes = new Map()

  const settingsRes = readJsonObject(settingsPath)
  if (!settingsRes.ok) errors.push(settingsRes.error)

  const settings = settingsRes.ok ? structuredClone(settingsRes.data) : {}
  const packages = Array.isArray(settings.packages)
    ? settings.packages.filter(entry => typeof entry === 'string')
    : []
  const hasPackage = regex => packages.some(entry => regex.test(entry))

  const hasLitellm = hasPackage(/pi-provider-litellm/i)
  const hasBillionContext = hasPackage(/billion-context/i) || tools.has('acp_delegate') || tools.has('compress')
  const hasContextMode = hasPackage(/(?:^|[/:])context-mode(?:@|$)/i) || hasPackage(/pi-context-mode/i) || tools.has('ctx_execute') || tools.has('ctx_search')
  const hasCustomCompaction = existsSync(join(agentDir, 'extensions', 'custom-compaction.ts'))
    || existsSync(join(agentDir, 'extensions', 'custom-compaction.js'))

  if (hasPackage(/pi-cache-optimizer/i)) {
    advisories.push('pi-cache-optimizer is mostly bypassed on virtual models and can usually be removed from settings.json.')
  }
  if (hasPackage(/pi-context-mode/i)) {
    advisories.push('pi-context-mode is an unmaintained fork; prefer upstream context-mode (requires Node >=24.15.0).')
  }

  let settingsDirty = false
  if (settingsRes.ok) {
    if (hasLitellm) {
      const litellm = isPlainObject(settings.litellm) ? settings.litellm : {}
      const skills = isPlainObject(litellm.skills) ? litellm.skills : {}
      if (skills.enabled !== false) {
        settings.litellm = { ...litellm, skills: { ...skills, enabled: false } }
        settingsDirty = true
        changes.push({
          file: settingsPath,
          key: 'litellm.skills.enabled',
          from: skills.enabled,
          to: false,
          reason: 'avoid extra skill tool declarations',
        })
      }
    }

    if (hasContextMode) {
      const contextMode = isPlainObject(settings.contextMode) ? settings.contextMode : {}
      const excludeTools = Array.isArray(contextMode.excludeTools) ? [...contextMode.excludeTools] : []
      if (!excludeTools.includes('codemode')) {
        const nextExclude = [...excludeTools, 'codemode']
        settings.contextMode = { ...contextMode, excludeTools: nextExclude }
        settingsDirty = true
        changes.push({
          file: settingsPath,
          key: 'contextMode.excludeTools',
          from: excludeTools,
          to: nextExclude,
          reason: 'prevent context-mode from truncating batched codemode reads',
        })
      }
    }

    if (hasBillionContext) {
      const compaction = isPlainObject(settings.compaction) ? settings.compaction : {}
      if (compaction.enabled !== false) {
        settings.compaction = { ...compaction, enabled: false }
        settingsDirty = true
        changes.push({
          file: settingsPath,
          key: 'compaction.enabled',
          from: compaction.enabled,
          to: false,
          reason: hasCustomCompaction
            ? 'stop custom-compaction.ts x billion-context auto-compaction cancel-loop (manual /compact still works)'
            : 'billion-context cancels Pi threshold/overflow auto-compaction anyway (manual /compact still works)',
        })
      }
    }

    if (settingsDirty) writes.set(settingsPath, settings)
  }

  if (hasBillionContext) {
    const biliRes = readJsonObject(biliConfigPath)
    if (!biliRes.ok) {
      errors.push(biliRes.error)
    } else {
      const bili = structuredClone(biliRes.data)
      let biliDirty = false

      const compress = isPlainObject(bili.compress) ? { ...bili.compress } : {}
      const currentNudge = compress.nudgeGrowthTokens
      const alreadyTuned = typeof currentNudge === 'number'
        && currentNudge >= MIN_TUNED_NUDGE_TOKENS
        && currentNudge <= MAX_TUNED_NUDGE_TOKENS
      if (!alreadyTuned) {
        compress.nudgeGrowthTokens = RECOMMENDED_NUDGE_GROWTH_TOKENS
        bili.compress = compress
        biliDirty = true
        changes.push({
          file: biliConfigPath,
          key: 'compress.nudgeGrowthTokens',
          from: currentNudge,
          to: RECOMMENDED_NUDGE_GROWTH_TOKENS,
          reason: 'avoid frequent 50k planner cache busts while compressing before 272k output-token clamps',
        })
      }
      if (compress.reconcile !== 'off') {
        const prevReconcile = compress.reconcile
        compress.reconcile = 'off'
        bili.compress = compress
        biliDirty = true
        changes.push({
          file: biliConfigPath,
          key: 'compress.reconcile',
          from: prevReconcile,
          to: 'off',
          reason: 'prevent cross-model toolCallId drift from stretching old fold blocks over recent edits',
        })
      }

      const piCfg = isPlainObject(bili.pi) ? bili.pi : {}
      const subagents = isPlainObject(piCfg.subagents) ? piCfg.subagents : {}
      if (subagents.displayUsage !== 'merged') {
        bili.pi = { ...piCfg, subagents: { ...subagents, displayUsage: 'merged' } }
        biliDirty = true
        changes.push({
          file: biliConfigPath,
          key: 'pi.subagents.displayUsage',
          from: subagents.displayUsage,
          to: 'merged',
          reason: 'avoid separate usage-summary user messages waking the planner',
        })
      }

      if (Array.isArray(modelLimits) && modelLimits.length > 0) {
        const providers = isPlainObject(bili.providers) ? { ...bili.providers } : {}
        for (const item of modelLimits) {
          const origin = providerOrigin(item?.baseUrl)
          const context = typeof item?.contextWindow === 'number' && Number.isFinite(item.contextWindow) && item.contextWindow > 0
            ? Math.floor(item.contextWindow)
            : undefined
          const output = typeof item?.maxTokens === 'number' && Number.isFinite(item.maxTokens) && item.maxTokens > 0
            ? Math.floor(item.maxTokens)
            : undefined
          if (!origin || !item?.id || !context) continue
          const providerEntry = isPlainObject(providers[origin]) ? { ...providers[origin] } : {}
          const models = isPlainObject(providerEntry.models) ? { ...providerEntry.models } : {}
          const existing = isPlainObject(models[item.id]) ? models[item.id] : {}
          const nextEntry = {
            ...existing,
            context,
            ...(output ? { output } : {}),
          }
          if (existing.context !== nextEntry.context || (output && existing.output !== nextEntry.output)) {
            models[item.id] = nextEntry
            providerEntry.models = models
            providers[origin] = providerEntry
            bili.providers = providers
            biliDirty = true
            changes.push({
              file: biliConfigPath,
              key: `providers["${origin}"].models["${item.id}"]`,
              from: existing.context !== undefined ? { context: existing.context, ...(existing.output !== undefined ? { output: existing.output } : {}) } : undefined,
              to: { context: nextEntry.context, ...(nextEntry.output !== undefined ? { output: nextEntry.output } : {}) },
              reason: 'match backing model context window so billion-context pressure thresholds work under virtual models',
            })
          }
        }
      }

      if (biliDirty) writes.set(biliConfigPath, bili)
    }
  }

  return {
    detected: { hasLitellm, hasBillionContext, hasContextMode, hasCustomCompaction },
    changes,
    advisories,
    errors,
    writes,
  }
}

export function applyPluginTuning(plan) {
  const writtenPaths = []
  const errors = [...plan.errors]
  for (const [path, data] of plan.writes) {
    try {
      atomicWriteJson(path, data)
      writtenPaths.push(path)
    } catch (error) {
      errors.push(`Cannot write ${path}: ${error.message}`)
    }
  }
  return { writtenPaths, errors, advisories: plan.advisories }
}

const formatValue = value => (value === undefined ? 'unset' : JSON.stringify(value))

export function formatTuningSummary(plan) {
  const lines = []
  for (const change of plan.changes) {
    lines.push(`- ${change.file}: ${change.key} (${formatValue(change.from)} -> ${formatValue(change.to)}) — ${change.reason}`)
  }
  for (const advisory of plan.advisories) {
    lines.push(`Advisory: ${advisory}`)
  }
  for (const error of plan.errors) {
    lines.push(`Error: ${error}`)
  }
  return lines.join('\n')
}
