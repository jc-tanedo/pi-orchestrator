import test from 'node:test'
import assert from 'node:assert/strict'
import { runParallelTasks, maxWorkers } from '../parallel.js'

test('runs independent tasks concurrently and keeps results in input order', async () => {
  let active = 0
  let peak = 0
  const results = await runParallelTasks(['standards', 'spec', 'tests'], async (task) => {
    active++
    peak = Math.max(peak, active)
    await new Promise(resolve => setTimeout(resolve, 5))
    active--
    return task + ' complete'
  })
  assert.equal(peak, 3)
  assert.deepEqual(results, ['standards complete', 'spec complete', 'tests complete'])
})

test('enforces five workers as a hard maximum', async () => {
  assert.equal(maxWorkers, 5)
  let peak = 0
  let active = 0
  await runParallelTasks(Array.from({ length: 5 }, (_, i) => i), async () => {
    active++
    peak = Math.max(peak, active)
    await new Promise(resolve => setTimeout(resolve, 5))
    active--
  })
  assert.equal(peak, 5)
  await assert.rejects(runParallelTasks(Array.from({ length: 6 }, (_, i) => i), async () => {}), /maximum of 5/)
})

test('keeps the five-worker cap across overlapping batches', async () => {
  let release
  const held = new Promise(resolve => { release = resolve })
  const batch = runParallelTasks(Array.from({ length: 5 }, (_, i) => i), async () => held)
  await new Promise(resolve => setImmediate(resolve))
  await assert.rejects(runParallelTasks([6], async () => {}), /maximum of 5/)
  release()
  await batch
})

test('passes cancellation to workers and does not start tasks after cancellation', async () => {
  const controller = new AbortController()
  const started = []
  const promise = runParallelTasks([1, 2, 3], async (task, signal) => {
    started.push(task)
    assert(signal)
    if (task === 1) controller.abort()
    await Promise.resolve()
  }, controller.signal)
  await assert.rejects(promise, /aborted/)
  assert.deepEqual(started, [1])
})
