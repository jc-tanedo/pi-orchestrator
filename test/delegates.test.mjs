import test from 'node:test'
import assert from 'node:assert/strict'
import { createDelegateTracker } from '../delegates.js'
import { REVIEW_TOOL } from '../router.js'

test('delegate tracker blocks request_plan_review once per unchanged pending set and clears on completion', () => {
  const tracker = createDelegateTracker()
  assert.equal(tracker.pendingCount(), 0)
  assert.equal(tracker.blockReason('execute', REVIEW_TOOL), undefined)

  // Async researcher started
  tracker.onToolResult({
    toolName: 'acp_delegate',
    isError: false,
    input: { agent: 'researcher' },
    details: { kind: 'delegate', agent: 'researcher', runId: 'del_res_1', status: 'running' },
    content: [{ type: 'text', text: 'Delegated to **researcher** (runId `del_res_1`).' }],
  })
  assert.equal(tracker.pendingCount(), 1)

  // Researcher does NOT block bash/edit, only request_plan_review
  assert.equal(tracker.blockReason('execute', 'bash'), undefined)
  assert.equal(tracker.blockReason('plan', REVIEW_TOOL), undefined)

  // First request_plan_review blocked; second with unchanged set passes through
  const reason = tracker.blockReason('execute', REVIEW_TOOL)
  assert.match(reason, /del_res_1/)
  assert.match(reason, /acp_delegate_wait/)
  assert.equal(tracker.blockReason('execute', REVIEW_TOOL), undefined)

  // Wait timeout keeps delegate pending
  tracker.onToolResult({
    toolName: 'acp_delegate_wait',
    isError: false,
    input: { runId: 'del_res_1', timeout: 10000 },
    details: { kind: 'delegate', agent: 'researcher', runId: 'del_res_1', status: 'running' },
    content: [{ type: 'text', text: 'Wait timed out after 10s — delegate `del_res_1` is still running.' }],
  })
  assert.equal(tracker.pendingCount(), 1)

  // Wait completion clears delegate
  tracker.onToolResult({
    toolName: 'acp_delegate_wait',
    isError: false,
    input: { runId: 'del_res_1', timeout: 60000 },
    details: { kind: 'delegate', agent: 'researcher', runId: 'del_res_1', status: 'completed' },
    content: [{ type: 'text', text: 'Completed.' }],
  })
  assert.equal(tracker.pendingCount(), 0)
})

test('delegate tracker blocks gated commands/edits once while a reviewer delegate is running', () => {
  const tracker = createDelegateTracker()
  tracker.onToolResult({
    toolName: 'acp_delegate',
    isError: false,
    input: { agent: 'reviewer' },
    details: { kind: 'delegate', agent: 'reviewer', runId: 'del_rev_1', status: 'running' },
    content: [{ type: 'text', text: 'Delegated to **reviewer** (runId `del_rev_1`).' }],
  })

  // Safe tools never blocked
  for (const tool of ['acp_delegate_wait', 'acp_delegate_cancel', 'read', 'grep', 'find', 'ls', 'ctx_search']) {
    assert.equal(tracker.blockReason('execute', tool), undefined)
  }

  // First gated action (bash / edit / ctx_execute / codemode) blocked once
  const reason = tracker.blockReason('execute', 'bash')
  assert.match(reason, /reviewer/i)
  assert.match(reason, /del_rev_1/)
  assert.match(reason, /acp_delegate_wait/)
  // Retry with unchanged set passes through
  assert.equal(tracker.blockReason('execute', 'bash'), undefined)
  assert.equal(tracker.blockReason('execute', 'edit'), undefined)

  // Cancel clears pending reviewer
  tracker.onToolResult({
    toolName: 'acp_delegate_cancel',
    isError: false,
    input: { runId: 'del_rev_1' },
    details: { kind: 'delegate', agent: 'reviewer', runId: 'del_rev_1', status: 'cancelled' },
  })
  assert.equal(tracker.pendingCount(), 0)
})

test('delegate tracker clears pending runs on notifications, read suppression, sync runs, and reset', () => {
  const tracker = createDelegateTracker()

  // Sync completion should not be tracked
  tracker.onToolResult({
    toolName: 'acp_delegate',
    isError: false,
    input: { agent: 'reviewer', async: false },
    details: { kind: 'delegate', agent: 'reviewer', runId: 'del_sync', status: 'completed' },
  })
  assert.equal(tracker.pendingCount(), 0)

  // Two background delegates
  tracker.onToolResult({
    toolName: 'acp_delegate',
    isError: false,
    input: { agent: 'reviewer' },
    details: { kind: 'delegate', agent: 'reviewer', runId: 'del_a1', status: 'running' },
  })
  tracker.onToolResult({
    toolName: 'acp_delegate',
    isError: false,
    input: { agent: 'researcher' },
    details: { kind: 'delegate', agent: 'researcher', runId: 'del_b2', status: 'queued' },
  })
  assert.equal(tracker.pendingCount(), 2)

  // Structured custom notification clears del_a1
  tracker.onMessage({
    role: 'custom',
    customType: 'billion-context:delegate-notification',
    details: { version: 1, kind: 'terminal', runs: [{ runId: 'del_a1', status: 'completed', agent: 'reviewer' }] },
    content: '[acp_delegate completed] **reviewer** (runId `del_a1`, exit 0)',
  })
  assert.equal(tracker.pendingCount(), 1)

  // Legacy user notification clears del_b2
  tracker.onMessage({
    role: 'user',
    content: '[acp_delegate completed] **researcher** (runId `del_b2`, exit 0)\nThis is an automated system notification, NOT a user message.',
  })
  assert.equal(tracker.pendingCount(), 0)

  // Reading /tmp/acp-delegate/<runId>.out clears read-suppressed runId
  tracker.onToolResult({
    toolName: 'acp_delegate',
    isError: false,
    input: { agent: 'reviewer' },
    details: { kind: 'delegate', agent: 'reviewer', runId: 'del_read1', status: 'running' },
  })
  tracker.onToolResult({
    toolName: 'read',
    isError: false,
    input: { path: '/tmp/acp-delegate/del_read1.out' },
    content: [{ type: 'text', text: 'review output' }],
  })
  assert.equal(tracker.pendingCount(), 0)

  // Unknown runId on wait clears it
  tracker.onToolResult({
    toolName: 'acp_delegate',
    isError: false,
    input: { agent: 'reviewer' },
    details: { kind: 'delegate', agent: 'reviewer', runId: 'del_gone', status: 'running' },
  })
  tracker.onToolResult({
    toolName: 'acp_delegate_wait',
    isError: false,
    input: { runId: 'del_gone' },
    details: { kind: 'delegate' },
    content: [{ type: 'text', text: 'No delegate run with runId `del_gone`.' }],
  })
  assert.equal(tracker.pendingCount(), 0)

  // reset clears pending and warning memory
  tracker.onToolResult({
    toolName: 'acp_delegate',
    isError: false,
    input: { agent: 'reviewer' },
    details: { kind: 'delegate', agent: 'reviewer', runId: 'del_reset', status: 'running' },
  })
  tracker.reset()
  assert.equal(tracker.pendingCount(), 0)
})
