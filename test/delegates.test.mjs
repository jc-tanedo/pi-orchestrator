import test from 'node:test'
import assert from 'node:assert/strict'
import {
  DEFAULT_DELEGATE_OUTPUT_CHARS,
  createDelegateTracker,
  expandDelegateNoticeMessage,
  expandDelegateOutput,
} from '../delegates.js'
import { EXIT_PLAN_TOOL, REVIEW_TOOL, isDelegateNotice } from '../router.js'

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

test('expandDelegateOutput expands truncated delegate results inline from file or preview up to cap', () => {
  assert.equal(DEFAULT_DELEGATE_OUTPUT_CHARS, 6000)
  const truncated = 'A'.repeat(499) + '…'
  const baseText = [
    'Delegate **researcher** (runId `del_1`) completed (exit 0)',
    '',
    'Task: Lookup docs',
    '',
    'Full result: `/tmp/acp-delegate/del_1.out`',
    '(use the `read` tool to open it if you need the details)',
    '',
    'Output:',
    '~~~',
    truncated,
    '~~~',
    '',
  ].join('\n')

  // Expands complete file output (<= cap) and marks complete inline
  const full1200 = 'Full answer with details.\n' + 'B'.repeat(1200)
  const expanded = expandDelegateOutput({
    toolName: 'acp_delegate_wait',
    isError: false,
    details: { kind: 'delegate', runId: 'del_1', status: 'completed', file: '/tmp/acp-delegate/del_1.out', preview: full1200, previewTruncated: false },
    content: [{ type: 'text', text: baseText }],
  }, { readFile: () => full1200 })
  assert.equal(expanded.length, 1)
  assert.match(expanded[0].text, /complete output included inline below; no need to read the file/)
  assert.doesNotMatch(expanded[0].text, /use the `read` tool/)
  assert.ok(expanded[0].text.includes(full1200))

  // Caps oversized file output and retains read hint
  const huge = 'X'.repeat(9000)
  const capped = expandDelegateOutput({
    toolName: 'acp_delegate_wait',
    isError: false,
    details: { kind: 'delegate', runId: 'del_1', status: 'completed', file: '/tmp/acp-delegate/del_1.out' },
    content: [{ type: 'text', text: baseText }],
  }, { maxChars: 2000, readFile: () => huge })
  assert.match(capped[0].text, /use the `read` tool to open it if you need the details/)
  assert.ok(capped[0].text.includes('X'.repeat(1999) + '…'))

  // Falls back to details.preview when file cannot be read
  const previewBody = 'Preview body ' + 'P'.repeat(800)
  const fromPreview = expandDelegateOutput({
    toolName: 'acp_delegate',
    isError: false,
    details: { kind: 'delegate', runId: 'del_1', status: 'completed', file: '/nonexistent.out', preview: previewBody, previewTruncated: false },
    content: [{ type: 'text', text: baseText }],
  }, { readFile: () => { throw new Error('ENOENT') } })
  assert.ok(fromPreview[0].text.includes(previewBody))
  assert.match(fromPreview[0].text, /complete output included inline below/)

  // Keeps read hint if preview itself was truncated
  const partialPreview = expandDelegateOutput({
    toolName: 'acp_delegate_wait',
    isError: false,
    details: { kind: 'delegate', runId: 'del_1', status: 'completed', preview: previewBody, previewTruncated: true },
    content: [{ type: 'text', text: baseText }],
  })
  assert.ok(partialPreview[0].text.includes(previewBody))
  assert.match(partialPreview[0].text, /use the `read` tool/)

  // Uses longer fence when body contains ~~~
  const fencedBody = 'Before\n~~~\ncode\n~~~\n' + 'C'.repeat(600)
  const fenced = expandDelegateOutput({
    toolName: 'acp_delegate_wait',
    isError: false,
    details: { kind: 'delegate', runId: 'del_1', status: 'completed', preview: fencedBody, previewTruncated: false },
    content: [{ type: 'text', text: baseText }],
  })
  assert.match(fenced[0].text, /Output:\n~~~~\n/)
  assert.ok(fenced[0].text.includes(fencedBody))

  // No-op when already short, still running, error, or non-delegate tool
  assert.equal(expandDelegateOutput({
    toolName: 'acp_delegate_wait',
    isError: false,
    details: { kind: 'delegate', runId: 'del_1', status: 'completed', preview: 'short', previewTruncated: false },
    content: [{ type: 'text', text: baseText.replace(truncated, 'short') }],
  }), undefined)
  assert.equal(expandDelegateOutput({
    toolName: 'acp_delegate_wait',
    isError: false,
    details: { kind: 'delegate', runId: 'del_1', status: 'running', preview: full1200 },
    content: [{ type: 'text', text: baseText }],
  }), undefined)
  assert.equal(expandDelegateOutput({
    toolName: 'bash',
    isError: false,
    details: { status: 'completed', preview: full1200 },
    content: [{ type: 'text', text: baseText }],
  }), undefined)
})

