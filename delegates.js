import { COMMAND_TOOLS, EDIT_TOOLS, REVIEW_TOOL, isDelegateNotice } from './router.js'

const TERMINAL_STATUSES = new Set(['completed', 'failed', 'cancelled'])
const PENDING_STATUSES = new Set(['running', 'queued'])
const RUN_ID_RE = /\brunId `(del_[\w-]+)`/g
const RECOVERY_RUN_RE = /Delegate \*\*[^*]+\*\* \(runId `(del_[\w-]+)`\) (?:completed|FAILED|cancelled)/g

function extractText(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content.filter(part => part?.type === 'text' && typeof part.text === 'string').map(part => part.text).join('\n')
}

function isGatedByReviewer(toolName) {
  // Gate the actual nested actions so codemode can still collect reviewer results.
  return EDIT_TOOLS.has(toolName) || COMMAND_TOOLS.has(toolName)
}

export function createDelegateTracker() {
  const pending = new Map()
  let warnedReviewKey = null
  let warnedGateKey = null

  function clearRecoveryRuns(text) {
    for (const match of text.matchAll(RECOVERY_RUN_RE)) pending.delete(match[1])
  }

  function remove(runId) {
    if (!runId) return
    pending.delete(runId)
  }

  return {
    pendingCount() {
      return pending.size
    },
    reset() {
      pending.clear()
      warnedReviewKey = null
      warnedGateKey = null
    },
    onToolResult(event) {
      if (!event || event.isError) return
      const text = extractText(event.content)
      if (event.toolName === 'acp_delegate') {
        clearRecoveryRuns(text)
        const details = event.details ?? {}
        const status = details.status
        if (TERMINAL_STATUSES.has(status)) {
          remove(details.runId)
          return
        }
        const runId = details.runId ?? text.match(/\brunId `(del_[\w-]+)`/)?.[1]
        if (!runId) return
        if (status && !PENDING_STATUSES.has(status)) return
        if (!status && /\b(?:completed|failed|cancelled)\b/i.test(text)) return
        const agent = details.agent ?? event.input?.agent ?? 'delegate'
        pending.set(runId, { agent })
        return
      }
      if (event.toolName === 'acp_delegate_wait') {
        clearRecoveryRuns(text)
        const details = event.details ?? {}
        const runId = details.runId ?? event.input?.runId
        if (TERMINAL_STATUSES.has(details.status) || /No delegate run with runId/i.test(text)) {
          remove(runId)
        }
        return
      }
      if (event.toolName === 'acp_delegate_cancel') {
        clearRecoveryRuns(text)
        remove(event.details?.runId ?? event.input?.runId)
        return
      }
      if (event.toolName === 'read' && pending.size > 0) {
        const path = event.input?.path
        if (typeof path === 'string') {
          for (const runId of [...pending.keys()]) {
            if (path.endsWith(`/${runId}.out`) || path === `${runId}.out`) pending.delete(runId)
          }
        }
      }
    },
    onMessage(message) {
      if (!message || pending.size === 0 || !isDelegateNotice(message)) return
      const runs = message.details?.runs
      if (Array.isArray(runs)) {
        for (const run of runs) {
          if (run?.runId && (!run.status || TERMINAL_STATUSES.has(run.status))) pending.delete(run.runId)
        }
      }
      const text = extractText(message.content)
      for (const match of text.matchAll(RUN_ID_RE)) pending.delete(match[1])
    },
    blockReason(phase, toolName) {
      if (phase !== 'execute' || pending.size === 0) return undefined
      if (toolName === REVIEW_TOOL) {
        const ids = [...pending.keys()].sort()
        const key = ids.join(',')
        if (key === warnedReviewKey) return undefined
        warnedReviewKey = key
        return `Pending background delegate(s) still running (${ids.join(', ')}). Call acp_delegate_wait or acp_delegate_cancel first, or call ${REVIEW_TOOL} again to escalate anyway.`
      }
      if (isGatedByReviewer(toolName)) {
        const reviewerIds = [...pending.entries()]
          .filter(([, info]) => info.agent === 'reviewer')
          .map(([id]) => id)
          .sort()
        if (reviewerIds.length === 0) return undefined
        const key = reviewerIds.join(',')
        if (key === warnedGateKey) return undefined
        warnedGateKey = key
        return `Pre-gate reviewer delegate(s) still running (${reviewerIds.join(', ')}). Wait for the review to finish with acp_delegate_wait (e.g. timeout: 180000) or cancel with acp_delegate_cancel before running ${toolName}; repeat the call to proceed anyway.`
      }
      return undefined
    },
  }
}
