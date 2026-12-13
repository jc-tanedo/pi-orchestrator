import { isOrchestratorSelection } from './mode.js'
import { followupSettings, isDirectPiSuggestionModel } from './suggestions.js'
import { suggestionKeys } from '../shared/suggestions.js'

const buttonIcon = 'MessageCircleReply'

export function subscribeSuggestionPills(client) {
  const manager = createSuggestionPillManager(client)
  let active = true
  let subscription
  let unsubscribe = () => {}

  void client.paseo.agents.list({ scope: 'active', includeBackground: false, page: { limit: 100 }, subscribe: {} }).then(result => {
    if (!active) {
      void result.subscription.release()
      return
    }
    subscription = result.subscription
    unsubscribe = subscription.subscribe({
      snapshot: snapshot => snapshot.entries.forEach(entry => manager.upsert(entry.agent)),
      update: message => {
        if (message.type !== 'agent_update') return
        const update = message.payload
        if (update.kind === 'upsert') manager.upsert(update.agent)
        else if (update.kind === 'remove') manager.remove(update.agentId)
      },
    })
  }).catch(() => {})

  return () => {
    if (!active) return
    active = false
    unsubscribe()
    if (subscription) void subscription.release()
    manager.dispose()
  }
}

export function createSuggestionPillManager(client) {
  const registrations = new Map()

  const remove = agentId => {
    registrations.get(agentId)?.registration.remove()
    registrations.delete(agentId)
  }

  const upsert = agent => {
    const settings = followupSettings(agent.metadata)
    const suggestion = settings.enabled ? settings.suggestion : ''
    if (!agent.workspaceId || !isOrchestratorSelection(agent.provider, agent.model) || agent.background || !suggestion) {
      remove(agent.id)
      return
    }

    const current = registrations.get(agent.id)
    if (current?.suggestion === suggestion) return

    const onPress = () => acceptSuggestion(client, agent.id, suggestion)
    const button = {
      title: suggestion,
      label: `Next: ${suggestion.slice(0, 42)}`,
      icon: buttonIcon,
      visible: true,
      behavior: { kind: 'action', onPress },
    }
    if (current) {
      current.registration.update(button)
      current.suggestion = suggestion
      return
    }

    const registration = client.addComposerPill({
      id: `pi-orchestrator-followup-${agent.id}`,
      workspaceId: agent.workspaceId,
      agentId: agent.id,
      button,
    })
    registrations.set(agent.id, { registration, suggestion })
  }

  return {
    upsert,
    remove,
    dispose() {
      for (const { registration } of registrations.values()) registration.remove()
      registrations.clear()
    },
  }
}

async function acceptSuggestion(client, agentId, suggestion) {
  const initialComposer = client.composers({ agentId })[0]
  if (!initialComposer || initialComposer.prompt.length > 0) return

  try {
    const { agent } = await client.paseo.agents.ref(agentId).refresh()
    const settings = followupSettings(agent.metadata)
    if (
      !isOrchestratorSelection(agent.provider, agent.model) ||
      !settings.enabled ||
      settings.suggestion !== suggestion ||
      !isDirectPiSuggestionModel(settings.model)
    ) return

    const composer = client.composers({ agentId })[0]
    if (!composer || composer.prompt.length > 0) return
    const currentSettings = followupSettings(composer.agent.metadata)
    if (
      composer.agent.provider !== agent.provider ||
      composer.agent.model !== agent.model ||
      !currentSettings.enabled ||
      currentSettings.model !== settings.model ||
      currentSettings.suggestion !== suggestion
    ) return

    composer.setPrompt(suggestion)
    await composer.focus()
    await composer.setMetadata({ [suggestionKeys.suggestion]: null })
  } catch {
    return
  }
}
