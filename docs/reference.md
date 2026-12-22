# Pi Orchestrator reference

[Installation and usage](../README.md)

## Two-phase state machine

All routing state is pure and stored on Pi's session branch via `pi.virtual-model-state` entries (`router.js`):

```text
{ phase: 'plan' | 'execute', failures: number, commandFailures?: number, handoffs: number, executorEffort?: 'low' | 'medium' | 'high', zeroProgressHandoffs?: number }
```

- **New user turns:** Every genuine user message starts in `plan` mode (`INITIAL_STATE`), resetting per-request policy denial and pending-delegate tracking. Automated ACP delegate notifications (`billion-context:delegate-notification` or `[acp_delegate ...]` system envelopes) continue the active phase rather than resetting to `plan`, including after `/reload` while the branch state is in `execute`.
- **Plan → Execute (`exit_plan_mode`):** Available only in `plan` mode and must be the assistant response's only tool call. Increments `handoffs` (enforced against `/orchestrator-limit` / `PI_ORCHESTRATOR_MAX_ATTEMPTS`, defaulting to `unlimited`) and switches `phase` to `'execute'`. Optional `effort` (`'low' | 'medium' | 'high'`) is stored as `executorEffort` while executing and capped by `capThinkingLevel` against the pair's executor ceiling (`request.thinkingLevel`, or the preset executor effort on same-model pairs).
- **Execute → Plan sign-off / completion (`plannerSignoff`), zero-progress guard, & timed check-ins (`checkinMinutes`):** When `/orchestrator-signoff` (`PI_ORCHESTRATOR_PLANNER_SIGNOFF`, default `on`) is enabled, a clean text-only completion after at least one non-denied Execute tool call returns control to `plan` mode via `SIGNOFF_CUSTOM_TYPE` (`orchestrator-plan-signoff`, not counted as a stall) so the planner verifies results and writes the final user-facing reply (when `/orchestrator-signoff off`, handoffs complete directly on the executor). If Execute instead stops with a text-only reply without having executed any non-denied, non-handoff tool calls since `exit_plan_mode`, `turn_end` intercepts it as a zero-progress escalation (`STALL_CUSTOM_TYPE`, incrementing `zeroProgressHandoffs`) rather than a finished sign-off, warning the planner not to blindly re-emit `exit_plan_mode` (and noting if Execute mistakenly tried to call `exit_plan_mode`). After `2` consecutive zero-progress handoffs (`DEFAULT_ZERO_PROGRESS_LIMIT`), a circuit-breaker blocks further `exit_plan_mode` calls for that request so the planner summarizes state for the user; any real non-denied Execute tool call or new user prompt resets `zeroProgressHandoffs`. When `/orchestrator-checkin` (`PI_ORCHESTRATOR_CHECKIN_MINUTES`, default `4m`) is enabled, `turn_end` also returns control to `plan` mode via `CHECKIN_CUSTOM_TYPE` (`orchestrator-plan-checkin`, not counted as a stall) after `N` minutes of continuous Execute work (skipped while background delegates are pending or when `maxAttempts` is already reached), keeping the planner's ~5m prompt cache warm and posting a brief progress update.
- **Execute → Plan (`request_plan_review`, stall, unresolved surrender, provider error, or `/orchestrator-replan`):** The executor calls `request_plan_review` with a `[plan review]` report when hitting a blocker, missing decision, or `"Re-plan if:"` condition; this handoff must be the response's only tool call. Users can also force an immediate return to `plan` mode via `/orchestrator-replan [reason]` (which persists a `plan` state entry preserving `handoffs` and triggers a `[plan review]` turn). Automatic stall escalation (default `5`, configured via `/orchestrator-stall-limit` or `PI_ORCHESTRATOR_STALL_LIMIT`, including `ctx_execute` results prefixed with `exit <N> · `) triggers on either `N` consecutive failing executor tool rounds (`failures`) or `N` failing command runs (`commandFailures` across `bash`, `ctx_execute`, `ctx_batch`, and nested `codemode` command calls) without a passing command—catching `edit → fail` thrash loops while resetting `commandFailures` on any passing command. When stall detection is enabled (`stallLimit !== Infinity`), a text-only executor reply after unresolved `failures` or `commandFailures` is also intercepted in `turn_end`, and non-retryable executor provider errors (`stopReason === 'error'`, e.g. `invalid_prompt`) are intercepted in `agent_before_settle`, bouncing back to `plan` mode with `[plan review]` so the planner can recover (planner-side provider errors do not loop). Returning to `plan` clears `failures`, `commandFailures`, `executorEffort`, and pending-delegate tracking.

## Tool access, guards, and prompt stability

