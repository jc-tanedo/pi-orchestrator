import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  RECOMMENDED_NUDGE_GROWTH_TOKENS,
  applyPluginTuning,
  formatTuningSummary,
  planPluginTuning,
} from '../plugin-settings.js'

function makeEnv(t) {
  const root = mkdtempSync(join(tmpdir(), 'pi-orchestrator-tune-'))
  const agentDir = join(root, 'agent')
  const homeDir = join(root, 'home')
  mkdirSync(agentDir, { recursive: true })
  mkdirSync(homeDir, { recursive: true })
  t.after(() => rmSync(root, { recursive: true, force: true }))
  return { agentDir, homeDir }
}

test('planPluginTuning detects installed plugins, computes minimal recommended changes, and is idempotent', t => {
  const { agentDir, homeDir } = makeEnv(t)
  writeFileSync(join(agentDir, 'settings.json'), JSON.stringify({
    packages: [
      'npm:pi-provider-litellm',
      '../../dev/pi-orchestrator',
      '/opt/paseo-pi/node_modules/billion-context',
      '/opt/paseo-pi/node_modules/context-mode',
      '/opt/paseo-pi/node_modules/pi-cache-optimizer',
    ],
    compaction: { enabled: true },
    contextMode: { excludeTools: ['other_tool'] },
    unrelatedSetting: 'keep-me',
  }, null, 2))
  const biliDir = join(homeDir, '.config', 'billion-context')
  mkdirSync(biliDir, { recursive: true })
  writeFileSync(join(biliDir, 'billion-context.json'), JSON.stringify({
    providers: {},
    compress: { nudgeGrowthTokens: 50000 },
    pi: { subagents: { agents: { reviewer: { model: 'x' } } } },
  }, null, 2))

  const plan = planPluginTuning({ agentDir, homeDir, activeTools: [] })
  assert.equal(plan.errors.length, 0)
  assert.equal(plan.changes.length, 6)
  assert.equal(plan.advisories.some(a => /pi-cache-optimizer/i.test(a)), true)

  const summary = formatTuningSummary(plan)
  assert.match(summary, /litellm\.skills\.enabled/)
  assert.match(summary, /contextMode\.excludeTools/)
  assert.match(summary, /compaction\.enabled/)
  assert.match(summary, /compress\.nudgeGrowthTokens/)
  assert.match(summary, /compress\.reconcile/)
  assert.match(summary, /pi\.subagents\.displayUsage/)

  const result = applyPluginTuning(plan)
  assert.equal(result.errors.length, 0)
  assert.equal(result.writtenPaths.length, 2)

  const nextSettings = JSON.parse(readFileSync(join(agentDir, 'settings.json'), 'utf8'))
  assert.equal(nextSettings.unrelatedSetting, 'keep-me')
  assert.equal(nextSettings.litellm.skills.enabled, false)
  assert.deepEqual(nextSettings.contextMode.excludeTools, ['other_tool', 'codemode'])
  assert.equal(nextSettings.compaction.enabled, false)
  // Never removes packages automatically
  assert.equal(nextSettings.packages.includes('/opt/paseo-pi/node_modules/pi-cache-optimizer'), true)

  const nextBili = JSON.parse(readFileSync(join(biliDir, 'billion-context.json'), 'utf8'))
  assert.equal(nextBili.compress.nudgeGrowthTokens, RECOMMENDED_NUDGE_GROWTH_TOKENS)
  assert.equal(nextBili.compress.reconcile, 'off')
  assert.equal(nextBili.pi.subagents.displayUsage, 'merged')
  assert.deepEqual(nextBili.pi.subagents.agents, { reviewer: { model: 'x' } })

  // Idempotent on re-run
  const second = planPluginTuning({ agentDir, homeDir, activeTools: [] })
  assert.equal(second.changes.length, 0)
  assert.equal(second.errors.length, 0)
})

