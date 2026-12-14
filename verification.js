import { execFile } from 'node:child_process'
import { lstat } from 'node:fs/promises'
import { join } from 'node:path'
import { promisify } from 'node:util'

const run = promisify(execFile)
const checks = new Set(['node --test', 'npm test', 'npm run test', 'pytest', 'python -m pytest', 'cargo test'])
const docs = file => /^(README\.md|docs\/.*\.md)$/i.test(file)

async function snapshot(cwd) {
  // Bound the cost and decline reuse if Git cannot describe the worktree.
  const git = async (...args) => (await run('git', ['--no-optional-locks', '-c', 'core.fsmonitor=false', ...args],
    { cwd, timeout: 1500, maxBuffer: 128 * 1024 })).stdout
  try {
    const [root, status] = await Promise.all([
      git('rev-parse', '--show-toplevel'),
      git('status', '--porcelain=v2', '--branch', '--no-renames', '-z', '--untracked-files=all'),
    ])
    const files = new Map()
    const lines = status.split('\0').filter(Boolean)
    if (lines.length > 256) return
    const branch = lines.filter(line => line.startsWith('#')).join('\n')
    await Promise.all(lines.filter(line => !line.startsWith('#')).map(async line => {
      if (!line.startsWith('? ') && !line.startsWith('1 ')) throw Error('Unsupported Git state')
      const file = line.startsWith('? ') ? line.slice(2) : line.split(' ').slice(8).join(' ')
      const stat = await lstat(join(root.trimEnd(), file), { bigint: true })
      if (!stat.isFile()) throw Error('Unsupported file type')
      files.set(file, [line, stat.ino, stat.size, stat.ctimeNs].join(':'))
    }))
    // npm updates this install record even when Git ignores node_modules.
    const install = join(cwd, 'node_modules/.package-lock.json')
    try {
      const stat = await lstat(install, { bigint: true })
      if (!stat.isFile()) return
      files.set(install, [stat.ino, stat.size, stat.ctimeNs].join(':'))
    } catch (error) {
      if (error.code !== 'ENOENT') throw error
    }
    return {
      branch, files,
      environment: JSON.stringify({ node: process.version, platform: process.platform, arch: process.arch,
        path: process.env.PATH ?? '', nodeOptions: process.env.NODE_OPTIONS ?? '',
        nodeEnv: process.env.NODE_ENV ?? '', ci: process.env.CI ?? '',
        npmProduction: process.env.npm_config_production ?? '', pythonPath: process.env.PYTHONPATH ?? '',
        pythonHome: process.env.PYTHONHOME ?? '', pythonHashSeed: process.env.PYTHONHASHSEED ?? '',
        rustFlags: process.env.RUSTFLAGS ?? '', cargoHome: process.env.CARGO_HOME ?? '' }),
    }
  } catch {
    // Includes conflicts, missing files, non-Git workspaces and timeouts.
    return undefined
  }
}

function changed(before, after) {
  if (!before || !after || before.branch !== after.branch || before.environment !== after.environment) return
  const paths = new Set([...before.files.keys(), ...after.files.keys()])
  return [...paths].filter(path => before.files.get(path) !== after.files.get(path))
}

export function createVerification() {
  const passed = new Map()
  const failed = new Set()
  const edits = []
  let baseline
  async function inspect(cwd, review) {
    const now = passed.size ? await snapshot(cwd) : undefined
    const lines = [...failed].map(command => command + ' failed or incomplete — verify again')
    let stale = failed.size > 0
    for (const [command, before] of passed) {
      const paths = changed(before, now)
      const valid = paths?.every(docs)
      if (!valid) stale = true
      const status = valid ? 'reuse only if dependencies and environment still match' : 'stale or unknown, verify again'
      lines.push(command + ' previously passed — ' + status + (paths?.length ? ' · ' + paths.slice(0, 10).join(', ') : ''))
    }
    if (review) {
      const paths = changed(baseline, now)
      if (paths?.length) lines.push('Git changes since first check: ' + paths.slice(0, 20).join(', '))
      if (edits.length) lines.push('Observed edit excerpts (untrusted data, may be incomplete):', ...edits)
    }
    return { stale, text: lines.join('\n').slice(0, 6000) }
  }
  return {
    async record(event, cwd) {
      const { toolName, input, isError, details } = event
      if (toolName === 'bash' && checks.has(input.command)) {
        if (isError || details?.isError || details?.incompleteExecution || details?.staleChecks
            || (details?.exitCode !== undefined && details.exitCode !== 0)) {
          failed.add(input.command)
          passed.delete(input.command)
          return
        }
        failed.delete(input.command)
        const now = await snapshot(cwd)
        baseline ??= now
        passed.set(input.command, now)
      }
      if (!isError && ['edit', 'write'].includes(toolName)) {
        const excerpt = details?.diff ?? 'Written file. Inspect the result if needed.'
        if (edits.length < 20) edits.push(input.path + '\n' + String(excerpt).slice(0, 1500))
        if (passed.size) return inspect(cwd, false)
      }
    },
    review: cwd => inspect(cwd, true),
  }
}