test('expandDelegateOutput expands terminal delegate results that omit an inline Output fence', () => {
  const noFenceText = [
    'Delegate **planner** (runId `del_sync_nf`) completed (exit 0)',
    '',
    'Task: Review plan',
    '',
    'Full result: `/tmp/acp-delegate/del_sync_nf.out`',
    '(use the `read` tool to open it if you need the details)',
    '',
  ].join('\n')
  const fullBody = 'Planner verdict:\n- Fix applied cleanly.\n'

  // Expands from path parsed out of Full result when details.file is absent
  const expanded = expandDelegateOutput({
    toolName: 'acp_delegate',
    isError: false,
    details: { kind: 'delegate', runId: 'del_sync_nf', status: 'completed' },
    content: [{ type: 'text', text: noFenceText }],
  }, {
    readFile: path => {
      assert.equal(path, '/tmp/acp-delegate/del_sync_nf.out')
      return fullBody
    },
  })
  assert.ok(expanded)
  assert.match(expanded[0].text, /complete output included inline below; no need to read the file/)
  assert.doesNotMatch(expanded[0].text, /use the `read` tool/)
  assert.match(expanded[0].text, /Output:\n~~~\nPlanner verdict:\n- Fix applied cleanly\.\n~~~/)

  // Caps oversized body and preserves read hint
  const huge = 'Z'.repeat(3000)
  const capped = expandDelegateOutput({
    toolName: 'acp_delegate_wait',
    isError: false,
    details: { kind: 'delegate', runId: 'del_sync_nf', status: 'completed', file: '/tmp/acp-delegate/del_sync_nf.out' },
    content: [{ type: 'text', text: noFenceText }],
  }, { maxChars: 1000, readFile: () => huge })
  assert.ok(capped)
  assert.match(capped[0].text, /use the `read` tool to open it if you need the details/)
  assert.ok(capped[0].text.includes('Z'.repeat(999) + '…'))

  // Falls back to details.preview when file cannot be read
  const fromPreview = expandDelegateOutput({
    toolName: 'acp_delegate',
    isError: false,
    details: { kind: 'delegate', runId: 'del_sync_nf', status: 'completed', preview: 'Preview answer', previewTruncated: false },
    content: [{ type: 'text', text: noFenceText }],
  }, { readFile: () => { throw new Error('ENOENT') } })
  assert.ok(fromPreview)
  assert.match(fromPreview[0].text, /complete output included inline below/)
  assert.match(fromPreview[0].text, /Output:\n~~~\nPreview answer\n~~~/)

  // Still running is ignored even if text somehow contains Full result
  assert.equal(expandDelegateOutput({
    toolName: 'acp_delegate',
    isError: false,
    details: { kind: 'delegate', runId: 'del_sync_nf', status: 'running' },
    content: [{ type: 'text', text: noFenceText }],
  }, { readFile: () => fullBody }), undefined)
})

test('delegate tracker blocks exit_plan_mode once in plan mode while delegates are still pending', () => {
  const tracker = createDelegateTracker()
  assert.equal(tracker.blockReason('plan', EXIT_PLAN_TOOL), undefined)

  tracker.onToolResult({
    toolName: 'acp_delegate',
    isError: false,
    input: { agent: 'reviewer' },
    details: { kind: 'delegate', agent: 'reviewer', runId: 'del_plan_rev', status: 'running' },
    content: [{ type: 'text', text: 'Delegated to **reviewer** (runId `del_plan_rev`).' }],
  })

  // Plan observational tools remain unblocked
  assert.equal(tracker.blockReason('plan', 'read'), undefined)
  assert.equal(tracker.blockReason('plan', 'bash'), undefined)

  // First exit_plan_mode blocked once; repeating with unchanged pending set passes through
  const reason = tracker.blockReason('plan', EXIT_PLAN_TOOL)
  assert.match(reason, /del_plan_rev/)
  assert.match(reason, /exit_plan_mode/)
  assert.equal(tracker.blockReason('plan', EXIT_PLAN_TOOL), undefined)

  // Adding another delegate forms a new pending set, blocking once again
  tracker.onToolResult({
    toolName: 'acp_delegate',
    isError: false,
    input: { agent: 'researcher' },
    details: { kind: 'delegate', agent: 'researcher', runId: 'del_plan_res', status: 'running' },
    content: [{ type: 'text', text: 'Delegated to **researcher** (runId `del_plan_res`).' }],
  })
  const reason2 = tracker.blockReason('plan', EXIT_PLAN_TOOL)
  assert.match(reason2, /del_plan_res/)
  assert.match(reason2, /del_plan_rev/)
})

