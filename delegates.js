import { readFileSync } from 'node:fs'
import { COMMAND_TOOLS, EDIT_TOOLS, EXIT_PLAN_TOOL, REVIEW_TOOL, isDelegateNotice } from './router.js'

export const DEFAULT_DELEGATE_OUTPUT_CHARS = 6000
const TERMINAL_STATUSES = new Set(['completed', 'failed', 'cancelled'])
const PENDING_STATUSES = new Set(['running', 'queued'])
const RUN_ID_RE = /\brunId `(del_[\w-]+)`/g
const RECOVERY_RUN_RE = /Delegate \*\*[^*]+\*\* \(runId `(del_[\w-]+)`\) (?:completed|FAILED|cancelled)/g
const READ_HINT = '(use the `read` tool to open it if you need the details)'
const INLINE_COMPLETE_HINT = '(complete output included inline below; no need to read the file)'
const OUTPUT_MARKER = '\nOutput:\n~~~\n'
const OUTPUT_CLOSE = '\n~~~'
const RESULT_HINT_RE = /Full result: `([^\n`]+)`\n\(use the `read` tool to open it if you need the details\)/
const NOTICE_RESULT_RE = /Full result: `([^\n`]+)`\n\(use the `read` tool to open it if you need the details\)(\n\nOutput:\n~~~\n([\s\S]*?)\n~~~)?/g

function safeFence(body) {
  let maxRun = 0
  for (const match of body.matchAll(/~+/g)) {
    if (match[0].length > maxRun) maxRun = match[0].length
  }
  return '~'.repeat(Math.max(3, maxRun + 1))
}

function resolveDelegateBody(details, fallbackPath, readFile) {
  const filePath = (typeof details.file === 'string' && details.file) || fallbackPath
  if (filePath) {
    try {
      const raw = readFile(filePath).trimEnd()
      if (raw) return { fullBody: raw, isComplete: true }
    } catch {}
  }
  if (typeof details.preview === 'string') {
    const trimmed = details.preview.trimEnd()
    if (trimmed) return { fullBody: trimmed, isComplete: details.previewTruncated === false }
  }
  return undefined
}

export function expandDelegateOutput(event, { maxChars = DEFAULT_DELEGATE_OUTPUT_CHARS, readFile = p => readFileSync(p, 'utf8') } = {}) {
  if (!event || event.isError) return undefined
  if (event.toolName !== 'acp_delegate_wait' && event.toolName !== 'acp_delegate') return undefined
  if (!Array.isArray(event.content)) return undefined
  const details = event.details ?? {}
  if (details.status && !TERMINAL_STATUSES.has(details.status)) return undefined

  const partIndex = event.content.findIndex(part => part?.type === 'text' && typeof part.text === 'string' && part.text.includes(OUTPUT_MARKER))
  if (partIndex !== -1) {
    const text = event.content[partIndex].text
    const markerIndex = text.lastIndexOf(OUTPUT_MARKER)
    const bodyStart = markerIndex + OUTPUT_MARKER.length
    const closeIndex = text.lastIndexOf(OUTPUT_CLOSE)
    if (closeIndex < bodyStart) return undefined

    const currentBody = text.slice(bodyStart, closeIndex)
    const resolved = resolveDelegateBody(details, text.match(RESULT_HINT_RE)?.[1], readFile)
    if (!resolved || resolved.fullBody.length <= currentBody.length) return undefined

    let replacement = resolved.fullBody
    let completeInline = resolved.isComplete
    if (resolved.fullBody.length > maxChars) {
      replacement = resolved.fullBody.slice(0, Math.max(1, maxChars - 1)).trimEnd() + '…'
      completeInline = false
    }

    let prefix = text.slice(0, markerIndex)
    if (completeInline && prefix.includes(READ_HINT)) {
      prefix = prefix.replace(READ_HINT, INLINE_COMPLETE_HINT)
    }
    const suffix = text.slice(closeIndex + OUTPUT_CLOSE.length)
    const fence = safeFence(replacement)
    const nextText = `${prefix}\nOutput:\n${fence}\n${replacement}\n${fence}${suffix}`
    return event.content.map((part, idx) => (idx === partIndex ? { ...part, text: nextText } : part))
  }

  const hintPartIndex = event.content.findIndex(part => part?.type === 'text' && typeof part.text === 'string' && RESULT_HINT_RE.test(part.text))
  if (hintPartIndex === -1) return undefined
  const text = event.content[hintPartIndex].text
  const match = text.match(RESULT_HINT_RE)
  const resolved = resolveDelegateBody(details, match?.[1], readFile)
  if (!resolved) return undefined

  let replacement = resolved.fullBody
  let completeInline = resolved.isComplete
  if (resolved.fullBody.length > maxChars) {
    replacement = resolved.fullBody.slice(0, Math.max(1, maxChars - 1)).trimEnd() + '…'
    completeInline = false
  }
  const hint = completeInline ? INLINE_COMPLETE_HINT : READ_HINT
  const fence = safeFence(replacement)
  const nextText = text.replace(
    RESULT_HINT_RE,
    `Full result: \`${match[1]}\`\n${hint}\n\nOutput:\n${fence}\n${replacement}\n${fence}`,
  )
  return event.content.map((part, idx) => (idx === hintPartIndex ? { ...part, text: nextText } : part))
}

function readCachedFile(filePath, readFile, cache) {
  if (cache?.has(filePath)) return cache.get(filePath)
  let body = null
  try {
    const raw = readFile(filePath).trimEnd()
    if (raw) body = raw
  } catch {}
  cache?.set(filePath, body)
  return body
}

function expandNoticeText(text, maxChars, readFile, cache) {
  let changed = false
  const next = text.replace(NOTICE_RESULT_RE, (fullMatch, filePath, existingBlock, existingBody) => {
    const body = readCachedFile(filePath, readFile, cache)
    if (!body) return fullMatch
    if (existingBlock && body.length <= (existingBody?.length ?? 0)) return fullMatch
    let replacement = body
    let completeInline = true
    if (body.length > maxChars) {
      replacement = body.slice(0, Math.max(1, maxChars - 1)).trimEnd() + '…'
      completeInline = false
    }
    changed = true
    const hint = completeInline ? INLINE_COMPLETE_HINT : READ_HINT
    const fence = safeFence(replacement)
    return `Full result: \`${filePath}\`\n${hint}\n\nOutput:\n${fence}\n${replacement}\n${fence}`
  })
  return changed ? next : undefined
}

export function expandDelegateNoticeMessage(message, { maxChars = DEFAULT_DELEGATE_OUTPUT_CHARS, readFile = p => readFileSync(p, 'utf8'), cache } = {}) {
  if (!message || !isDelegateNotice(message)) return undefined
  if (typeof message.content === 'string') {
    const nextText = expandNoticeText(message.content, maxChars, readFile, cache)
    return nextText === undefined ? undefined : { ...message, content: nextText }
  }
  if (!Array.isArray(message.content)) return undefined
  let changed = false
  const nextContent = message.content.map(part => {
    if (part?.type !== 'text' || typeof part.text !== 'string') return part
    const nextText = expandNoticeText(part.text, maxChars, readFile, cache)
    if (nextText === undefined) return part
    changed = true
    return { ...part, text: nextText }
  })
  return changed ? { ...message, content: nextContent } : undefined
}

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
  let warnedExitKey = null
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
      warnedExitKey = null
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
      if (pending.size === 0) return undefined
      if (phase === 'plan') {
        if (toolName !== EXIT_PLAN_TOOL) return undefined
        const ids = [...pending.keys()].sort()
        const key = ids.join(',')
        if (key === warnedExitKey) return undefined
        warnedExitKey = key
        return `Pending background delegate(s) still running (${ids.join(', ')}). Wait for them with acp_delegate_wait or cancel with acp_delegate_cancel before calling ${EXIT_PLAN_TOOL}, or repeat ${EXIT_PLAN_TOOL} to hand off anyway.`
      }
      if (phase !== 'execute') return undefined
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
