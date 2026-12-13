import test from 'node:test'
import assert from 'node:assert/strict'
import {
  acceptSuggestion,
  canAcceptSuggestion,
  editorFactoryNeedsWrapping,
  extractFollowupSource,
  insertGhostText,
  isSuccessfulFinalTurn,
  isSuggestionGenerationCurrent,
  proxyEditorComponent,
  normalizeSuggestion,
  suggestionModels,
} from '../followup.js'

const width = text => [...text.replace(/\x1b\[[0-9;]*m/g, '').replace(/\[[^\]]+\]/g, '')].length
const truncate = (text, max) => [...text].slice(0, max).join('')
const dim = text => `\x1b[2m${text}\x1b[22m`

test('discards suggestions after draft, model, session, or settings changes', () => {
  const current = { revision: 3, currentRevision: 3, aborted: false, enabled: true, modelSelected: true }
  assert.equal(isSuggestionGenerationCurrent(current), true)
  assert.equal(isSuggestionGenerationCurrent({ ...current, revision: 2 }), false)
  assert.equal(isSuggestionGenerationCurrent({ ...current, aborted: true }), false)
  assert.equal(isSuggestionGenerationCurrent({ ...current, enabled: false }), false)
  assert.equal(isSuggestionGenerationCurrent({ ...current, modelSelected: false }), false)
})

test('generates only after a non-aborted final assistant stop', () => {
  assert.equal(isSuccessfulFinalTurn(false, [{ role: 'assistant', stopReason: 'stop' }]), true)
  assert.equal(isSuccessfulFinalTurn(true, [{ role: 'assistant', stopReason: 'stop' }]), false)
  assert.equal(isSuccessfulFinalTurn(false, [{ role: 'assistant', stopReason: 'toolUse' }]), false)
})

test('extracts only the latest request and visible assistant text after it', () => {
  const source = extractFollowupSource([
    { role: 'user', content: 'Earlier request' },
    { role: 'assistant', content: [{ type: 'text', text: 'Earlier answer' }] },
    { role: 'user', content: [{ type: 'text', text: 'Latest request' }, { type: 'image', data: 'ignored' }] },
    { role: 'assistant', content: [
      { type: 'reasoning', text: 'private reasoning' },
      { type: 'toolCall', name: 'read', arguments: {} },
      { type: 'text', text: 'Visible answer' },
    ] },
    { role: 'toolResult', content: [{ type: 'text', text: 'tool output' }] },
  ])
  assert.deepEqual(source, { user: 'Latest request', assistant: 'Visible answer' })
})

test('bounds source text and normalizes one short suggestion', () => {
  const source = extractFollowupSource([
    { role: 'user', content: 'u'.repeat(5000) },
    { role: 'assistant', content: [{ type: 'text', text: 'a'.repeat(5000) }] },
  ])
  assert.ok(source.user.length <= 1200)
  assert.ok(source.assistant.length <= 2400)
  assert.equal(normalizeSuggestion('  "What should we verify next?"\nSecond line'), 'What should we verify next?')
  assert.equal(normalizeSuggestion('   '), '')
  assert.equal(normalizeSuggestion('Safe\x1b[31mred\x1b[0m'), 'Safered')
  assert.equal(normalizeSuggestion('Safe\r\x07text'), 'Safetext')
  assert.equal(normalizeSuggestion('Safe\ttext').includes('\t'), false)
})

test('offers only direct models, excluding virtual orchestrators', () => {
  const direct = { provider: 'litellm', id: 'chatgpt/gpt-6-luna', api: 'openai-responses' }
  assert.deepEqual(suggestionModels([
    direct,
    { provider: 'orchestrator', id: 'astra-luna', api: 'pi-virtual' },
    { provider: 'other', id: 'virtual', api: 'pi-virtual' },
  ]), [direct])
})

test('acceptance is available only while a focused suggestion was rendered', () => {
  assert.equal(canAcceptSuggestion({ visible: false, focused: true, suggestion: 'next?' }), false)
  assert.equal(canAcceptSuggestion({ visible: true, focused: false, suggestion: 'next?' }), false)
  assert.equal(canAcceptSuggestion({ visible: true, focused: true, suggestion: '' }), false)
  assert.equal(canAcceptSuggestion({ visible: true, focused: true, suggestion: 'next?', renderedRevision: 2, currentRevision: 3 }), false)
  assert.equal(canAcceptSuggestion({ visible: true, focused: true, suggestion: 'next?', renderedRevision: 3, currentRevision: 3 }), true)
})

test('accepts into an empty draft only and never sends', () => {
  const editor = { text: '', sent: false, getText() { return this.text }, setText(text) { this.text = text }, invalidate() {} }
  assert.equal(acceptSuggestion(editor, 'What next?'), true)
  assert.equal(editor.text, 'What next?')
  assert.equal(editor.sent, false)

  editor.text = 'keep this'
  assert.equal(acceptSuggestion(editor, 'Do not replace'), false)
  assert.equal(editor.text, 'keep this')
})

test('wraps the default editor factory once and detects replacement editors', () => {
  const ownFactory = () => {}
  assert.equal(editorFactoryNeedsWrapping(undefined, undefined), true)
  assert.equal(editorFactoryNeedsWrapping(ownFactory, ownFactory), false)
  assert.equal(editorFactoryNeedsWrapping(() => {}, ownFactory), true)
})

test('editor proxy forwards focus and app shortcut property checks', () => {
  const base = { focused: false, actionHandlers: new Map(), getText() { return '' } }
  const wrapped = proxyEditorComponent(base, { render() { return [] } })
  assert.equal('focused' in wrapped, true)
  assert.equal('actionHandlers' in wrapped, true)
  wrapped.focused = true
  assert.equal(base.focused, true)
})

test('does not claim an invisible suggestion when there is no room after the cursor', () => {
  const line = '  [marker][cursor]  '
  assert.equal(insertGhostText(line, {
    marker: '[marker]', cursor: '[cursor]', suggestion: 'next?', width: 2,
    visibleWidth: width, truncateToWidth: truncate, style: text => text,
  }), line)
})

test('renders ghost text after the cursor and clips it to the editor width', () => {
  const line = '  [marker][cursor]                '
  assert.equal(insertGhostText(line, {
    marker: '[marker]', cursor: '[cursor]', suggestion: 'What next?', width: 20,
    visibleWidth: width, truncateToWidth: truncate, style: dim,
  }), `  [marker][cursor]${dim('What next?')}        `)

  assert.equal(insertGhostText(line, {
    marker: '[marker]', cursor: '[cursor]', suggestion: 'A long follow-up', width: 12,
    visibleWidth: width, truncateToWidth: truncate, style: text => text,
  }), '  [marker][cursor]A long fol')
})
