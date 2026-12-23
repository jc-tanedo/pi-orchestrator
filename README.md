<p align="center"><img src="assets/orchestrator-banner.svg" alt="Pi Orchestrator: one model plans with editing tools blocked, and another executes and replies directly." width="100%"></p>

<p align="center"><sub>Inspired by Gemini Orchestrator · Built using a mix of ChatGPT and Gemini.</sub></p>

In [Pi](https://pi.dev/), an orchestrator virtual model splits each coding turn into two phases: a stronger **planner** designs and adapts the approach while editing tools are blocked, and a faster **executor** implements, verifies, and answers you directly—handing back only on blockers or repeated failures.

[Releases](https://github.com/jc-tanedo/pi-orchestrator/releases) · [Quick start](#quick-start) · [Architecture](#architecture) · [Results](#real-world-results) · [Model pairs](#choose-your-pair) · [Commands](#commands-and-configuration) · [Plugin compatibility](#plugin-compatibility) · [Troubleshooting](#troubleshooting)

> [!WARNING]
> **Experimental.** Requires Pi 1.10+, Node.js 22, and any logged-in `litellm`, `openai-codex` (ChatGPT Plus/Pro), or `anthropic` (Claude OAuth/API key) provider for built-in pairs (only sets whose backing provider is available are shown). Custom pairs work with any direct models available in Pi.

## Quick start

**Before you begin:** Pi 1.10.0+ and Node.js 22. Built-in presets work with logged-in `litellm`, `openai-codex`, or `anthropic` providers in Pi (see the [Pi provider docs](https://github.com/badlogic/pi-mono/blob/main/packages/coding-agent/docs/providers.md)) exposing stable GPT (`gpt-<version>-<family>` / `chatgpt/gpt-<version>-<family>`) or Claude (`claude-<family>-<version>` / `anthropic/claude-<family>-<version>`) models. Preview builds, dated snapshots, and arbitrary aliases are ignored by built-in pair discovery.

1. Confirm Pi can see your models:

   ```sh
   pi --list-models
   ```

2. Install the extension over HTTPS (no SSH key required):

   ```sh
   pi install git:github.com/jc-tanedo/pi-orchestrator
   ```

3. Run `/reload`, open `/model`, and choose an `orchestrator` model pair (for example, **Astra → Luna**, or **Astra → Astra** if only Astra is available).

![Pi 1.10.0 model picker with the Orchestrator Astra / Luna pair selected above example LiteLLM catalog entries. Captured offline with fixture models, not a live model listing.](assets/pi-model-picker.png)

## Architecture

Every genuine user turn starts in **Plan mode** on the planner model and moves to **Execute mode** when the planner hands off via `exit_plan_mode`. On normal completion, the executor answers the user directly without an extra post-hoc review turn.

```mermaid
flowchart LR
  U["User turn"] --> P["Plan mode (Planner)"]
  P -->|"Pure question"| A["Reply directly"]
  P -->|"exit_plan_mode(plan, effort?)"| E["Execute mode (Executor)"]
  E -->|"Verified completion"| A
  E -->|"request_plan_review or 5 failed tool rounds"| P
```

| Phase | Model | Tool access & behavior |
| --- | --- | --- |
| **Plan mode** | Planner | Answers questions directly. Blocks `edit`, `write`, `apply_patch` (including nested `codemode` calls) and `request_plan_review`; allows observational tools (`read`, `grep`, `find`, `ls`, `bash`, `codemode`, `ctx_execute`). Calls `exit_plan_mode` alone when ready to execute (with an optional `effort` hint for the executor). |
| **Execute mode** | Executor | Implements the plan, verifies the outcome, and replies directly to the user. Blocks `exit_plan_mode`. Calls `request_plan_review` alone on blockers, missing decisions, or `"Re-plan if:"` triggers; repeated consecutive failing tool rounds (default `5`, configurable via `/orchestrator-stall-limit`) automatically inject `[plan review]` and return to Plan mode. |

### Verification and Bash timeouts

For a clear, in-scope verification failure, the executor can make one local correction and rerun the failed check once. It must preserve coverage, assertions and safeguards. An unclear cause, a design decision, a plan conflict, an explicit replan trigger or a failed retry goes back to the planner. The automatic stall limit still applies.

Pi's `bash.timeout` is in seconds. Use `600` for ten minutes. With an orchestrator pair selected, the extension treats whole multiples of 1,000 starting at 10,000 as milliseconds and divides them by 1,000 before execution. For example, `600000` becomes `600`. The UI warns once per distinct corrected value. This heuristic can shorten an intentional long timeout such as 10,000 seconds. It applies to both phases and nested Codemode calls. Direct models, delegate waits and `ctx_execute.timeoutMs` keep their own units.

### Design choices

- **Unconditional edit gate (no keyword heuristics):** Plan mode always blocks editing tools regardless of prompt wording, while scaling plan depth to task size—1–2 sentences immediately for trivial or already-agreed edits, or a self-contained spec (target files/symbols, exact changes, verification commands, pitfalls, and `"Re-plan if:"` triggers) after read-only investigation for complex work.
- **Cache-stable prompt & tool loadout:** The protocol prompt section and active tool declarations (`exit_plan_mode` and `request_plan_review`) are attached once in `before_agent_start` and remain static across Plan and Execute turns so provider prompt prefixes stay cacheable.
- **Branch-persisted state:** Routing state `{ phase, failures, handoffs, executorEffort? }` is stored on Pi's session branch (`pi.virtual-model-state`), preserving phase and active executor effort across `/tree` navigation, mid-request pair switches, and automated ACP delegate notifications (`billion-context:delegate-notification` or `[acp_delegate ...]` envelopes).

### Codebase overview

| File | Responsibility |
| --- | --- |
| [index.js](index.js) | Pi extension wiring: virtual model pairs, `exit_plan_mode` and `request_plan_review` tools, branch state lookup, hooks, and slash commands. |
| [router.js](router.js) | Pure two-phase state machine (`nextState`, `isStallRound`, `blockReason`), static `PROTOCOL_PROMPT`, policy-denial failure filtering, and ACP delegate-notice detection. |
| [custom-pairs.js](custom-pairs.js) | Persistent user-defined pairs stored in `orchestrator-pairs/` under Pi's agent directory, plus `/orchestrator-create` and `/orchestrator-pairs`. |
| [stats.js](stats.js) | In-memory request and session metrics by pair/thinking level, split across `plan` and `execute` phases (`calls`, `durationMs`, `handoffs`, `blocked`, `failures`, token counts, and `cacheHitRate`). |

## Real-world results

Observed main-session metrics from four recent metered `Astra → Luna` sessions spanning interactive configuration work to an 8-hour autonomous build:

| Workload | Calls (Plan / Exec) | Exec Share | Exec Cache Hit | Actual Cost (Plan / Exec) | Same-Volume Planner* | Est. Savings* |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Game with custom building mechanics (multi-floor level build, isolated simulation & live deploy) | 720 (27 / 693) | 96.3% | 95.8% | $9.07 ($7.27 / $1.80) | $113.49 | ~92% |
| Multi-file plugin audit, refactor & test suite | 202 (6 / 196) | 97.0% | 97.2% | $1.65 ($1.39 / $0.26) | $15.58 | ~89% |
| Containerized video-streaming service debugging | 95 (13 / 82) | 86.3% | 97.3% | $1.39 ($1.28 / $0.12) | $8.13 | ~83% |
| Self-hosted service config, mounts & container build refactor (`v0.4.0`) | 138 (35 / 103) | 74.6% | 97.5% | $2.95 ($2.85 / $0.09) | $8.04 | ~63% |
| **Total (4 sessions)** | **1,155 (81 / 1,074)** | **93.0%** | **96.1%** | **$15.06 ($12.79 / $2.27)** | **$145.25** | **~90%** |

Key takeaways:

- **Scales with execution volume:** Execution-heavy tasks offloaded 86%–97% of turns to the fast executor (`~83%–92%` lower spend at equivalent token volume), while interactive Q&A-heavy sessions still cut costs by `~63%`.
- **High prompt cache efficiency:** Keeping the protocol prompt and tool declarations static sustained **95.8%–97.5%** executor prompt cache hit rates across multi-hour runs.
- **Quality & safety escalation:** On the 720-call game build, `7` `request_plan_review` escalations caught real simulation and geometry defects (clearance bugs, boundary blocks, state side effects) and paused deployment when live state unexpectedly diverged.
- **Adaptive executor effort & stall tuning (`v0.4.0`):** Across 28 turns in the container-build refactor, the planner set `effort` on `20/20` handoffs (`12× low` averaging `6.6s`/call, `8× medium` averaging `14.5s`/call, vs `29.9s`/call at fixed `high` on the game build), and the default `5`-round stall threshold avoided `2` false-positive escalations (`0` stalls).

<sub>*Main-session usage only (excluding optional external subagent runs). "Same-Volume Planner" prices the exact observed token volume at planner rates as an upper-bound comparison—a planner-only run may complete some tasks in fewer tool calls, though savings remain substantial on multi-step execution workloads.</sub>

## Choose your pair

Built-in pairs are grouped by virtual provider and only appear when their backing provider is logged in:

- **`orchestrator`**: LiteLLM GPT and Claude presets (plus your custom pairs)
- **`orchestrator-chatgpt`**: Direct ChatGPT Plus/Pro (`openai-codex`) GPT presets
- **`orchestrator-anthropic`**: Direct Claude (`anthropic`) presets

**GPT presets** (`orchestrator` & `orchestrator-chatgpt`):

| Pair ID | Plans | Executes |
| --- | --- | --- |
| `astra-astra` | Astra | Astra |
| `astra-luna` | Astra | Luna |
| `sol-luna` | Sol | Luna |
| `astra-sol` | Astra | Sol |

**Anthropic presets** (`orchestrator` & `orchestrator-anthropic`):

| Pair ID | Plans | Executes |
| --- | --- | --- |
| `fable-haiku` | Fable | Haiku |
| `fable-sonnet` | Fable | Sonnet |
| `fable-fable` | Fable | Fable |
| `opus-haiku` | Opus | Haiku |
| `opus-sonnet` | Opus | Sonnet |
| `sonnet-haiku` | Sonnet | Haiku |
| `opus-opus` | Opus | Opus |

Built-in pairs select the newest matching stable model version from their backing provider at session start and stay pinned until you start a new session or run `/orchestrator-refresh`.

### Custom pairs

Run `/orchestrator-create`, choose a planner and an executor from available direct models, and enter a name such as `My Team` to select `orchestrator/my-team` in `/model`. Custom pairs save exact `provider/model` IDs in `orchestrator-pairs/` under Pi's agent directory and can mix providers or repeat the same model. Use `/orchestrator-pairs` to inspect, edit models, rename, or delete saved pairs.

<details>
<summary>Reasoning effort and planner-dictated executor effort</summary>

When calling `exit_plan_mode`, the planner can optionally pass `effort` (`low`, `medium`, or `high`) to tune executor reasoning effort per handoff—leaning toward lower effort because large changes get reviewer checks and failures escalate back to Plan mode:

- **`low`:** Default floor for straightforward plans, mechanical edits, git/release commands, previews/demos, routine checks, CLI/API ops, and most concrete well-specified edits.
- **`medium`:** Multi-file implementation, refactors, red-green TDD cycles, or work needing local judgment.
- **`high`:** Post-review/post-stall retries or unusually tricky debugging where lower effort isn't enough.

Requested executor effort is always **capped at your selected Pi thinking level** (and falls back to it when omitted). For built-in same-model pairs (`astra-astra`, `fable-fable`, `opus-opus`), Pi's thinking level selects the planner/executor preset before capping:

| Pi effort | Plan mode | Execute mode (cap) |
| --- | --- | --- |
| Low | `high` | `low` |
| Medium | `xhigh` | `medium` |
| High | `max` | `high` |

For mixed pairs and custom pairs, the selected thinking level acts as both the planner effort and the executor effort cap.

</details>

## Commands and configuration

| Command / variable | Effect |
| --- | --- |
| `/orchestrator-create` | Choose two direct models and name a custom pair. |
| `/orchestrator-pairs` | List, edit models, rename, or delete saved custom pairs. |
| `/orchestrator-replan` | Return from Execute mode to Plan mode with a `[plan review]` turn (optional `<reason>`). |
| `/orchestrator-limit` | Show or set the maximum planner-to-executor handoffs per user request (`<N>` or `unlimited`, persisted). |
| `/orchestrator-stall-limit` | Show or set failing executor rounds or consecutive failing command runs before returning to Plan mode (`<N>` or `unlimited`, default `5`, persisted). |
| `/orchestrator-review` | Show or toggle planned read-only review delegate passes on large/multi-file changes (`<on\|off>`, default `on`, persisted). |
| `/orchestrator-signoff` | Show or toggle planner final sign-off after executor completions (`<on\|off>`, default `on`, persisted). |
| `/orchestrator-checkin` | Show or set periodic planner progress check-in interval during Execute mode (`<minutes\|off>`, default `4m`, persisted). |
| `/orchestrator-stats` | Show timing, calls, split handoff/review/stall counts, effort counts, cost & estimated savings, cache share, and top models/tools (`json` for raw output). |
| `/orchestrator-tune-plugins` | Inspect or apply recommended compatibility settings for detected plugins (`check` for dry-run, `apply` for non-interactive, omit to confirm). |
| `/orchestrator-refresh` | Refresh orchestrator model versions from configured providers (`litellm`, `openai-codex`, `anthropic`). |
| `PI_ORCHESTRATOR_MAX_ATTEMPTS` | Optional environment variable overriding the per-request handoff cap (positive integer or `unlimited`, default `unlimited`). |
| `PI_ORCHESTRATOR_STALL_LIMIT` | Optional environment variable overriding the stall threshold (positive integer or `unlimited`, default `5`). |
| `PI_ORCHESTRATOR_REVIEW_DELEGATE` | Optional environment variable overriding planned review delegate behavior (`on`/`off`, default `on`). |
| `PI_ORCHESTRATOR_PLANNER_SIGNOFF` | Optional environment variable overriding planner final sign-off (`on`/`off`, default `on`). |
| `PI_ORCHESTRATOR_CHECKIN_MINUTES` | Optional environment variable overriding the periodic planner check-in interval (positive minutes or `off`, default `4`). |

Slash-command changes to `/orchestrator-limit`, `/orchestrator-stall-limit`, `/orchestrator-review`, `/orchestrator-signoff`, and `/orchestrator-checkin` persist to `<agentDir>/orchestrator.json` (`schemaVersion: 1`) across `/reload` and new sessions; valid environment variables take precedence over persisted values. While an orchestrator pair is selected, Pi's status bar displays the live phase, active effort, failure count, and pending delegates (e.g. `orchestrator: EXEC (medium) · fails 2/5`).

### Configuration options: pros and cons

- **Planner final sign-off (`/orchestrator-signoff <on|off>` · `PI_ORCHESTRATOR_PLANNER_SIGNOFF`, default `on`):**
  - *When `on` (default):* When the executor completes a handoff cleanly, `turn_end` returns control to Plan mode so the planner verifies the results/diff against the plan and writes the final user-facing reply (or issues a targeted follow-up edit if something was missed).
  - **Pros:** Keeps final verification, caveats, and user-facing synthesis on the stronger planner model.
  - **Cons:** Adds one planner turn at the end of executed tasks. Toggle `/orchestrator-signoff off` when you want the executor to reply directly.

- **Periodic planner check-in (`/orchestrator-checkin <minutes|off>` · `PI_ORCHESTRATOR_CHECKIN_MINUTES`, default `4m`):**
  - *When enabled (default `4m`):* After `N` minutes of continuous Execute work (with no pending background delegates and handoff limit not reached), `turn_end` hands control briefly back to Plan mode via `orchestrator-plan-checkin` (not counted as a stall) so the planner posts a 1–2 sentence progress update, checks for drift, and sends a terse delta handoff for remaining steps (without restating unchanged sections).
  - **Pros:** Keeps the planner's ~5-minute prompt cache warm (often cheaper than a cold >5m final sign-off miss) while giving visible progress updates and mid-run course correction on long tasks.
  - **Cons:** Adds one brief planner turn every `N` minutes during long execution runs; disable with `/orchestrator-checkin off`.

- **Planned review delegate pass (`/orchestrator-review <on|off>` · `PI_ORCHESTRATOR_REVIEW_DELEGATE`, default `on`):**
  - *When `on` (default):* When a delegate tool (`acp_delegate`) is active in the session, Plan mode schedules one read-only review pass before slow verification on large or multi-file changes. For large changes, the prompt assigns 2–4 parallel reviewers to distinct risks. For a narrow multi-file change, it asks for one reviewer. If reviewers report blocking or non-trivial defects, Execute hands the reconciled findings back via `request_plan_review` so Plan mode triages them and prescribes exact fixes. On vanilla Pi installs without a delegate tool, review delegate clauses are omitted automatically.
  - **Pros:** Catches design bugs, subtle regressions, and dropped plan requirements in a clean context for a fraction of the cost of a full planner post-execution review (`~$0.05–$0.25` vs `~$0.40–$0.75+` on a large main-session prefix).
  - **Cons:** Parallel reviewers add token cost, and verification waits for the slowest reviewer. This feature requires a subagent extension (such as `billion-context` `acp_delegate`) to have effect; toggling `/orchestrator-review` mid-session changes the static `orchestrator` prompt section on the next turn (one-time prefix cache miss on that switch).
  - *When `off`:* Disables planned and executor-initiated review delegate passes unless you explicitly ask—faster and cheaper for rapid iteration or when you prefer reviewing diffs yourself.

- **Stall limit (`/orchestrator-stall-limit <N|unlimited>` · `PI_ORCHESTRATOR_STALL_LIMIT`, default `5`):**
  - Triggers on either `N` consecutive failing executor tool rounds or `N` failing command runs (`bash`, `ctx_execute`, `ctx_batch`, including nested `codemode` command calls) without a passing command in between—catching `edit → test fail → edit → test fail` thrash loops while resetting cleanly on any passing command.
  - **Pros:** Lower values (`2`–`3`) pull the planner back quickly when a weaker executor loops on errors. Higher values (`5`+) or `unlimited` avoid false-positive planner escalations during normal TDD red-green cycles or exploratory debugging.
  - **Cons:** Too low burns expensive planner turns on recoverable typos or expected test failures; too high (or `unlimited`) lets a stuck executor thrash longer before getting help.

- **Per-request handoff cap (`/orchestrator-limit <N|unlimited>` · `PI_ORCHESTRATOR_MAX_ATTEMPTS`, default `unlimited`):**
  - **Pros:** Setting a finite cap (e.g. `2`–`4`) puts a hard ceiling on planner↔executor bounce loops and unexpected spend on ambiguous tasks.
  - **Cons:** Complex multi-stage tasks with legitimate mid-flight blockers or `[plan review]` replans can stop early (`Execution limit reached`) and require another user turn to continue.

## Plugin compatibility

Notes below reflect real-world multi-session behavior when running `pi-orchestrator` alongside common Pi packages and local extensions (particularly on asymmetric pairs such as a stronger/pricier planner with a much cheaper executor). Run `/orchestrator-tune-plugins check` to inspect detected plugins or `/orchestrator-tune-plugins` to apply the recommended config values automatically.

| Plugin / Extension | Compatibility | Key interaction with `pi-orchestrator` | Recommended handling |
| --- | --- | --- | --- |
| **`pi-provider-litellm`** | Full | Standard upstream provider for `orchestrator/*` built-in and custom pairs; injects session affinity headers and tracks budget. | Set `litellm.skills.enabled: false` in Pi `settings.json` if you do not want extra skill tool declarations. |
| **`billion-context`** | Works (tune recommended) | Provides `acp_delegate*` subagents and an in-process `compress` proxy. Default `compress` cadence (`50000` tokens) rewrites history mid-session on the cheap executor, busting the planner's KV prefix cache back to the static system prompt (`~16k` tokens). Default `compress.reconcile: "repair"` can also stretch older fold blocks over recent edits when cross-model `toolCallId`s drift. Also cancels Pi threshold/overflow auto-compaction via `session_before_compact`. | Set `compress.nudgeGrowthTokens` to `120000`–`140000` (on `272k` windows so compression fires before Pi clamps output tokens), `compress.reconcile: "off"`, and `pi.subagents.displayUsage: "merged"` in `billion-context.json`, and set `compaction.enabled: false` in Pi `settings.json`. |
| **`context-mode`** *(v2)* | Works (minor caveats; requires Node `>=24.15.0`) | Runs in-process, zero-dependency sandboxed shell/code (`ctx_execute`, `ctx_batch`), FTS5 search (`ctx_search`), `ctx_index`, and `ctx_resume` using built-in `node:sqlite`. Spools oversized `tool_result` outputs and blocks un-ranged `read` on files `>16 KB`. | Prefer upstream `context-mode` (`>=2.2.21`) over the abandoned `pi-context-mode` fork (`1.0.170`), set `contextMode.excludeTools: ["codemode"]`, and use `read` instead of `ctx_execute({ file })` for paths outside the project root (such as `/tmp/acp-delegate/`). |
| **`pi-lsp`** | Full | Appends post-edit LSP diagnostics to `write`/`edit` results and persists `custom:pi-lsp-diagnostics` entries. | Works cleanly with zero routing interference. Configure any missing language servers (e.g. Vue) in `lsp.json`. |
| **`rtk.ts` (RTK hook)** | Full | Rewrites `bash` commands in `tool_call` via `rtk rewrite` to compress CLI output (including in `acp_delegate` child sessions). | No conflict with `pi-orchestrator`'s edit gate or `ctx_execute`. Keep enabled alongside `context-mode` if you still run raw `bash`. |
| **`custom-compaction.ts`** | **Conflict with `billion-context` if auto-compaction is enabled** | Pi loads auto-discovered `~/.pi/agent/extensions/custom-compaction.ts` *before* `billion-context` and does not short-circuit `session_before_compact` on `{ compaction }`. Above Pi's threshold (`255.6k` on a `272k` window), `custom-compaction.ts` runs an expensive uncached summarizer call on every turn, only for `billion-context` to cancel and discard it—causing an infinite cancel-loop and severe wall-time/token waste. | Set `"compaction": { "enabled": false }` in Pi `settings.json` while `billion-context` is active (stops threshold/overflow auto-compaction completely while keeping manual `/compact` working), or disable `custom-compaction.ts`. |
| **`pi-cache-optimizer`** | Mostly bypassed on virtual models | Skips skill compression, `<session-overview>` stripping, and affinity headers on native virtual models (`pi.registerVirtualModel()`). Its `prompt_cache_key` fallback targets `openai-completions`, whereas Pi core already owns `prompt_cache_key` on `openai-responses`. | Remove unless you rely on its footer stats, `PI_CACHE_RETENTION=long` 400-gate, Anthropic TTL repair, or zero-price warming for local models (or explicitly test enabling `virtual-rewrite`). |

### Detailed notes & workarounds

- **`billion-context` (`compress` & `acp_delegate`):**
  - **Virtual-model context window & `272k` ceiling:** Even though `pi-orchestrator` sets each virtual pair's `contextWindow` and `maxTokens` to the lower of its backing models, `billion-context` rejects `x-bili-plugin-context-window` whenever `x-bili-plugin-model` (`astra-luna`) does not match the wire model (`chatgpt/gpt-6-luna`), falling back to its built-in registry snapshot (`1,050,000` for GPT-6 models) and leaving its `75%` `maxContextLimit` pressure band disabled. Running `/orchestrator-tune-plugins` syncs your backing models' real `{ context, output }` limits into `billion-context.json` (`providers[<origin>].models`, capped to the lower window of the active pair when selected) so `billion-context`'s pressure thresholds (`75%` = `204k` on a `272k` window) fire using actual billed tokens (including encrypted reasoning).
  - **Cache reuse at handoff.** Pi omits another model's reasoning blocks and can normalize tool call IDs. Compression can also rewrite the history a returning model previously saw. In one 452-call Astra/Luna implementation run, token-weighted cache reads were 99.15% on 419 ordinary continuations, 74.98% on 25 model changes and 9.54% on seven calls immediately following compression. The first call was counted separately. Astra reused 21.43% on five returns with intervening compression versus 78.65% on seven returns without it. The sample does not isolate cache expiry or provider routing. Keep the system prompt and tools stable across phases and avoid unnecessary replans.
  - **Asymmetric cache busts:** By default `compress.nudgeGrowthTokens` is a flat `50000` tokens regardless of model context window. On a `272k`-token window, `50000` fires too early and invalidates the planner's cached prefix on the next Plan turn (~80× input token price ratio), whereas values `>=180000` can allow context to cross `266k–272k` where Pi clamps `max_output_tokens` down to a few hundred tokens (`stopReason: "length"`). Setting `compress.nudgeGrowthTokens` to `120000`–`140000` (default `130000` via `/orchestrator-tune-plugins`) balances cache preservation with compressing before the `272k` output clamp.
  - **Fold reconciliation & vanished recent edits (`compress.reconcile: "off"`):** On cross-model `litellm` pairs, Pi's `pi-ai` normalizes cross-model `toolCallId`s (`|` → `_`, 64-char truncation) on every phase switch. With `billion-context`'s default `compress.reconcile: "repair"`, twin/hash re-anchoring on colliding boilerplate tool results (such as `"Successfully replaced 1 block(s)..."` or `"(no output)"`) can stretch historical fold blocks forward over brand-new executor `edit` turns, making the returning planner think workspace files changed externally. Setting `compress.reconcile: "off"` (applied by `/orchestrator-tune-plugins`) disables fold re-anchoring so recent edits are never silently folded away (trade-off: previously compressed tool turns whose IDs drift across models may unfold back onto the wire instead).
  - **Delegate notifications, reload safety & trailing wakeups:** `pi-orchestrator`'s `isDelegateNotice()` (`router.js`) preserves the active `execute` phase for structured `billion-context:delegate-notification` messages as well as single, batched (`[acp_delegate] N delegates finished (...)`), and recovery-prefixed user envelopes—including after `/reload` while branch state is in `execute`. Setting `pi.subagents.displayUsage: "merged"` folds usage summaries into tool results instead of injecting a separate `— usage summary` user message that can occasionally wake the planner for a redundant trailing turn.
  - **Pending-delegate block-once guard & prompt gating:** When `acp_delegate` is loaded, `delegates.js` tracks active background runs and blocks `request_plan_review` once per unchanged pending set (and checks edits and commands individually, including those inside Codemode, so parallel reviewer waits can finish), clearing runs on terminal `acp_delegate_wait`/`acp_delegate_cancel` results, completion notifications, recovery prefixes, or reading `<runId>.out` (for read-suppressed runs). If `acp_delegate` is not loaded in a session, review-delegate prompt clauses are omitted automatically.
  - **Compaction suppression & `custom-compaction.ts` cancel-loop:** When `billion-context` owns compaction, its `session_before_compact` hook returns `{ cancel: true }` for `threshold`/`overflow` events. Because Pi runs auto-discovered `~/.pi/agent/extensions/custom-compaction.ts` *before* package extensions and only short-circuits on `{ cancel: true }`, leaving `"compaction": { "enabled": true }` with both extensions active causes `custom-compaction.ts` to run an uncached summarizer on every turn above threshold only for `billion-context` to discard it (and `billion-context`'s proxy can even trap the summarizer call in multi-round loops). Set `"compaction": { "enabled": false }` in Pi `settings.json` (which `/orchestrator-tune-plugins` does automatically when `billion-context` is detected)—manual `/compact` still works. Note that setting `"passthrough": true` alone in `billion-context` disables compression without turning off `ownsCompaction()`. If you want `acp_delegate` without `billion-context`'s compression layer, either swap in a standalone subagent extension (such as `billion-context-pi-subagents`) or test `BILI_NATIVE_PI=0`.

- **`context-mode` (upstream `mksglu/context-mode`, v2):**
  - **Runtime requirement & fork note:** Upstream `context-mode` v2 (`2.2.21+`) runs in-process with zero runtime dependencies (using built-in `node:sqlite`) and hard-enforces **Node `>=24.15.0`** (`NODE_TOO_OLD` on Node 22). The older `pi-context-mode` fork (`1.0.170`) supports Node 22 but is unmaintained and spawns a separate `better-sqlite3` MCP subprocess; when upgrading from `1.x`, update tool references (`ctx_execute_file` → `ctx_execute` with `file`, `ctx_batch_execute` → `ctx_batch`, `ctx_fetch_and_index` → `ctx_index` with `url`) and remove legacy `~/.pi/context-mode/` once verified.
  - **Un-ranged `read` gating:** In Pi, upstream v2 blocks un-ranged `read` calls on non-media files `>16 KB`, redirecting the model to `ctx_execute` or a ranged `read` (`offset`/`limit`). Oversized `bash` outputs are allowed to run and then spooled/summarized in `tool_result`.
  - **Exempt `codemode` from `tool_result` truncation:** Because `context-mode` v2 aggressively spools/truncates large `tool_result` payloads (down to `~200–250 B` with `ctx_search` hints), it can defeat Pi's built-in `codemode` batched reads and `api()` lookups, forcing extra planner turns. Exempt `codemode` in Pi's `settings.json`: `"contextMode": { "excludeTools": ["codemode"] }`.
  - **Project-root confinement:** `ctx_execute({ file })` rejects paths outside the workspace containment root, including `acp_delegate` output files written under `/tmp/acp-delegate/` (Pi's adapter does not populate `hostRoots`). Read those files with Pi's `read` tool instead.
  - **Masked `exit=1` soft-fail & `ctx_search` prompt gating:** For shell runs with `exitCode === 1` and empty stderr (e.g. stderr redirected via `2>&1` or `2>/dev/null`), `context-mode` returns `isError: false` while prepending `exit 1 · <N> B`. `pi-orchestrator`'s `isToolFailure()` detects leading `exit <N> · ` headers on `ctx_execute` results so non-zero failures count toward both consecutive-round and `commandFailures` stall thresholds (catching `edit → fail` thrash loops while resetting cleanly on any passing command in normal TDD red-green cycles). Truncated-output `ctx_search` guidance is included only when `ctx_search` is active in the session.
  - **Storage layout:** Stores one SQLite DB per project under `~/.context-mode/projects/<hash>/context.db` (configurable via `CONTEXT_MODE_DATA_DIR`), rather than per-session DB files.

- **`pi-lsp` & `rtk.ts`:**
  - `pi-lsp` appends diagnostics as text/custom entries rather than setting `isError: true`, so advisory type diagnostics do not increment `pi-orchestrator`'s stall counter unless a follow-up `type-check` or `build` command fails.
  - `rtk.ts` only rewrites `bash` tool calls in `tool_call` (it does not alter commands inside `ctx_execute`), and Pi records the original pre-rewrite command in session JSONLs.

## Troubleshooting

| Symptom | Fix |
| --- | --- |
| No Orchestrator models appear | Confirm Pi 1.10.0+ and Node.js 22, then run `/reload`. |
| `No stable <provider> model found` | Confirm the backing provider (`litellm`, `openai-codex`, or `anthropic`) is logged in and exposes matching stable GPT or Claude model IDs. |
| An older model version stays selected | Run `/orchestrator-refresh` to pick up newly added stable versions. |
| An edit is blocked with a Plan mode message | Plan mode refuses `edit`, `write`, and `apply_patch` until the planner hands off with `exit_plan_mode`. |
| `Execution limit reached` | Raise or remove the handoff cap with `/orchestrator-limit unlimited` (or `PI_ORCHESTRATOR_MAX_ATTEMPTS`). |

> [!WARNING]
> **This extension is not a sandbox.** Plan mode blocks Pi editing tools (`edit`, `write`, `apply_patch`), including nested `codemode` calls, while permitting observational Bash and Context Mode commands. Use Pi permissions or an isolated environment if you need OS-level write isolation.

For state-machine details, branch behavior, and developer test instructions, see the [technical reference](docs/reference.md).
