<p align="center"><img src="assets/orchestrator-banner.svg" alt="Pi Orchestrator: one model plans with editing tools blocked, and another executes and replies directly." width="100%"></p>

<p align="center"><sub>Inspired by Gemini Orchestrator · Built using a mix of ChatGPT and Gemini.</sub></p>

In [Pi](https://pi.dev/), an orchestrator virtual model splits each coding turn into two phases: a stronger **planner** designs and adapts the approach while editing tools are blocked, and a faster **executor** implements, verifies, and answers you directly—handing back only on blockers or repeated failures.

[Releases](https://github.com/jc-tanedo/pi-orchestrator/releases) · [Quick start](#quick-start) · [Architecture](#architecture) · [Results](#real-world-results) · [Model pairs](#choose-your-pair) · [Commands](#commands-and-configuration) · [Troubleshooting](#troubleshooting)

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

Key design choices:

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

Run `/orchestrator-create`, choose a planner and an executor from available direct models, and enter a name such as `My Team` to select `orchestrator/my-team` in `/model`. Custom pairs save exact `provider/model` IDs in `orchestrator-pairs/` under Pi's agent directory and can mix providers or repeat the same model. Use `/orchestrator-pairs` to inspect or update saved pairs.

<details>
<summary>Reasoning effort and planner-dictated executor effort</summary>

When calling `exit_plan_mode`, the planner can optionally pass `effort` (`low`, `medium`, or `high`) to tune executor reasoning effort per handoff:

- **`low`:** Mechanical edits already spelled out in the plan, git/release commands, routine status/config checks, or predefined verification.
- **`medium`:** Standard multi-file implementation, refactors, red-green TDD cycles, or straightforward debugging.
- **`high`:** Complex or open-ended debugging, tricky invariants/state machines/binary formats, or retrying after a stall or `[plan review]`.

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
| `/orchestrator-pairs` | List and edit saved custom pairs. |
| `/orchestrator-limit` | Show or set the maximum planner-to-executor handoffs per user request (`<N>` or `unlimited`). |
| `/orchestrator-stall-limit` | Show or set consecutive executor tool failures before returning to Plan mode (`<N>` or `unlimited`, default `5`). |
| `/orchestrator-stats` | Show timing, calls, handoffs, blocks, errors, and cache share by pair/thinking level and phase (`json` for raw output). |
| `/orchestrator-refresh` | Refresh orchestrator model versions from configured providers (`litellm`, `openai-codex`, `anthropic`). |
| `PI_ORCHESTRATOR_MAX_ATTEMPTS` | Optional environment variable setting the default per-request handoff cap (positive integer or `unlimited`, default `unlimited`). |
| `PI_ORCHESTRATOR_STALL_LIMIT` | Optional environment variable setting the default consecutive-failure stall threshold (positive integer or `unlimited`, default `5`). |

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
