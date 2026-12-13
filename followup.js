const maxUserChars = 1200
const maxAssistantChars = 2400
const maxSuggestionChars = 240

function textContent(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content.filter(item => item?.type === 'text').map(item => item.text).filter(Boolean).join('\n')
}

export function isSuggestionGenerationCurrent({ revision, currentRevision, aborted, enabled, modelSelected }) {
  return revision === currentRevision && !aborted && enabled && modelSelected
}

export function isSuccessfulFinalTurn(aborted, messages) {
  return !aborted && messages?.findLast(message => message.role === 'assistant')?.stopReason === 'stop'
}

export function extractFollowupSource(messages) {
  const userIndex = messages.findLastIndex(message => message.role === 'user')
  if (userIndex < 0) return { user: '', assistant: '' }
  const user = textContent(messages[userIndex].content).slice(-maxUserChars)
  const assistant = messages.slice(userIndex + 1)
    .filter(message => message.role === 'assistant')
    .map(message => textContent(message.content))
    .filter(Boolean)
    .join('\n')
    .slice(-maxAssistantChars)
  return { user, assistant }
}

export function normalizeSuggestion(text) {
  if (typeof text !== 'string') return ''
  const safeText = text.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '').replace(/[\u0000-\u0009\u000b-\u001f\u007f-\u009f]/g, '')
  const firstLine = safeText.trim().replace(/^```[^\n]*\n?/, '').split('\n', 1)[0].trim()
  const suggestion = firstLine.replace(/^suggestion\s*:\s*/i, '').replace(/^(["'`])(.*)\1$/, '$2').trim()
  return suggestion.slice(0, maxSuggestionChars)
}

export function suggestionModels(models) {
  return models.filter(model => model.provider !== 'orchestrator' && model.api !== 'pi-virtual')
}

export function canAcceptSuggestion({ visible, focused, suggestion, renderedRevision, currentRevision }) {
  return visible && focused && Boolean(suggestion) && renderedRevision === currentRevision
}

export function editorFactoryNeedsWrapping(currentFactory, followupFactory) {
  return !followupFactory || currentFactory !== followupFactory
}

export function proxyEditorComponent(base, overrides, setBaseProperty) {
  return new Proxy(overrides, {
    get(target, property, receiver) {
      if (Reflect.has(target, property)) return Reflect.get(target, property, receiver)
      const value = base[property]
      return typeof value === 'function' ? value.bind(base) : value
    },
    set(target, property, value, receiver) {
      if (Reflect.has(target, property)) return Reflect.set(target, property, value, receiver)
      if (setBaseProperty?.(property, value)) return true
      base[property] = value
      return true
    },
    has(target, property) {
      return Reflect.has(target, property) || Reflect.has(base, property)
    },
  })
}

export function acceptSuggestion(editor, suggestion) {
  if (!suggestion || editor.getText() !== '') return false
  editor.setText(suggestion)
  editor.invalidate()
  return true
}

export function insertGhostText(line, { marker, cursor, suggestion, width, visibleWidth, truncateToWidth, style }) {
  const markerIndex = line.indexOf(marker)
  if (markerIndex < 0) return line
  const cursorStart = markerIndex + marker.length
  const cursorIndex = line.indexOf(cursor, cursorStart)
  if (cursorIndex < 0) return line

  const prefix = line.slice(0, cursorIndex + cursor.length)
  const remaining = Math.max(0, width - visibleWidth(prefix))
  if (remaining === 0) return line
  const clipped = truncateToWidth(suggestion, remaining, '')
  if (!clipped) return line
  const ghost = style(clipped)
  return prefix + ghost + ' '.repeat(Math.max(0, remaining - visibleWidth(ghost)))
}