test('planPluginTuning skips uninstalled plugins and respects nudgeGrowthTokens already in recommended range', t => {
  const { agentDir, homeDir } = makeEnv(t)
  writeFileSync(join(agentDir, 'settings.json'), JSON.stringify({
    packages: ['../../dev/pi-orchestrator'],
    compaction: { enabled: true },
  }, null, 2))

  // Vanilla Pi without litellm, billion-context, or context-mode => no changes and no files created
  const vanilla = planPluginTuning({ agentDir, homeDir, activeTools: [] })
  assert.equal(vanilla.changes.length, 0)
  assert.equal(vanilla.errors.length, 0)
  assert.equal(existsSync(join(homeDir, '.config', 'billion-context', 'billion-context.json')), false)

  // With billion-context already tuned to 120000 (within 100000..150000) and merged usage
  const biliDir = join(homeDir, '.config', 'billion-context')
  mkdirSync(biliDir, { recursive: true })
  writeFileSync(join(biliDir, 'billion-context.json'), JSON.stringify({
    compress: { nudgeGrowthTokens: 120000, reconcile: 'off' },
    pi: { subagents: { displayUsage: 'merged' } },
  }, null, 2))
  writeFileSync(join(agentDir, 'settings.json'), JSON.stringify({
    packages: ['/opt/paseo-pi/node_modules/billion-context'],
    compaction: { enabled: false },
  }, null, 2))

  const tuned = planPluginTuning({ agentDir, homeDir, activeTools: ['acp_delegate'] })
  assert.equal(tuned.changes.length, 0)
})

test('planPluginTuning reports malformed JSON without overwriting user files', t => {
  const { agentDir, homeDir } = makeEnv(t)
  writeFileSync(join(agentDir, 'settings.json'), '{ broken')
  const plan = planPluginTuning({ agentDir, homeDir, activeTools: ['acp_delegate'] })
  assert.equal(plan.errors.length, 1)
  assert.match(plan.errors[0], /settings\.json/)
  applyPluginTuning(plan)
  assert.equal(readFileSync(join(agentDir, 'settings.json'), 'utf8'), '{ broken')
})

test('planPluginTuning syncs backing model context/output limits to billion-context providers using lower pair window', t => {
  const { agentDir, homeDir } = makeEnv(t)
  const biliDir = join(homeDir, '.config', 'billion-context')
  mkdirSync(biliDir, { recursive: true })
  writeFileSync(join(agentDir, 'settings.json'), JSON.stringify({
    packages: ['/opt/paseo-pi/node_modules/billion-context'],
    compaction: { enabled: false },
  }, null, 2))
  writeFileSync(join(biliDir, 'billion-context.json'), JSON.stringify({
    providers: {},
    compress: { nudgeGrowthTokens: 130000, reconcile: 'off' },
    pi: { subagents: { displayUsage: 'merged' } },
  }, null, 2))

  const plan = planPluginTuning({
    agentDir,
    homeDir,
    activeTools: ['acp_delegate'],
    modelLimits: [
      { baseUrl: 'https://llm.jczr.dev/v1', id: 'chatgpt/gpt-6.3-astra', contextWindow: 272000, maxTokens: 128000 },
      { baseUrl: 'https://llm.jczr.dev/v1', id: 'chatgpt/gpt-6.2-sol', contextWindow: 272000, maxTokens: 128000 },
      { baseUrl: 'http://127.0.0.1:4123/v1', id: 'local/skip-loopback', contextWindow: 128000, maxTokens: 4096 },
    ],
  })
  assert.equal(plan.errors.length, 0)
  assert.equal(plan.changes.length, 2)
  applyPluginTuning(plan)

  const bili = JSON.parse(readFileSync(join(biliDir, 'billion-context.json'), 'utf8'))
  assert.deepEqual(bili.providers['https://llm.jczr.dev'].models, {
    'chatgpt/gpt-6.3-astra': { context: 272000, output: 128000 },
    'chatgpt/gpt-6.2-sol': { context: 272000, output: 128000 },
  })
  assert.equal('http://127.0.0.1:4123' in bili.providers, false)

  // Idempotent when already matching
  const second = planPluginTuning({
    agentDir,
    homeDir,
    activeTools: ['acp_delegate'],
    modelLimits: [
      { baseUrl: 'https://llm.jczr.dev/v1', id: 'chatgpt/gpt-6.3-astra', contextWindow: 272000, maxTokens: 128000 },
      { baseUrl: 'https://llm.jczr.dev/v1', id: 'chatgpt/gpt-6.2-sol', contextWindow: 272000, maxTokens: 128000 },
    ],
  })
  assert.equal(second.changes.length, 0)
})
