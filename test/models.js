import { createAssistantMessageEventStream, getCurrentTools } from '@earendil-works/pi-ai'

export default function fakeModels(pi) {
  const script = JSON.parse(process.env.SCRIPT)
  let step = 0
  pi.registerProvider('litellm', {
    baseUrl: 'https://unused.invalid',
    apiKey: 'fixture',
    api: 'scripted',
    models: ['gpt-6.3-astra', 'gpt-6.2-sol', 'gpt-6-luna'].map(id => ({
      id: 'chatgpt/' + id, name: id, reasoning: true, input: ['text'],
      contextWindow: 128000, maxTokens: 4096,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    })),
    streamSimple(model, context, options) {
      const stream = createAssistantMessageEventStream()
      const action = script[step++]
      const text = JSON.stringify({ effort: options.reasoning, tools: getCurrentTools(context.messages)?.map(t => t.name) })
      const content = [{ type: 'text', text }]
      if (action) content.push({ type: 'toolCall', id: 'call_' + step, name: action.name, arguments: action.args })
      const message = {
        role: 'assistant', api: model.api, provider: model.provider, model: model.id, content,
        usage: { input: 1, output: 1, totalTokens: 2, cacheRead: 0, cacheWrite: 0,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
        stopReason: action ? 'toolUse' : 'stop', timestamp: Date.now(),
      }
      stream.push({ type: 'start', partial: message })
      stream.push({ type: 'done', reason: message.stopReason, message })
      stream.end()
      return stream
    },
  })
}
