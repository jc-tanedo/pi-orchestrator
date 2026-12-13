# Pi Orchestrator

**Choose one model in Pi or Paseo. Route planning, execution, and review to the LiteLLM models you choose for each role.**

[Experimental release](https://github.com/jc-tanedo/pi-orchestrator/releases/tag/v0.2.0-experimental.1) · [Quick start](#quick-start) · [Model pairs](#model-pairs) · [Commands](#commands) · [Paseo](#paseo) · [How it works](#how-it-works) · [Evaluation](#evaluation)

A question can end with a direct answer. A code change can go through a planner, an executor, and a reviewer without you switching models or copying context between sessions. For example, with **Astra / Luna**, Astra plans the change, Luna implements it, and Astra checks the result against your request.

> [!IMPORTANT]
> **Experimental.** Live performance and review quality are still under evaluation. The tool guard is not a security sandbox. Read-only use of Bash and Codemode depends on model instructions. Disable these tools in Pi if shell commands must not change files or external state.

## Quick start

Tested with **Pi 1.10.0** and **Node.js 22**. Pi supplies the extension imports. Your Pi catalog must include stable models for the [pair](#model-pairs) you select under the `litellm` provider.

**1. Install over HTTPS** to follow the default branch:

```sh
pi install git:github.com/jc-tanedo/pi-orchestrator
```

<details>
<summary>Pin the experimental release instead</summary>

```sh
pi install git:github.com/jc-tanedo/pi-orchestrator@v0.2.0-experimental.1
```

</details>

**2. Start a new Pi session** or run `/reload` in an existing one. Select `orchestrator/astra-astra` in the model picker if Astra is available. Leave effort at **Medium** and execution mode at **Auto** for a first run.

**3. Try a read-only task** in a project:

```text
Which command runs this project's tests? Show me where it's defined, but don't run it.
```

After the answer, inspect the model calls, timing, and token counts:

```text
/orchestrator-stats
```

## Model pairs

The first model plans and reviews. The second executes and runs parallel tasks. Pi keeps the same virtual model selected throughout the request.

| Model ID | Planner and reviewer | Executor and workers |
| --- | --- | --- |
| `orchestrator/astra-astra` | Astra | Astra |
| `orchestrator/astra-luna` | Astra | Luna |
| `orchestrator/sol-luna` | Sol | Luna |
| `orchestrator/astra-sol` | Astra | Sol |

### Reasoning effort

The effort selector sets a **ceiling**, not a fixed cost per call. Mixed pairs share five levels: `low`, `medium`, `high`, `xhigh`, and `max`. Astra / Astra reserves more reasoning effort for planning and review:

| Selection | Planner and reviewer | Executor and workers |
| --- | --- | --- |
| Low | `high` | `low` |
| **Medium** (default) | `xhigh` | `medium` |
| High | `max` | `high` |

### Model discovery

At session start, the router pins the highest numeric version matching `chatgpt/gpt-<version>-<family>` for each role. Preview, experimental, and other suffixed IDs do not qualify. If a required family has no stable match, the request fails with an explicit error.

The picker shows the pinned versions. Run `/orchestrator-refresh` to refresh LiteLLM and repin without starting a new session. In Paseo, refresh the Pi provider catalog as well to update cached labels. Existing LiteLLM aliases remain separate options.

## Commands

Run these commands inside Pi. **Execution mode** controls worker use independently of the model pair and reasoning effort.

| Mode | Command | Worker behavior |
| --- | --- | --- |
| **Auto** (default) | `/orchestrator-mode auto` | Use workers when the expected time savings justify startup. |
| Sequential | `/orchestrator-mode sequential` | Disable parallel workers. |
| Parallel | `/orchestrator-mode parallel` | Prefer workers for eligible independent tasks. |

| Task | Command |
| --- | --- |
| Show the last request and session totals | `/orchestrator-stats` |
| Inspect raw counters by phase | `/orchestrator-stats json` |
| Refresh the catalog and repin versions | `/orchestrator-refresh` |
| Show the execution attempt limit | `/orchestrator-limit` |
| Set a positive limit or allow unlimited attempts | `/orchestrator-limit 3` or `/orchestrator-limit unlimited` |
| Choose a direct model for follow-up suggestions | `/orchestrator-followup model` |
| Control follow-up suggestions | `/orchestrator-followup on`, `/orchestrator-followup off`, or `/orchestrator-followup toggle` |

## Paseo

The optional [Paseo companion plugin](paseo-plugin/OVERVIEW.md) adds **Execution** and **Auto follow-up** controls to the composer. Install it from a local checkout on the daemon that hosts your Pi agent:

```sh
paseo plugin install /path/to/pi-orchestrator/paseo-plugin
```

Both the Pi extension and the companion plugin must be installed. Paseo stores the mode in agent metadata and syncs it to Pi through a per-agent file. On narrow screens, look in the composer overflow menu.

### Follow-up suggestions

Suggestions are **off by default**. Choose a direct Pi model before enabling them. The selected provider receives text from the latest user request and assistant reply to generate a suggestion. Accepting a suggestion fills an empty draft for editing. It never sends a message or overwrites a draft.

- **Paseo:** Select the suggestion above the composer.
- **Interactive Pi:** Press **Tab** or **Right Arrow** to accept the dimmed text after the cursor. Settings persist per session branch.

Native Pi sends bounded excerpts of the latest user message and visible assistant text, excluding structured reasoning and tool calls. The user message may include expanded skills or prompt templates. Generation times out after 18 seconds and stops when a new turn begins.

## How it works

| Stage | Responsibility |
| --- | --- |
| **Plan** | Answer directly when possible. Otherwise identify constraints, choose an approach, and define how to verify it. |
| **Execute** | Check assumptions, implement the authorized change, and report evidence. Return blockers or missing permissions to the planner. |
| **Review** | Compare the result with the original request, inspect remaining risks, and either request a specific correction or deliver the answer. |

An exact request to run `npm test` or `node --test` can skip planning when Bash is enabled. Only the requested command and a handoff are allowed on that route. A tool failure returns the request to planning.

<details>
<summary><strong>Adaptive effort, fast paths, and completion reports</strong></summary>

The router uses request text and tool results without a separate classification call. Simple greetings and status questions use low effort. After successful file inspections, planning and execution typically use at most medium effort, or low after `ls` and `find`. Workers keep the executor preset.

Design work, migrations, explicit reviews, long instructions, errors, and retries retain the role ceiling. High risk, unresolved decisions, uncertainty, tool errors, parallel dispatch, multiple edited paths, or stale checks prevent shortcut completion. Compound shell commands can obscure risk.

On the first `orchestrator_handoff`, the planner can set `fastPath=true` for an authorized, low-risk operation. The executor can then finish directly at low effort after a successful inspection. A successful call does not prove the intended outcome; the executor must judge the evidence. An explicit completion handoff still requests review.

The executor can correct regressions it introduced within scope, but reports unrelated issues without fixing them. A normal completion handoff includes `report`, `complete=true`, and six arrays of strings in `evidence`: `changes`, `acceptanceCriteria`, `verification`, `unverified`, `risks`, and `blockers`.

Setting `evidence.routine=true` allows a low-effort first review when criteria and verification are present, the last tool round succeeded, and there are no gaps or risks. Blockers return to planning. Complex, incomplete, or legacy reports receive the role ceiling. Outside the fast path, a plain executor reply still triggers review and may appear before the final answer.

</details>

<details>
<summary><strong>Incremental verification and focused review</strong></summary>

Within a request, the router tracks successful standalone Bash checks: `node --test`, `npm test`, `npm run test`, `pytest`, `python -m pytest`, and `cargo test`. It compares Git status, branch, and file metadata after checks, on edits, and at review. A rerun updates the record; a failed check invalidates the previous pass.

Reuse is advisory. The executor can reuse a result when inputs still match, or after changes limited to `README.md` or Markdown under `docs/` if the check is independent of those files. Explicit rerun requests take priority. No command is suppressed.

Missing Git state, conflicts, large status reports, and unsupported files make reuse uncertain. Ignored files, environment changes, and external services need separate consideration.

Review starts with acceptance criteria, excerpts from Pi edits, write paths, changes since the first tracked check, and verification gaps. Shell edits and earlier changes may be missing, so the reviewer can inspect the diff further.

</details>

<details>
<summary><strong>Tool access and recovery</strong></summary>

Planners and reviewers can inspect with enabled `read`, `grep`, `find`, `ls`, `bash`, and `codemode` tools. Other direct tools, including `edit` and `write`, are hidden and blocked even through Codemode. This does not prevent shell side effects.

Identical failed calls are blocked. Equivalent errors across attempts prompt a strategy change. Two consecutive executor rounds with tool errors return to planning; a successful round resets that counter.

After two returns to planning without a successful edit or write, the planner must change the plan or report the blocker. This comparison uses normalized text and can miss paraphrases. Completion, a successful edit or write, or a new request resets this tracking.

Each successful planner-to-executor handoff counts as an attempt. The count resets per request. Set `PI_ORCHESTRATOR_MAX_ATTEMPTS` to a positive integer or `unlimited` (default). Invalid environment values warn and fall back to unlimited. `/orchestrator-limit` changes apply to the current Pi process; invalid arguments leave the limit unchanged.

</details>

<details>
<summary><strong>Parallel workers and file ownership</strong></summary>

`orchestrator_parallel` runs up to **five independent tasks** in fresh Pi sessions using the pinned executor model. Each worker receives `sharedContext` (up to 3,000 characters) plus its own task, `files`, and `deliverable`.

- Planners and reviewers can dispatch only read-only workers with `read`, `grep`, `find`, and `ls`.
- Execution workers can use coding tools. Multiple editing workers must declare disjoint files. Overlapping normalized paths are rejected before launch, but assignments do not isolate the filesystem or resolve symlinks.
- Workers have separate transcripts and no extensions. They do not inherit the parent transcript, extension lifecycle, or Billion Context state. Cancellation propagates to workers.
- Each worker reuses a private random session ID across tool rounds. Pi forwards it as a provider cache hint, not a guarantee. Additional model calls can increase latency and quota use.

</details>

<details>
<summary><strong>Context management and performance statistics</strong></summary>

Shared instructions and common tool declarations appear first in stable order. Cache reuse depends on provider support.

For requests older than the two most recent ones, the provider view shortens successful file inspections over 8,192 characters and plans over 2,048 characters followed by a completion handoff. User messages, errors, checks, completion evidence, and open plans are preserved. The saved transcript is unchanged.

Shortening turns off automatically when Pi registers Billion Context's `/acp` command. For other compressors, set `PI_ORCHESTRATOR_CONTEXT=off`.

`/orchestrator-stats` keeps counters in memory by model pair and selected effort. Reloading the extension resets them. Use `/orchestrator-stats json` for per-phase cache reads and input tokens.

| Metric | Interpretation |
| --- | --- |
| Phase time | Includes tool waits. Worker time overlaps the dispatching phase. |
| Calls | Counts assistant responses, including workers. Worker calls are also shown separately. |
| Cache share | Cache reads divided by the sum of uncached input, cache reads, and cache writes. |
| Reasoning tokens | Sum of provider-reported values, when available. |

</details>

## Evaluation

Compare direct Pi and orchestration from a local checkout. Each scenario uses two fresh temporary Git repositories with matching JSON route and link fixtures.

### Offline comparison

```sh
npm run --silent evaluate
```

The scripted provider validates the harness and grading without inference requests. Its actions and token counts are fixtures, **not measurements of live model quality or speed**.

### Live comparison

Set `DIRECT_MODEL_ID` to a configured LiteLLM model ID and choose a pair in your local Pi catalog. This example runs one bug-fix scenario and **consumes inference quota**:

```sh
npm run --silent evaluate -- --live --direct="$DIRECT_MODEL_ID" --pair=astra-astra --effort=medium --case=bug
```

Omit `--case` to run all eight scenarios: `question`, `git`, `bug`, `feature`, `refactor`, `multi`, `ambiguity`, and `recovery` (malformed JSON).

<details>
<summary>Isolation and interpreting the JSON report</summary>

Live mode uses Pi's configured catalog but disables discovered extensions, context files, skills, and MCP. The tool guard limits file calls to two fixture paths and Bash to `git status --short`. This is not OS-level isolation. Temporary repositories remain at the paths listed in the report.

Each row records elapsed time, calls, reported reasoning tokens, cache share, tool errors, execution attempts, criteria satisfied, and regressions. First-attempt success means acceptance without a tool error or second delegation. A question mark in the final answer is only a proxy for clarification.

A failed acceptance check produces a nonzero exit code. Repeat both variants before drawing conclusions about performance or quality.

</details>

## Development

Install from the checkout and confirm model discovery:

```sh
pi install "$PWD"
pi --list-models orchestrator
```

Pi continues to use the checkout. Start a new session after code changes.

Run the offline test suite:

```sh
npm test
```

Tests use isolated Pi RPC sessions, scripted providers, and temporary directories. They cover routing, model selection, effort, tool restrictions, recovery, worker concurrency and cancellation, and follow-up suggestions. They exercise real Bash and Codemode calls without live inference. The Paseo plugin is typechecked separately and is not installed into the daemon by the suite.

To compare identical scripted workloads with and without the fast path:

```sh
node --test --test-name-pattern='benchmark routine' test/rpc.test.mjs
```

This reports model calls, effort, and shared system-prompt prefix length. Use live statistics for actual latency and cache hits.
