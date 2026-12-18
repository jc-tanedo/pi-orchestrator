import { createAssistantMessageEventStream, getCurrentSystemPrompt, getCurrentTools } from '@earendil-works/pi-ai'

export default function fakeModels(pi) {
  const script = JSON.parse(process.env.SCRIPT)
  let step = 0

  pi.on('tool_result', async (event, ctx) => {
    if (event.parentToolCallId) return
    const current = script[step - 1]
    if (current?.steer) pi.sendUserMessage(current.steer, { deliverAs: 'steer' })
    if (current?.switchTo && event.toolName === 'bash') {
      await pi.setModel(ctx.modelRegistry.find('orchestrator', current.switchTo))
    }
  })

  pi.registerTool({
    name: 'ctx_execute',
    label: 'Context Execute',
    description: 'Scripted Context Mode execution',
    parameters: { type: 'object', properties: { code: { type: 'string' }, success: { type: 'boolean' }, text: { type: 'string' } } },
    async execute(_id, { success = true, text }) {
      return { content: [{ type: 'text', text: text ?? (success ? 'verified' : 'failed') }], isError: !success }
    },
  })

  const modelIds = [
    'gpt-6.3-astra', 'gpt-6.9-astra', 'gpt-6.10-astra', 'gpt-7.0-astra-preview',
    'gpt-6.2-sol', 'gpt-6.10-sol', 'gpt-7.0-sol-experimental',
    'gpt-6-luna', 'gpt-7-luna-preview',
  ]

  const litellmClaudeIds = process.env.LITELLM_CLAUDE === '1'
    ? [
        'anthropic/claude-fable-5-2',
        'anthropic/claude-opus-5-5',
        'anthropic/claude-opus-4-5-20251101',
        'anthropic/claude-sonnet-5-5',
        'anthropic/claude-haiku-5-5',
        'claude-opus-5',
      ]
    : []

  const registerProvider = (provider = 'litellm', ids = [
    ...modelIds.map(id => 'chatgpt/' + id),
    ...(provider === 'litellm' ? litellmClaudeIds : []),
  ]) => pi.registerProvider(provider, {
    baseUrl: 'https://unused.invalid',
    apiKey: 'fixture',
    api: 'scripted-' + provider,
    models: ids.map(id => ({
      id,
      name: id,
      reasoning: true,
      thinkingLevelMap: { low: 'low', medium: 'medium', high: 'high', xhigh: 'xhigh', max: 'max' },
      input: ['text'],
      contextWindow: 128000,
      maxTokens: 4096,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    })),
    streamSimple(model, context, options) {
      const stream = createAssistantMessageEventStream()
      const stepData = script[step++]
      const actions = Array.isArray(stepData?.calls) ? stepData.calls : stepData?.name ? [stepData] : []
      const text = stepData?.answer ?? JSON.stringify({
        model: model.id,
        effort: options.reasoning,
        tools: getCurrentTools(context.messages)?.map(t => t.name),
        exitPlanPlanDescription: getCurrentTools(context.messages)?.find(t => t.name === 'exit_plan_mode')?.parameters?.properties?.plan?.description,
        reviewToolDescription: getCurrentTools(context.messages)?.find(t => t.name === 'request_plan_review')?.description,
        system: context.systemPrompt || getCurrentSystemPrompt(context.messages),
        user: context.messages
          .filter(m => m.role === 'user')
          .flatMap(m => typeof m.content === 'string' ? [m.content] : m.content.filter(c => c.type === 'text').map(c => c.text)),
      })
      const content = [{ type: 'text', text }, ...actions.map((action, index) => ({
        type: 'toolCall',
        id: 'call_' + step + '_' + index,
        name: action.name,
        arguments: action.args,
      }))]
      const message = {
        role: 'assistant',
        api: model.api,
        provider: model.provider,
        model: model.id,
        content,
        usage: {
          input: 1, output: 1, reasoning: 1, totalTokens: 5, cacheRead: 3, cacheWrite: 0,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        },
        stopReason: actions.length ? 'toolUse' : 'stop',
        timestamp: Date.now(),
      }
      stream.push({ type: 'start', partial: message })
      stream.push({ type: 'done', reason: message.stopReason, message })
      stream.end()
      return stream
    },
  })

  registerProvider()
  if (process.env.EXTRA_PROVIDER) registerProvider('other')
  if (process.env.OPENAI_CODEX === '1') {
    registerProvider('openai-codex', ['gpt-6.3-astra', 'gpt-7.0-astra-preview', 'gpt-6.2-sol', 'gpt-6-luna'])
  }
  if (process.env.ANTHROPIC === '1') {
    registerProvider('anthropic', [
      'claude-fable-5', 'claude-fable-5-2',
      'claude-opus-4-5-20251101', 'claude-opus-5', 'claude-opus-5-5',
      'claude-sonnet-5-5',
      'claude-haiku-4-5-20251001', 'claude-haiku-5-5',
    ])
  }

  pi.registerCommand('test-add-new-model', {
    description: 'Add a newer Astra fixture model',
    async handler() {
      modelIds.push('gpt-6.20-astra')
      registerProvider()
    },
  })

  pi.registerCommand('test-navigate', {
    description: 'Navigate to an entry id in the session tree',
    async handler(args, ctx) {
      await ctx.navigateTree(args.trim())
    },
  })

  pi.registerCommand('test-continue', {
    description: 'Start a continuation without a new user message',
    async handler() {
      pi.sendMessage({ customType: 'test-continue', content: 'Continue.', display: false }, { triggerTurn: true })
    },
  })
}
