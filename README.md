# Pi Orchestrator

Select one virtual model in Pi or Paseo. Pi keeps that selection while routing individual requests to LiteLLM models. Both roles use High reasoning.

| Model ID | Planner and reviewer | Executor |
| --- | --- | --- |
| `orchestrator/astra-luna` | Astra | Luna |
| `orchestrator/sol-luna` | Sol | Luna |
| `orchestrator/astra-sol` | Astra | Sol |

## Setup

Tested with Pi 1.10.0 and Node 22. Pi supplies the extension imports. Your Pi catalog needs the models used by the selected pair under the `litellm` provider.

- `chatgpt/gpt-6.3-astra`
- `chatgpt/gpt-6.2-sol`
- `chatgpt/gpt-6-luna`

From the checkout, install the local package and check discovery.

```sh
pi install "$PWD"
pi --list-models orchestrator
```

The checkout stays in use. Start a new session after changes. In Paseo, refresh the Pi provider catalog and choose the desired pair. Existing LiteLLM aliases are separate options.

## Workflow

1. Each user request starts with the planner. It can answer directly or inspect the workspace with the available read, grep, find and ls tools. Other tool calls are blocked except for the handoff.
2. The planner calls `orchestrator_handoff` with a plan and checks. The executor uses the same transcript and the session's permitted tools.
3. The executor can hand a blocker back. Two consecutive executor rounds containing tool errors also trigger replanning. A successful tool round resets the counter. A failed check that a tool reports as success needs an explicit handoff.
4. When the executor finishes normally, the planner reviews the evidence and can delegate corrections. After three delegations per user request, the planner must report the outcome or ask for help.

The tool guard is a workflow control, not a security sandbox. Review quality and the decision to delegate depend on the models. Each handoff can add latency and consume quota.

## Tests

```sh
npm test
```

Tests run isolated Pi RPC sessions against a scripted provider. They verify selection, dispatch, effort, tool restrictions, recovery, review and switching back to a normal model. They make no inference requests.
