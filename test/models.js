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
    parameters: { type: 'object', properties: { code: { type: 'string' }, success: { type: 'boolean' }, text: { type: 'string' }, timeoutMs: { type: 'number' } } },
    async execute(_id, { code, success = true, text, timeoutMs }) {
      if (code === 'report-timeout') return { content: [{ type: 'text', text: String(timeoutMs) }] }
      return { content: [{ type: 'text', text: text ?? (success ? 'verified' : 'failed') }], isError: !success }
    },
  })

  if (process.env.CONTEXT_SEARCH === '1') {
    pi.registerTool({
      name: 'ctx_search',
      label: 'Context Search',
      description: 'Scripted Context Mode search',
      parameters: { type: 'object', properties: { queries: { type: 'array', items: { type: 'string' } } } },
      async execute() {
        return { content: [{ type: 'text', text: 'matched summary' }] }
      },
    })
  }

  pi.registerTool({
    name: 'tool_search',
    label: 'Tool Search',
    description: 'Scripted MCP tool search',
    parameters: { type: 'object', properties: { query: { type: 'string' } } },
    async execute() {
      return { content: [{ type: 'text', text: 'found tools' }] }
    },
  })

  if (process.env.DELEGATE_TOOLS === '1') {
    pi.on('session_start', () => {
      let delegateSeq = 0
      pi.registerTool({
        name: 'acp_delegate',
        label: 'ACP Delegate',
        description: 'Scripted background delegate',
        parameters: {
          type: 'object',
          properties: {
            agent: { type: 'string' },
            task: { type: 'string' },
            async: { type: 'boolean' },
            runId: { type: 'string' },
          },
        },
        async execute(_id, { agent = 'reviewer', task = '', async: isAsync = true, runId }) {
          const id = runId ?? `del_mock_${++delegateSeq}`
          const status = isAsync ? 'running' : 'completed'
          return {
            content: [{ type: 'text', text: `Delegated to **${agent}** (runId \`${id}\`).\nStatus: ${status}.` }],
            details: { kind: 'delegate', agent, runId: id, task, status },
          }
        },
      })
      pi.registerTool({
        name: 'acp_delegate_wait',
        label: 'ACP Delegate Wait',
        description: 'Scripted delegate wait',
        parameters: {
          type: 'object',
          properties: {
            runId: { type: 'string' },
            timeout: { type: 'number' },
            status: { type: 'string' },
            text: { type: 'string' },
            file: { type: 'string' },
            preview: { type: 'string' },
            previewTruncated: { type: 'boolean' },
          },
        },
        async execute(_id, { runId, status = 'completed', text, file, preview, previewTruncated }) {
          const details = { kind: 'delegate', runId, status }
          if (file !== undefined) details.file = file
          if (preview !== undefined) details.preview = preview
          if (previewTruncated !== undefined) details.previewTruncated = previewTruncated
          return {
            content: [{ type: 'text', text: text ?? (status === 'running' ? `Wait timed out — delegate \`${runId}\` is still running.` : `Delegate \`${runId}\` ${status}.`) }],
            details,
          }
        },
      })
      pi.registerTool({
        name: 'acp_delegate_cancel',
        label: 'ACP Delegate Cancel',
        description: 'Scripted delegate cancel',
        parameters: { type: 'object', properties: { runId: { type: 'string' } } },
        async execute(_id, { runId }) {
          return {
            content: [{ type: 'text', text: `Cancelled delegate \`${runId}\`.` }],
            details: { kind: 'delegate', runId, status: 'cancelled' },
          }
        },
      })
    })
  }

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

  const priced = process.env.MODEL_COSTS === '1'
  const costFor = id => {
    if (!priced) return { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }
    if (id.includes('astra')) return { input: 10, output: 30, cacheRead: 1, cacheWrite: 12.5 }
    if (id.includes('luna')) return { input: 0.5, output: 1.5, cacheRead: 0.05, cacheWrite: 0.625 }
    return { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 }
  }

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
      contextWindow: id.includes('sol') ? 500000 : 272000,
      maxTokens: id.includes('luna') ? 64000 : 128000,
      cost: costFor(id),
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
        assistantThinking: context.messages
          .filter(m => m.role === 'assistant')
          .flatMap(m => Array.isArray(m.content) ? m.content.filter(c => c.type === 'thinking').map(c => c.thinking) : []),
      })
      const content = [
        ...(stepData?.thinking ? [{ type: 'thinking', thinking: stepData.thinking }] : []),
        { type: 'text', text },
        ...actions.map((action, index) => ({
          type: 'toolCall',
          id: 'call_' + step + '_' + index,
          name: action.name,
          arguments: action.args,
        })),
      ]
      const usageInput = priced ? 10_000 : 1
      const usageOutput = priced ? 1_000 : 1
      const usageCacheRead = priced ? 30_000 : 3
      const rates = model.cost ?? { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }
      const inputCost = (rates.input * usageInput) / 1e6
      const outputCost = (rates.output * usageOutput) / 1e6
      const cacheReadCost = (rates.cacheRead * usageCacheRead) / 1e6
      const stopReason = stepData?.error ? 'error' : (actions.length ? 'toolUse' : 'stop')
      const message = {
        role: 'assistant',
        api: model.api,
        provider: model.provider,
        model: model.id,
        content,
        usage: {
          input: usageInput, output: usageOutput, reasoning: 1,
          totalTokens: usageInput + usageOutput + usageCacheRead + 1,
          cacheRead: usageCacheRead, cacheWrite: 0,
          cost: {
            input: inputCost, output: outputCost, cacheRead: cacheReadCost, cacheWrite: 0,
            total: inputCost + outputCost + cacheReadCost,
          },
        },
        stopReason,
        ...(stepData?.error ? { errorMessage: stepData.error } : {}),
        timestamp: Date.now(),
      }
      stream.push({ type: 'start', partial: message })
      if (stepData?.error) stream.push({ type: 'error', reason: 'error', error: message })
      else stream.push({ type: 'done', reason: message.stopReason, message })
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

  pi.registerCommand('test-seed-execute', {
    description: 'Seed an execute-phase virtual model state entry to simulate reload mid-execute',
    async handler(_args, ctx) {
      pi.appendEntry('pi.virtual-model-state', {
        provider: ctx.model.provider,
        modelId: ctx.model.id,
        state: { phase: 'execute', failures: 0, handoffs: 1 },
      })
    },
  })
}
