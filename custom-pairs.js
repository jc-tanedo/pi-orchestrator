import { linkSync, mkdirSync, readdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { getAgentDir } from '@earendil-works/pi-coding-agent'
const isDirectModel = model => !/^orchestrator(?:-(?:chatgpt|anthropic))?$/.test(model.provider) && model.api !== 'pi-virtual'

const pairId = name => /^[a-z0-9][a-z0-9 _-]{0,63}$/i.test(name) ? name.toLowerCase().replace(/[ _]+/g, '-') : undefined

function atomicWrite(path, pair, exclusive) {
  const temporary = path + '.' + randomUUID() + '.tmp'
  try {
    writeFileSync(temporary, JSON.stringify(pair, null, 2), { flag: 'wx', mode: 0o600 })
    if (exclusive) linkSync(temporary, path)
    else renameSync(temporary, path)
  } finally {
    try {
      unlinkSync(temporary)
    } catch (error) {
      if (error.code !== 'ENOENT') throw error
    }
  }
}

export function directModels(ctx) {
  return new Map(
    ctx.modelRegistry.getAvailable()
      .filter(isDirectModel)
      .map(model => [model.provider + '/' + model.id, model]),
  )
}

export function registerCustomPairs(pi, reserved, register) {
  const directory = join(getAgentDir(), 'orchestrator-pairs')
  const saved = new Map()
  function publish(pair, ctx) {
    register(pair, ctx)
    saved.set(pair.id, pair)
  }

  // Register before session_start so Pi can restore a saved virtual selection.
  let files = []
  try {
    files = readdirSync(directory)
  } catch (error) {
    if (error.code !== 'ENOENT') console.warn(error.message)
  }
  for (const file of files.filter(file => file.endsWith('.json'))) {
    const path = join(directory, file)
    try {
      const pair = JSON.parse(readFileSync(path, 'utf8'))
      if (!pair?.id || typeof pair.name !== 'string' || pairId(pair.name) !== pair.id || reserved.includes(pair.id) ||
          file !== pair.id + '.json' || ![pair.planner, pair.executor].every(key => typeof key === 'string' && key.includes('/'))) {
        throw new Error('Invalid pair definition')
      }
      publish(pair)
    } catch (error) {
      console.warn(`Cannot load orchestrator pair ${file}: ${error.message}`)
    }
  }

  async function configure(ctx, existing) {
    const available = directModels(ctx)
    const choices = [...available.keys()].sort()
    if (!choices.length) return ctx.ui.notify('No direct models are available.', 'error')
    const planner = await ctx.ui.select('Planner', choices)
    if (!planner) return
    const executor = await ctx.ui.select('Executor', choices)
    if (!executor) return
    const name = existing?.name ?? (await ctx.ui.input('Pair name', 'My Team'))?.trim()
    if (name === undefined) return
    const id = pairId(name)
    if (!id) return ctx.ui.notify('Use 1-64 letters, digits, spaces, underscores or hyphens, starting with a letter or digit.', 'error')
    if (!existing && (reserved.includes(id) || saved.has(id))) return ctx.ui.notify('Pair name already in use: ' + id, 'error')
    if (existing && !await ctx.ui.confirm('Update ' + name + '?', planner + ' -> ' + executor)) return
    const models = directModels(ctx)
    if (!models.has(planner) || !models.has(executor)) return ctx.ui.notify('Selected model unavailable.', 'error')
    const pair = { id, name, planner, executor }
    const path = join(directory, id + '.json')
    try {
      mkdirSync(directory, { recursive: true, mode: 0o700 })
      atomicWrite(path, pair, !existing)
    } catch (error) {
      return ctx.ui.notify('Cannot save pair: ' + error.message, 'error')
    }
    try {
      publish(pair, ctx)
    } catch (error) {
      return ctx.ui.notify(`Pair saved, but cannot register it in this session: ${error.message}`, 'error')
    }
    ctx.ui.notify('Saved orchestrator/' + id + '. Select it with /model.', 'info')
  }

  async function renamePair(ctx, existing) {
    const name = (await ctx.ui.input('New pair name', existing.name))?.trim()
    if (name === undefined) return
    const id = pairId(name)
    if (!id) return ctx.ui.notify('Use 1-64 letters, digits, spaces, underscores or hyphens, starting with a letter or digit.', 'error')
    if (id !== existing.id && (reserved.includes(id) || saved.has(id))) {
      return ctx.ui.notify('Pair name already in use: ' + id, 'error')
    }
    if (name === existing.name && id === existing.id) {
      return ctx.ui.notify('Pair name unchanged.', 'info')
    }
    if (!await ctx.ui.confirm('Rename ' + existing.name + '?', name + ' (orchestrator/' + id + ')')) return
    const updated = { ...existing, id, name }
    const nextPath = join(directory, id + '.json')
    try {
      mkdirSync(directory, { recursive: true, mode: 0o700 })
      atomicWrite(nextPath, updated, id !== existing.id)
    } catch (error) {
      return ctx.ui.notify('Cannot rename pair: ' + error.message, 'error')
    }
    try {
      publish(updated, ctx)
    } catch (error) {
      return ctx.ui.notify(`Pair renamed on disk, but cannot register it in this session: ${error.message}`, 'error')
    }
    if (id !== existing.id) {
      if (ctx.model?.provider === 'orchestrator' && ctx.model?.id === existing.id) {
        const replacement = ctx.modelRegistry.find('orchestrator', id)
        if (replacement) await pi.setModel(replacement)
      }
      pi.unregisterVirtualModel('orchestrator', existing.id)
      saved.delete(existing.id)
      try {
        unlinkSync(join(directory, existing.id + '.json'))
      } catch (error) {
        if (error.code !== 'ENOENT') console.warn(`Cannot remove old pair file ${existing.id}.json: ${error.message}`)
      }
    }
    ctx.ui.notify('Renamed to orchestrator/' + id + '.', 'info')
  }

  async function deletePair(ctx, existing) {
    if (!await ctx.ui.confirm('Delete ' + existing.name + '?', 'Removes orchestrator/' + existing.id)) return
    if (ctx.model?.provider === 'orchestrator' && ctx.model?.id === existing.id) {
      const models = directModels(ctx)
      const fallback = models.get(existing.planner) ?? models.values().next().value
      if (fallback) await pi.setModel(fallback)
    }
    pi.unregisterVirtualModel('orchestrator', existing.id)
    saved.delete(existing.id)
    try {
      unlinkSync(join(directory, existing.id + '.json'))
    } catch (error) {
      if (error.code !== 'ENOENT') return ctx.ui.notify('Cannot delete pair file: ' + error.message, 'error')
    }
    ctx.ui.notify('Deleted orchestrator/' + existing.id + '.', 'info')
  }

  pi.registerCommand('orchestrator-create', {
    description: 'Create a named planner and executor pair',
    handler: (_args, ctx) => configure(ctx),
  })
  pi.registerCommand('orchestrator-pairs', {
    description: 'List, edit, rename, or delete custom planner and executor pairs',
    async handler(_args, ctx) {
      if (!saved.size) return ctx.ui.notify('No custom pairs. Use /orchestrator-create.', 'info')
      const models = directModels(ctx)
      const label = key => models.has(key) ? key : key + ' (unavailable)'
      const entries = new Map()
      for (const pair of saved.values()) {
        entries.set(pair.name + ': ' + label(pair.planner) + ' -> ' + label(pair.executor), pair)
      }
      const choice = await ctx.ui.select('Custom pairs - select a pair', [...entries.keys()])
      const pair = entries.get(choice)
      if (!pair) return
      const action = await ctx.ui.select(pair.name, ['Edit models', 'Rename', 'Delete'])
      if (action === 'Edit models') await configure(ctx, pair)
      else if (action === 'Rename') await renamePair(ctx, pair)
      else if (action === 'Delete') await deletePair(ctx, pair)
    },
  })

  return {
    sync(ctx) {
      for (const pair of saved.values()) register(pair, ctx)
    },
  }
}
