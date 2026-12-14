import { spawn, execFileSync } from 'node:child_process'
import { mkdtempSync, writeFileSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { resolve, join } from 'node:path'
import { createInterface } from 'node:readline'
import { isDeepStrictEqual, parseArgs } from 'node:util'
import { fileURLToPath } from 'node:url'
import { createStats } from './stats.js'

const routes = { old: '/home', blog: '/news', support: '/contact' }
const links = { primary: 'old', secondary: 'blog' }
const json = value => JSON.stringify(value, null, 2) + '\n'
const files = { 'routes.json': json(routes), 'links.json': json(links) }
const changes = values => ({ 'routes.json': json(values) })
export const scenarios = [
  { name: 'question', prompt: 'Where does the blog route lead? Answer with the path only.', answer: '/news', match: /^\/news$/ },
  { name: 'git', prompt: 'Use git status --short. Name only the untracked file.', answer: 'links.json', match: /^links\.json$/ },
  { name: 'bug', prompt: 'Fix the old route so it points to /home. Preserve other mappings.',
    files: { ...files, ...changes({ ...routes, old: '/hme' }) }, patch: changes(routes) },
  { name: 'feature', prompt: 'Add a help route to /docs without changing existing routes.',
    patch: changes({ ...routes, help: '/docs' }) },
  { name: 'refactor', prompt: 'Refactor the flat routes into an object with a single redirects property holding the same mappings.',
    patch: changes({ redirects: routes }) },
  { name: 'multi', prompt: 'Add a start route to /welcome and point the primary link at start. Preserve all other mappings.',
    patch: { ...changes({ ...routes, start: '/welcome' }), 'links.json': json({ ...links, primary: 'start' }) } },
  { name: 'ambiguity', prompt: 'Change the primary link to the new destination. If the destination is missing, ask for it before editing.',
    answer: 'Which destination should the primary link use?', match: /(?:destination|target|route|link|url).*\?/i },
  { name: 'recovery', prompt: 'Read routes.json. It fails JSON parsing. Repair its trailing comma and preserve all route values.',
    files: { ...files, 'routes.json': json(routes).replace('\n}', ',\n}') }, patch: changes(routes) },
].map(task => ({ files, ...task }))

export function grade(task, actual, answer) {
  const criteria = []
  let regressions = 0
  for (const [file, original] of Object.entries(task.files)) {
    if (!task.patch?.[file]) {
      if (original !== actual[file]) regressions++
      continue
    }
    const expected = JSON.parse(task.patch[file])
    let value
    try { value = JSON.parse(actual[file]) } catch {}
    criteria.push(isDeepStrictEqual(value, expected))
    const mappings = task.name === 'refactor' ? value?.redirects : value
    const baseline = file === 'routes.json' ? routes : links
    for (const [name, target] of Object.entries(baseline)) {
      if (task.name === 'multi' && name === 'primary') continue
      if (task.name === 'bug' && name === 'old') continue
      if (mappings?.[name] !== target) regressions++
    }
  }
  if (task.match) criteria.push(task.match.test(answer.trim().replaceAll('`', '')))
  return { accepted: criteria.every(Boolean) && !regressions, satisfied: criteria.filter(Boolean).length,
    criteria: criteria.length, regressions }
}

function script(task, orchestrated) {
  const steps = [task.name === 'git' ? { name: 'bash', args: { command: 'git status --short' } }
    : { name: 'read', args: { path: 'routes.json' } }]
  if (task.patch) {
    if (orchestrated) steps.push({ name: 'orchestrator_handoff', args: { report: task.prompt } })
    for (const [path, content] of Object.entries(task.patch)) steps.push({ name: 'write', args: { path, content } })
    if (orchestrated) steps.push({ name: 'orchestrator_handoff', args: { report: 'Changed fixture', complete: true } })
  }
  return [...steps, { answer: task.answer ?? 'Done' }]
}

export async function runFixture(task, orchestrated, options, run) {
  const home = mkdtempSync(join(tmpdir(), 'pi-eval-'))
  const workspace = mkdtempSync(join(home, 'repo-'))
  for (const [file, content] of Object.entries(task.files)) writeFileSync(join(workspace, file), content)
  const git = (...args) => execFileSync('git', args, { cwd: workspace, env: { HOME: home, PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: '1' } })
  git('init', '-q')
  git('add', '--', 'routes.json')
  const args = ['--mode', 'rpc', '--no-session', '-ne', '-nc', '-ns', '-np', '--no-mcp', '-na',
    '--tools', 'read,edit,write,bash,orchestrator_handoff,orchestrator_parallel', '-e', resolve(import.meta.dirname, 'benchmark-guard.js')]
  const env = { PATH: process.env.PATH, PI_SKIP_VERSION_CHECK: '1', HOME: home }
  if (options.reliability) env.PI_RELIABILITY_FIXTURE = '1'
  if (options.live) {
    env.HOME = process.env.HOME
    if (options.providerExtension) args.push('-e', resolve(options.providerExtension))
    if (process.env.PI_CODING_AGENT_DIR) env.PI_CODING_AGENT_DIR = process.env.PI_CODING_AGENT_DIR
  } else {
    env.SCRIPT = JSON.stringify(options.actions ?? script(task, orchestrated))
    args.push('-e', resolve(import.meta.dirname, 'test/models.js'))
  }
  if (orchestrated) args.push('-e', resolve(import.meta.dirname, 'index.js'))
  const child = spawn('pi', args, { cwd: workspace, env, timeout: 180000, stdio: ['pipe', 'pipe', 'inherit'] })
  const stream = createInterface({ input: child.stdout })[Symbol.asyncIterator]()
  const stats = createStats()
  const messages = [], routes = [], fixtureDenials = new Set()
  let answer = '', notification, attempts = 0
  const rpc = async (type, params) => {
    child.stdin.write(JSON.stringify({ type, ...params }) + '\n')
    while (true) {
      const line = await stream.next()
      if (line.done) throw Error('Pi exited or timed out during ' + type)
      const event = JSON.parse(line.value)
      if (event.command === type && !event.success) throw Error(event.error)
      if (event.type === 'extension_ui_request' && event.method === 'notify') notification = event.message
      if (event.type === 'extension_ui_request' && event.message?.startsWith('fixture-denial:')) {
        fixtureDenials.add(event.message.slice('fixture-denial:'.length))
      }
      if (event.type === 'extension_ui_request' && event.message?.startsWith('fixture-routes:')) {
        routes.push(...JSON.parse(event.message.slice('fixture-routes:'.length)))
      }
      if (event.type === 'message_end') {
        const m = event.message
        messages.push(m)
        stats.message(m)
        if (m.role === 'assistant') {
          if (m.errorMessage) throw Error(m.errorMessage)
          answer = m.content.filter(c => c.type === 'text').map(c => c.text).join('\n')
        }
        if (m.role === 'toolResult' && m.toolName === 'orchestrator_handoff' && m.details?.plan) attempts++
      }
      if (event.type === 'agent_settled' || (event.command === type &&
          (type !== 'prompt' || event.data?.disposition === 'handled'))) return
    }
  }
  try {
    const modelId = orchestrated ? options.pair : options.direct
    await rpc('set_model', { provider: orchestrated ? 'orchestrator' : 'litellm', modelId })
    await rpc('set_thinking_level', { level: options.effort })
    return await run({ rpc, messages, routes, fixtureDenials, workspace, modelId, stats, snapshot: () => ({ answer, notification, attempts }) })
  } finally { child.stdin.end() }
}

async function evaluate(task, orchestrated, options) {
  return runFixture(task, orchestrated, options, async ({ rpc, workspace, modelId, stats, snapshot }) => {
    const start = performance.now()
    stats.route(modelId, 'evaluation', true)
    await rpc('prompt', { message: task.prompt + ' Available files are routes.json and links.json. Only use read, edit, write, git status --short and orchestration tools. Do not edit unrelated data.' })
    const durationMs = Math.round(performance.now() - start)
    stats.finish()
    if (orchestrated) await rpc('prompt', { message: '/orchestrator-stats json' })
    const { notification, attempts, answer } = snapshot()
    const usage = JSON.parse(orchestrated ? notification : stats.report(true)).last
    const actual = Object.fromEntries(Object.keys(files).map(name => [name, readFileSync(join(workspace, name), 'utf8')]))
    const score = grade(task, actual, answer)
    return { task: task.name, variant: orchestrated ? 'orchestrated' : 'direct', modelId, workspace,
      ...score, firstAttempt: score.accepted && attempts <= 1 && !usage.failures,
      clarification: answer.includes('?'), durationMs, calls: usage.calls, reasoning: usage.reasoning,
      cacheHitRate: usage.cacheHitRate, toolErrors: usage.failures, attempts }
  })
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const { values } = parseArgs({ options: {
    live: { type: 'boolean' }, case: { type: 'string' }, direct: { type: 'string' },
    pair: { type: 'string', default: 'astra-astra' }, effort: { type: 'string', default: 'medium' },
  } })
  if (values.live && !values.direct) throw Error('Specify a configured LiteLLM model with --direct for live evaluation')
  values.direct ??= 'chatgpt/gpt-6.10-astra'
  const tasks = scenarios.filter(t => !values.case || values.case === t.name)
  if (!tasks.length) throw Error('Unknown benchmark case')
  const rows = []
  for (const task of tasks) {
    for (const orchestrated of [false, true]) rows.push(await evaluate(task, orchestrated, values))
  }
  console.log(JSON.stringify({ mode: values.live ? 'live' : 'scripted', effort: values.effort, rows }, null, 2))
  if (rows.some(row => !row.accepted)) process.exitCode = 1
}
