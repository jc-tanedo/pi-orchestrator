import { createAssistantMessageEventStream, getCurrentSystemPrompt, getCurrentTools } from '@earendil-works/pi-ai'

export default function fakeModels(pi) {
  const script = JSON.parse(process.env.SCRIPT)
  pi.on('tool_result', async (event, ctx) => {
    const target = script[step - 1]?.switchTo
    if (target && event.toolName === 'bash') {
      await pi.setModel(ctx.modelRegistry.find('orchestrator', target))
    }
  })
  pi.registerTool({
    name: 'ctx_execute', label: 'Context Execute', description: 'Scripted Context Mode execution',
    parameters: { type: 'object', properties: { code: { type: 'string' }, success: { type: 'boolean' }, stale: { type: 'boolean' },
      background: { type: 'boolean' }, softFail: { type: 'boolean' }, timedOut: { type: 'boolean' },
      exitCode: { type: 'number' }, noDetails: { type: 'boolean' } } },
    async execute(_id, { success = true, stale = false, background = false, softFail = false, timedOut = false,
      exitCode = success ? 0 : 1, noDetails = false }) {
      const text = background ? 'process backgrounded after timeout — still running'
        : timedOut ? 'timed out after 10ms — partial output shown above'
          : softFail ? 'Exit code: 1' : success ? 'verified' : 'command failed'
      return { content: [{ type: 'text', text }], isError: !success && !softFail,
        details: noDetails ? {} : { exitCode, staleChecks: stale } }
    },
  })
  pi.registerTool({
    name: 'ctx_batch_execute', label: 'Context Mode', description: 'Scripted Context Mode',
    parameters: { type: 'object', properties: {} },
    promptGuidelines: ['Use ctx_batch_execute for multiple related commands.'],
    async execute(_id, { queries }) {
      const text = queries?.includes('large') ? 'x'.repeat(50000) : 'fixture ran'
      return { content: [{ type: 'text', text }] }
    },
  })
  let step = 0
  const sessionLabels = new Map()
  const modelIds = [
    'gpt-6.3-astra', 'gpt-6.9-astra', 'gpt-6.10-astra', 'gpt-7.0-astra-preview',
    'gpt-6.2-sol', 'gpt-6.10-sol', 'gpt-7.0-sol-experimental',
    'gpt-6-luna', 'gpt-7-luna-preview',
  ]
  const registerProvider = (provider = 'litellm') => pi.registerProvider(provider, {
    baseUrl: 'https://unused.invalid',
    apiKey: 'fixture',
    api: 'scripted-' + provider,
    models: modelIds.map(id => ({
      id: 'chatgpt/' + id, name: id, reasoning: true,
      thinkingLevelMap: { low: 'low', medium: 'medium', high: 'high', xhigh: 'xhigh', max: 'max' }, input: ['text'],
      contextWindow: 128000, maxTokens: 4096,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    })),
    streamSimple(model, context, options) {
      const stream = createAssistantMessageEventStream()
      const stepData = script[step++]
      const action = stepData?.name ? stepData : null
      const sessionLabel = options.sessionId
        ? sessionLabels.get(options.sessionId) ?? `session-${sessionLabels.size + 1}`
        : null
      if (options.sessionId && !sessionLabels.has(options.sessionId)) sessionLabels.set(options.sessionId, sessionLabel)
      const previousAssistant = [...context.messages].reverse().find(message => message.role === 'assistant')
      let previousSessionLabel = null
      try {
        previousSessionLabel = JSON.parse(previousAssistant.content.find(item => item.type === 'text')?.text ?? 'null').sessionLabel ?? null
      } catch {}
      const read = context.messages.find(m => m.role === 'toolResult' && m.toolName === 'read')?.content[0]?.text
      const transfers = context.messages.filter(m => m.role === 'assistant')
        .flatMap(m => m.content.filter(c => c.type === 'toolCall' && c.name === 'orchestrator_handoff'))
      const text = stepData?.answer ?? JSON.stringify({
        planSize: transfers[0]?.arguments.report?.length,
        completedEvidence: transfers.find(c => c.arguments.complete)?.arguments.evidence,
        readSize: read?.length,
        trimmed: read?.includes('omitted from older inspection'),
        sessionLabel,
        previousSessionLabel,
        effort: options.reasoning,
        evidence: previousAssistant?.content.find(c => c.type === 'toolCall')?.arguments?.evidence,
        model: model.id,
        user: context.messages.filter(message => message.role === 'user').flatMap(message => typeof message.content === 'string' ? [message.content] : message.content.filter(item => item.type === 'text').map(item => item.text)),
        tools: getCurrentTools(context.messages)?.map(t => t.name),
        system: context.systemPrompt || getCurrentSystemPrompt(context.messages),
      })
      const content = [{ type: 'text', text }]
      if (action) content.push({ type: 'toolCall', id: 'call_' + step, name: action.name, arguments: action.args })
      const message = {
        role: 'assistant', api: model.api, provider: model.provider, model: model.id, content,
        usage: { input: 1, output: 1, reasoning: 1, totalTokens: 5, cacheRead: 3, cacheWrite: 0,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
        stopReason: action ? 'toolUse' : 'stop', timestamp: Date.now(),
      }
      stream.push({ type: 'start', partial: message })
      stream.push({ type: 'done', reason: message.stopReason, message })
      stream.end()
      return stream
    },
  })

  registerProvider()
  if (process.env.EXTRA_PROVIDER) registerProvider('other')
  pi.registerCommand('test-enable-acp', {
    async handler() { pi.registerCommand('acp', { async handler() {} }) },
  })
  pi.registerCommand('test-add-new-model', {
    description: 'Add a newer Astra fixture model',
    async handler() {
      modelIds.push('gpt-6.20-astra')
      registerProvider()
    },
  })
}
