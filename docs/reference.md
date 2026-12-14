# Pi Orchestrator reference

[Installation and usage](../README.md)

## Two-phase state machine

All routing state is pure and stored on Pi's session branch via `pi.virtual-model-state` entries (`router.js`):

```text
{ phase: 'plan' | 'execute', failures: number, handoffs: number }
```

- **New user turns:** Every genuine user message starts in `plan` mode (`INITIAL_STATE`), resetting per-request policy denial tracking. Automated ACP delegate notifications (`billion-context:delegate-notification` or `[acp_delegate ...]` system envelopes) continue the active phase rather than resetting to `plan`.
- **Plan → Execute (`exit_plan_mode`):** Available only in `plan` mode. Increments `handoffs` (enforced against `/orchestrator-limit` / `PI_ORCHESTRATOR_MAX_ATTEMPTS`, defaulting to `unlimited`) and switches `phase` to `'execute'`.
- **Execute → User (normal completion):** The executor implements the plan, verifies it, and answers the user directly without an extra post-hoc review turn.
- **Execute → Plan (`request_plan_review` or stall):** The executor calls `request_plan_review` with a `[plan review]` report when hitting a blocker, missing decision, or `"Re-plan if:"` condition. Two consecutive failing executor tool rounds also inject a `[plan review]` custom message (`orchestrator-plan-review`) in `turn_end` and return `phase` to `'plan'`. Any non-denied succeeding tool round resets `failures` to `0`.

## Tool access and prompt stability

- **Static prompt & tool declarations:** `before_agent_start` ensures `exit_plan_mode` and `request_plan_review` are active whenever an `orchestrator` model is selected and sets `systemPromptOptions.sections.orchestrator` to the static `PROTOCOL_PROMPT`. Switching back to a direct model removes both tools and deletes the `orchestrator` prompt section. Neither system prompt sections nor tool declarations change between `plan` and `execute` phases, keeping provider prompt prefixes cache-stable.
- **Unconditional edit gate:** In `plan` mode, `tool_call` blocks `edit`, `write`, `apply_patch` (including nested `codemode` calls), and `request_plan_review`. Observational tools (`read`, `grep`, `find`, `ls`, `bash`, `codemode`, `ctx_execute`) remain allowed. Policy denials are tracked per tool-call ID so blocked calls (including nested `codemode` denials) never count as execution failures or trigger stall escalation.
- **Execute mode guards:** `tool_call` blocks `exit_plan_mode` in `execute` mode so the executor uses `request_plan_review` to hand back.

## Branching, pair switches, and statistics

- **Branch isolation:** `tool_call`, `turn_end`, and continuation `route()` calls read the latest `orchestrator` state from `ctx.sessionManager.getBranch()`, so navigating session branches (`/tree`) restores that branch's phase rather than keeping stale closure state.
- **Mid-request pair switching:** Switching between `orchestrator/*` pairs mid-request preserves the active phase on the branch.
- **Stats (`/orchestrator-stats`):** Tracks per-request and session totals in memory by `<pair>/<thinkingLevel>` across `plan` and `execute` phases (`calls`, `durationMs`, `handoffs`, `failures`, `blocked`, `toolCounts`, `modelCounts`, token counts, and `cacheHitRate`).

## Modules

| File | Responsibility |
| --- | --- |
| `router.js` | Two-phase state transitions, static protocol prompt, plan-mode edit gate, failure/stall helpers, and ACP delegate-notice detection. |
| `index.js` | Pi extension registration: `exit_plan_mode`, `request_plan_review`, virtual model pairs, branch state lookup, hooks, and slash commands. |
| `custom-pairs.js` | Persistent custom pairs in `<agentDir>/orchestrator-pairs/` plus `/orchestrator-create` and `/orchestrator-pairs`. |
| `stats.js` | In-memory request and session metrics (`plan` / `execute` phases and JSON/text reporting). |

## Development

Install from the local checkout and verify model registration:

```sh
pi install "$PWD"
pi --list-models orchestrator
```

Run syntax checks and the offline unit + Pi RPC test suite:

```sh
node --check index.js router.js custom-pairs.js stats.js
npm test
```

Tests run isolated Pi RPC processes against the scripted fixture provider in `test/models.js` alongside pure state-machine unit tests in `test/router.test.mjs`.