- **Tool-aware static prompt & tool declarations:** `before_agent_start` ensures `exit_plan_mode` and `request_plan_review` are active whenever an orchestrator virtual provider (`orchestrator`, `orchestrator-chatgpt`, `orchestrator-anthropic`) is selected and sets `systemPromptOptions.sections.orchestrator` to `protocolPrompt({ reviewDelegate, hasDelegateTool, hasContextSearch, hasCodemode })`. Optional clauses for review delegates (`acp_delegate`), truncated-output search (`ctx_search`), and `codemode` are gated by the tools available in the session and remain static between `plan` and `execute` phases, keeping provider prompt prefixes cache-stable. Switching back to a direct model removes both tools, deletes the `orchestrator` prompt section, and clears the status bar indicator.
- **Verification retries.** The protocol and handoff allow one in-scope correction for a clear verification failure, followed by one rerun of the failed check. Unresolved failures, unclear causes, plan conflicts and missing decisions require a planner review. Explicit replan triggers and stall limits remain in force.
- **Timeouts (`bash` & `ctx_execute`).** For orchestrated `bash` calls, including nested Codemode calls, the tool hook converts integer multiples of 1,000 at or above 10,000 from milliseconds to seconds; for orchestrated `ctx_execute` calls (direct or nested), it converts positive integers below 1,000 from seconds to milliseconds. It warns once per corrected value. Intentional durations matching those patterns will also be converted. Other tools and direct models are unaffected.
- **Unconditional edit gate:** In `plan` mode, `tool_call` blocks `edit`, `write`, `apply_patch` (including nested `codemode` calls), and `request_plan_review`. Observational tools (`read`, `grep`, `find`, `ls`, `bash`, `codemode`, `ctx_execute`) remain allowed. Policy denials are tracked per tool-call ID so blocked calls (including nested `codemode` denials) never count as execution failures or trigger stall escalation.
- **Execute mode guards & pending-delegate block-once tracker (`delegates.js`):** `tool_call` blocks `exit_plan_mode`, `tool_search`, and `acp_delegate` with `agent="researcher"` in `execute` mode so tool discovery and open-ended research stay in Plan mode (while `reviewer` and `worker` delegates remain allowed in Execute). When background `acp_delegate` runs are pending, `delegates.js` blocks `exit_plan_mode` in `plan` mode and `request_plan_review` in `execute` mode **once** per unchanged pending set (prompting the agent to await or cancel first while allowing a repeat call through so a hung delegate never deadlocks), and blocks gated mutations/commands (`edit`, `write`, `apply_patch`, `bash`, `ctx_execute`, `ctx_batch`) **once** per unchanged set of active reviewers. Large changes use one pass with 2–4 parallel specialists, returning blocking or non-trivial findings to Plan mode via `request_plan_review` for triage. The tracker handles individual calls inside Codemode, allowing scripts to collect results while reviewers are active. Pending runs clear on terminal `acp_delegate_wait`/`acp_delegate_cancel` results, delegate completion notifications, recovery prefixes, or reading `<runId>.out`. For orchestrated `acp_delegate_wait` / synchronous `acp_delegate` results (`tool_result`, whether or not an initial `Output:` fence is present) and async delegate completion notices (`context`, with cache-stable per-file freezing), `delegates.js` expands outputs inline up to `6,000` chars from `details.file` / `Full result:` paths (or `details.preview`) so the model avoids redundant `read` turns when the complete output fits inline.
- **Persisted configuration (`config.js`):** `/orchestrator-limit`, `/orchestrator-stall-limit`, `/orchestrator-review`, `/orchestrator-signoff`, and `/orchestrator-checkin` atomically persist settings to `<agentDir>/orchestrator.json` (`schemaVersion: 1`). Startup precedence is valid env var > persisted `orchestrator.json` > built-in default.

## Branching, pair switches, status bar, and statistics

- **Branch isolation & status bar:** Every non-new, non-direct `route()` call, plus `tool_call` and `turn_end`, reads the latest `orchestrator` state across all orchestrator virtual providers (`orchestrator`, `orchestrator-chatgpt`, `orchestrator-anthropic`) from `ctx.sessionManager.getBranch()`. This branch-wide state is authoritative across virtual-model pairs, so navigating session branches (`/tree`) restores that branch's phase rather than using stale per-pair state. `ctx.ui.setStatus('orchestrator', ...)` displays the live phase, active effort, failure count, and pending delegates whenever an orchestrator pair is selected.
- **Mid-request pair switching:** Switching between orchestrator pairs (across `orchestrator`, `orchestrator-chatgpt`, or `orchestrator-anthropic`) mid-request preserves the active phase on the branch.
- **Stats (`/orchestrator-stats`):** Tracks per-request and session totals by `<pair>/<thinkingLevel>` and phase (`plan` / `execute`), including `calls`, `durationMs`, `handoffs` plus split `exitPlanHandoffs` / `reviewEscalations` / `stallEscalations`, `effortCounts`, `failures`, `blocked`, `toolCounts`, `modelCounts`, token counts, `cacheHitRate`, actual USD `cost`, and counterfactual `plannerEquivalentCost` / `estimatedSavingsUsd` / `estimatedSavingsPct`. After `/reload` or `/tree` navigation, `/orchestrator-stats` lazily hydrates metrics from `ctx.sessionManager.getBranch()`.

## Modules

| File | Responsibility |
| --- | --- |
| `router.js` | Two-phase state transitions, `commandFailures` thrash detection, tool-aware static protocol prompt, plan-mode edit gate, effort capping, failure/stall helpers, and ACP delegate-notice detection. |
| `config.js` | Atomic `<agentDir>/orchestrator.json` (`schemaVersion: 1`) persistence, parsing, and env > file > default resolution. |
| `delegates.js` | Pending background `acp_delegate` tracker and block-once guard for `request_plan_review` and pre-gate `reviewer` passes. |
| `plugin-settings.js` | Detection and atomic application of recommended compatibility settings for companion Pi plugins (`/orchestrator-tune-plugins`). |
| `index.js` | Pi extension registration: `exit_plan_mode`, `request_plan_review`, virtual model pairs, branch state lookup, live status bar, hooks, and slash commands (including `/orchestrator-replan` and `/orchestrator-tune-plugins`). |
| `custom-pairs.js` | Persistent custom pairs in `<agentDir>/orchestrator-pairs/` plus `/orchestrator-create` and `/orchestrator-pairs` (edit, rename, delete). |
| `stats.js` | Request and session metrics (`plan` / `execute` phases, cost/savings, split escalation counts, effort breakdown, branch hydration, and JSON/text reporting). |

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