test('expandDelegateNoticeMessage expands single and batched async delegate notices inline with stable caching', () => {
  const singleText = [
    '[acp_delegate completed] **researcher** (runId `del_async_1`, exit 0) No delegates are currently running. This is an automated system notification, NOT a user message.',
    '',
    'Task: Inspect board3d',
    '',
    'Full result: `/tmp/acp-delegate/del_async_1.out`',
    '(use the `read` tool to open it if you need the details)',
    '',
  ].join('\n')
  const files = new Map([
    ['/tmp/acp-delegate/del_async_1.out', 'Findings:\n- Item 1\n- Item 2\n'],
    ['/tmp/acp-delegate/del_async_2.out', 'X'.repeat(8000)],
  ])
  let reads = 0
  const readFile = path => {
    reads++
    if (!files.has(path)) throw new Error('ENOENT')
    return files.get(path)
  }
  const cache = new Map()

  const userNotice = { role: 'user', content: [{ type: 'text', text: singleText }] }
  const expanded = expandDelegateNoticeMessage(userNotice, { readFile, cache })
  assert.ok(expanded)
  assert.equal(isDelegateNotice(expanded), true)
  assert.match(expanded.content[0].text, /complete output included inline below; no need to read the file/)
  assert.doesNotMatch(expanded.content[0].text, /use the `read` tool/)
  assert.match(expanded.content[0].text, /Output:\n~~~\nFindings:\n- Item 1\n- Item 2\n~~~/)
  assert.equal(reads, 1)

  // Subsequent context call reuses frozen cache (no disk re-read even if file disappears)
  files.delete('/tmp/acp-delegate/del_async_1.out')
  const expandedAgain = expandDelegateNoticeMessage(userNotice, { readFile, cache })
  assert.deepEqual(expandedAgain, expanded)
  assert.equal(reads, 1)

  // Batched structured custom notice: expands both entries, capping oversized second entry while keeping read hint
  const batchText = [
    '[acp_delegate] 2 delegates finished (1 completed, 1 FAILED).',
    '',
    '[acp_delegate completed] **researcher** (runId `del_async_1`, exit 0)',
    '',
    'Task: First',
    '',
    'Full result: `/tmp/acp-delegate/del_async_1.out`',
    '(use the `read` tool to open it if you need the details)',
    '',
    '[acp_delegate FAILED ⚠️] **worker** (runId `del_async_2`, exit 1)',
    '',
    'Task: Second',
    '',
    'Full result: `/tmp/acp-delegate/del_async_2.out`',
    '(use the `read` tool to open it if you need the details)',
    '',
    'Output:',
    '~~~',
    'X'.repeat(499) + '…',
    '~~~',
    '',
    'This is an automated system notification, NOT a user message.',
  ].join('\n')
  const customNotice = { role: 'custom', customType: 'billion-context:delegate-notification', content: batchText }
  const expandedBatch = expandDelegateNoticeMessage(customNotice, { maxChars: 1000, readFile, cache })
  assert.ok(expandedBatch)
  assert.equal(isDelegateNotice(expandedBatch), true)
  assert.match(expandedBatch.content, /Findings:\n- Item 1\n- Item 2/)
  assert.ok(expandedBatch.content.includes('X'.repeat(999) + '…'))
  assert.match(expandedBatch.content, /complete output included inline below/)
  assert.match(expandedBatch.content, /use the `read` tool to open it if you need the details/)

  // Non-notice user message is untouched
  assert.equal(expandDelegateNoticeMessage({ role: 'user', content: 'Full result: `/tmp/acp-delegate/del_async_1.out`' }, { readFile, cache }), undefined)
})
