export const maxWorkers = 5
let activeWorkers = 0

export async function runParallelTasks(tasks, worker, signal) {
  if (!Array.isArray(tasks)) throw new TypeError('tasks must be an array')
  if (tasks.length > maxWorkers) throw new Error('Parallel task limit is a maximum of ' + maxWorkers)
  if (typeof worker !== 'function') throw new TypeError('worker must be a function')
  if (signal?.aborted) throw new Error('Parallel tasks aborted')
  if (activeWorkers + tasks.length > maxWorkers) throw new Error('Parallel task limit is a maximum of ' + maxWorkers)
  activeWorkers += tasks.length

  const controller = new AbortController()
  const abort = () => controller.abort()
  signal?.addEventListener('abort', abort, { once: true })
  const results = new Array(tasks.length)
  let next = 0
  const run = async () => {
    while (true) {
      if (controller.signal.aborted) throw new Error('Parallel tasks aborted')
      const index = next++
      if (index >= tasks.length) return
      results[index] = await worker(tasks[index], controller.signal, index)
    }
  }
  const workers = Array.from({ length: Math.min(maxWorkers, tasks.length) }, run)
  try {
    await Promise.all(workers)
    if (controller.signal.aborted) throw new Error('Parallel tasks aborted')
    return results
  } catch (error) {
    controller.abort()
    await Promise.allSettled(workers)
    throw error
  } finally {
    signal?.removeEventListener('abort', abort)
    activeWorkers -= tasks.length
  }
}
