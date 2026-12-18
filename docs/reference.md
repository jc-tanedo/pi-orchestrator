# Pi Orchestrator reference

[Installation and usage](../README.md)

## Two-phase state machine

All routing state is pure and stored on Pi's session branch via `pi.virtual-model-state` entries (`router.js`):

```text
{ phase: 'plan' | 'execute', failures: number, handoffs: number, executorEffort?: 'low' | 'medium' | 'high' }
```

- **New user turns:** Every genuine user message starts in `plan` mode (`INITIAL_STATE`), resetting per-request policy denial tracking. Automated ACP delegate notifications (`billion-context:delegate-notification` or `[acp_delegate ...]` system envelopes) continue the active phase rather than resetting to `plan`.
- **Plan → Execute (`exit_plan_mode`):** Available only in `plan` mode and must be the assistant response's only tool call. Increments `handoffs` (enforced against `/orchestrator-limit` / `PI_ORCHESTRATOR_MAX_ATTEMPTS`, defaulting to `unlimited`) and switches `phase` to `'execute'`. Optional `effort` (`'low' | 'medium' | 'high'`) is stored as `executorEffort` while executing and capped by `capThinkingLevel` against the pair's executor ceiling (`request.thinkingLevel`, or the preset executor effort on same-model pairs).
- **Execute → User (normal completion):** The executor implements the plan, verifies it, and answers the user directly without an extra post-hoc review turn.
- **Execute → Plan (`request_plan_review` or stall):** The executor calls `request_plan_review` with a `[plan review]` report when hitting a blocker, missing decision, or `"Re-plan if:"` condition; this handoff must be the response's only tool call. Repeated consecutive failing executor tool rounds (default `5`, configured via `/orchestrator-stall-limit` or `PI_ORCHESTRATOR_STALL_LIMIT`, including `ctx_execute` results prefixed with `exit <N> · `) also inject a `[plan review]` custom message (`orchestrator-plan-review`) in `turn_end` and return `phase` to `'plan'`. Both transitions clear `executorEffort`, and any non-denied succeeding tool round resets `failures` to `0`.

## Tool access and prompt stability

- **Static prompt & tool declarations:** `before_agent_start` ensures `exit_plan_mode` and `request_plan_review` are active whenever an orchestrator virtual provider (`orchestrator`, `orchestrator-chatgpt`, `orchestrator-anthropic`) is selected and sets `systemPromptOptions.sections.orchestrator` to `protocolPrompt({ reviewDelegate })` (default `reviewDelegate: true`, toggled via `/orchestrator-review <on|off>` or `PI_ORCHESTRATOR_REVIEW_DELEGATE`). Switching back to a direct model removes both tools and deletes the `orchestrator` prompt section. Neither system prompt sections nor tool declarations change between `plan` and `execute` phases, keeping provider prompt prefixes cache-stable.
- **Unconditional edit gate:** In `plan` mode, `tool_call` blocks `edit`, `write`, `apply_patch` (including nested `codemode` calls), and `request_plan_review`. Observational tools (`read`, `grep`, `find`, `ls`, `bash`, `codemode`, `ctx_execute`) remain allowed. Policy denials are tracked per tool-call ID so blocked calls (including nested `codemode` denials) never count as execution failures or trigger stall escalation.
- **Execute mode guards:** `tool_call` blocks `exit_plan_mode` in `execute` mode so the executor uses `request_plan_review` to hand back.

## Branching, pair switches, and statistics

- **Branch isolation:** Every non-new, non-direct `route()` call, plus `tool_call` and `turn_end`, reads the latest `orchestrator` state across all orchestrator virtual providers (`orchestrator`, `orchestrator-chatgpt`, `orchestrator-anthropic`) from `ctx.sessionManager.getBranch()`. This branch-wide state is authoritative across virtual-model pairs, so navigating session branches (`/tree`) restores that branch's phase rather than using stale per-pair state.
- **Mid-request pair switching:** Switching between orchestrator pairs (across `orchestrator`, `orchestrator-chatgpt`, or `orchestrator-anthropic`) mid-request preserves the active phase on the branch.
- **Stats (`/orchestrator-stats`):** Tracks per-request and session totals in memory by `<pair>/<thinkingLevel>`, with `plan` and `execute` breakdowns (`calls`, `durationMs`, `handoffs`, `failures`, `blocked`, `toolCounts`, `modelCounts`, token counts, and `cacheHitRate`). A pair or thinking-level change mid-request is attributed to the active pair/level for each model call; nested Codemode calls are counted through their top-level Codemode result.

## Modules

| File | Responsibility |
| --- | --- |
| `router.js` | Two-phase state transitions, static protocol prompt, plan-mode edit gate, effort capping, failure/stall helpers, and ACP delegate-notice detection. |
| `index.js` | Pi extension registration: `exit_plan_mode`, `request_plan_review`, virtual model pairs, branch state lookup, hooks, and slash commands. |
| `custom-pairs.js` | Persistent custom pairs in `<agentDir>/orchestrator-pairs/` plus `/orchestrator-create` and `/orchestrator-pairs`. |
| `stats.js` | In-memory request and session metrics (`plan` / `execute` phases and JSON/text reporting). |

## Parked improvements

- **Pending-delegate guard (block-once):** In observed sessions, the executor occasionally spawned background `acp_delegate` researchers and called `request_plan_review` before awaiting them (`acp_delegate_wait`), causing an avoidable planner round-trip (e.g., Dec 18 Dockerfile optimization session T02). If this recurs, add a deterministic `tool_call` guard that tracks pending `runId`s and blocks `request_plan_review` **once** per unchanged pending set (prompting the executor to await or cancel first, while allowing a second call through so a hung delegate or changed `billion-context` completion envelope can never deadlock escalation).

## Development

Install from the local checkout and verify model registration:

```sh
pi install "$PWD"
pi --list-models orchestrator
```

Run syntax checks and the offline unit + Pi RPC test suite:

```sh
npm run check
npm test
```

Tests run isolated Pi RPC processes against the scripted fixture provider in `test/models.js` alongside pure state-machine unit tests in `test/router.test.mjs`.
