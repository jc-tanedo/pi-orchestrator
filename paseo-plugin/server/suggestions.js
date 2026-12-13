import { execFile } from 'node:child_process'
import { suggestionKeys } from '../shared/suggestions.js'

export { suggestionKeys }

const maxUserChars = 2400
const maxAssistantChars = 3200
const maxSuggestionChars = 280
const piSystemPrompt = 'Generate exactly one concise, useful next user prompt based only on the supplied user request and assistant reply. Do not answer the request. Return only the prompt text, with no quotes or explanation.'
const piTimeoutMs = 18_000

export function extractTurnConversation(items) {
  let userIndex = -1
  for (let index = 0; index < items.length; index++) {
    if (items[index]?.type === 'user_message' && typeof items[index].text === 'string') userIndex = index
  }
  if (userIndex < 0) return { user: '', assistant: '' }

  const user = items[userIndex].text
  const assistant = items.slice(userIndex + 1)
    .filter(item => item?.type === 'assistant_message' && typeof item.text === 'string')
    .map(item => item.text)
  return {
    user: user.slice(-maxUserChars),
    assistant: assistant.join('\n').slice(-maxAssistantChars),
  }
}

export function buildSuggestionPrompt(conversation) {
  return [
    'Suggest one short follow-up prompt the user could send next.',
    'Base it only on this exchange. Prefer a concrete verification, clarification, or natural continuation.',
    'Return only one concise follow-up prompt.',
    '',
    'User request:',
    conversation.user,
    '',
    'Assistant reply:',
    conversation.assistant,
  ].join('\n')
}

export function normalizeSuggestion(text) {
  if (typeof text !== 'string') return ''
  const normalized = text.trim().replace(/^```(?:text)?\s*/i, '').replace(/\s*```$/, '').trim()
    .replace(/^(?:suggested prompt:\s*)/i, '').replace(/^['"`]|['"`]$/g, '').replace(/\s+/g, ' ')
  if (!normalized) return ''
  return normalized.length <= maxSuggestionChars ? normalized : normalized.slice(0, maxSuggestionChars).trimEnd()
}

export function parseSuggestionModel(value) {
  if (typeof value !== 'string' || value.length > 256 || !value.startsWith('pi/')) return null
  const selectedId = value.slice(3)
  const separator = selectedId.indexOf('/')
  if (separator <= 0 || separator === selectedId.length - 1) return null
  const provider = selectedId.slice(0, separator)
  const model = selectedId.slice(separator + 1)
  if (
    provider === 'orchestrator' ||
    !/^[A-Za-z0-9_-]+$/.test(provider) ||
    model.length > 192 ||
    model.trim() !== model ||
    /[\u0000-\u001f\u007f]/.test(model)
  ) return null
  return { provider, model }
}

export function runPiSuggestion(selection, prompt, { runExec = execFile, signal } = {}) {
  return new Promise((resolve, reject) => {
    let settled = false
    const finish = (error, stdout = '') => {
      if (settled) return
      settled = true
      if (error) reject(error)
      else resolve(normalizeSuggestion(stdout))
    }
    const child = runExec('pi', [
      '--no-session',
      '--no-tools',
      '--no-extensions',
      '--no-mcp',
      '--no-skills',
      '--no-context-files',
      '--no-prompt-templates',
      '--no-themes',
      '--system-prompt', piSystemPrompt,
      '--provider', selection.provider,
      '--model', selection.model,
      '--thinking', 'low',
      '--print',
    ], { cwd: '/', timeout: piTimeoutMs, maxBuffer: 16_384, encoding: 'utf8', signal }, (error, stdout) => {
      finish(error, stdout)
    })
    if (!child.stdin) {
      child.kill()
      finish(new Error('Pi process stdin is unavailable'))
      return
    }
    child.stdin.on('error', error => finish(error))
    child.stdin.end(prompt)
  })
}

function settingsMatch(metadata, selectedModel) {
  return metadata?.[suggestionKeys.enabled] === true && metadata?.[suggestionKeys.model] === selectedModel
}

function isOrchestratorAgent(agent) {
  return agent?.provider === 'pi' && typeof agent.model === 'string' && agent.model.startsWith('orchestrator/')
}

export async function handleSuggestionTurn(event, paseo, { runModel = runPiSuggestion, signal } = {}) {
  const { agent, turnId, outcome } = event
  if (outcome?.kind !== 'completed' || !turnId || agent.background || agent.provider !== 'pi' || !agent.workspaceId) return
  const selectedModel = agent.metadata?.[suggestionKeys.model]
  if (!settingsMatch(agent.metadata, selectedModel)) return
  const selection = parseSuggestionModel(selectedModel)
  if (!selection) return

  const parent = paseo.agents.ref(agent.id)
  const initial = await parent.refresh()
  if (!initial?.agent || !isOrchestratorAgent(initial.agent) || !settingsMatch(initial.agent.metadata, selectedModel)) return

  const page = await parent.timeline.refetch({ direction: 'tail', limit: 1, wholeTurns: true })
  const turn = page.entries.filter(entry => entry.turnId === turnId).map(entry => entry.item)
  const conversation = extractTurnConversation(turn)
  if (!conversation.user || !conversation.assistant) return

  const suggestion = normalizeSuggestion(await runModel(selection, buildSuggestionPrompt(conversation), { signal }))
  if (!suggestion) return

  const latest = await parent.timeline.refetch({ direction: 'tail', limit: 1, wholeTurns: true })
  if (!latest.entries.some(entry => entry.turnId === turnId)) return
  const current = await parent.refresh()
  if (!current?.agent || !isOrchestratorAgent(current.agent) || !settingsMatch(current.agent.metadata, selectedModel)) return
  await parent.setMetadata({ [suggestionKeys.suggestion]: suggestion })
}
