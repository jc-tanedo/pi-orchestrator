# Pi Orchestrator reference

[Installation and usage](../README.md)

## How it works

| Stage | Responsibility |
| --- | --- |
| **Plan** | Answer directly when possible. Otherwise identify constraints, choose an approach, and define how to verify it. |
| **Execute** | Check assumptions, implement the authorized change, and report evidence. Return blockers or missing permissions to the planner. |
| **Review** | Compare the result with the original request, inspect remaining risks, and either request a specific correction or deliver the answer. |

An exact request to run `npm test` or `node --test` can skip planning when Bash is enabled. Only the requested command and a handoff are allowed on that route. A tool failure returns the request to planning.

<details>
<summary><strong>Adaptive effort, fast paths, and completion reports</strong></summary>

The router uses request text and tool results without a separate classification call. Simple greetings and status questions use low effort. After successful file inspections, planning and execution typically use at most medium effort, or low after `ls` and `find`. Approved read-only Bash and Codemode inspections also lower subsequent effort. Workers keep the executor preset.

Design work, migrations, explicit reviews, long instructions, and retries use the role preset. A failed execution raises effort by one level per failed round, up to two steps above the preset or the model maximum. Low effort stays low. A successful tool round restores the preset. Policy denials alone do not raise effort. High risk, unresolved decisions, uncertainty, tool errors, parallel dispatch, multiple edited paths, or stale checks prevent shortcut completion. Compound shell commands can obscure risk.

A leading Paseo chat history summary stays in context but does not set the effort for the new question. Direct command routing still requires an exact standalone request.

Switching orchestrator pairs mid-request preserves the active role, progress, and attempt count. A new user request starts fresh.

On the first `orchestrator_handoff`, the planner can set `fastPath=true` for an authorized, low-risk operation. Use `decisions` for settled choices and `openDecisions` for outstanding questions. Omit `uncertainty` when there is none; `None` and `N/A` are also treated as empty. Work listed as unverified in the plan is expected work, not a completion gap. The executor can then finish directly at low effort after a successful inspection, including a successful foreground Context Mode `ctx_execute`. Tool errors, nonzero-exit output, background or timed-out partial output, and stale-check evidence still force review. A successful call does not prove the intended outcome; the executor must judge the evidence. An explicit completion handoff still requests review.

The executor can correct regressions it introduced within scope, but reports unrelated issues without fixing them. A normal completion handoff includes `report`, `complete=true`, and six arrays of strings in `evidence`: `changes`, `acceptanceCriteria`, `verification`, `unverified`, `risks`, and `blockers`.

Setting `evidence.routine=true` allows a low-effort first review when criteria and verification are present, the last tool round succeeded, and there are no gaps or risks. Blockers return to planning. Complex, incomplete, or legacy reports receive the role ceiling. Outside the fast path, a plain executor reply still triggers review and may appear before the final answer.

</details>

<details>
<summary><strong>Incremental verification and focused review</strong></summary>

Within a request, the router tracks successful standalone Bash checks: `node --test`, `npm test`, `npm run test`, `pytest`, `python -m pytest`, and `cargo test`. It compares Git status, branch, file metadata, npm’s local install record, and selected runtime settings after checks, on edits, and at review. A failed, incomplete, or stale rerun invalidates the previous pass.

Reuse is advisory. The executor can reuse a result when inputs still match, or after changes limited to `README.md` or Markdown under `docs/` if the check is independent of those files. Explicit rerun requests take priority. No command is suppressed.

Missing Git state, conflicts, large status reports, and unsupported files make reuse uncertain. Other ignored files, settings outside the tracked environment variables, and external services need separate consideration.

If the executor answers before handing off, review still runs. The reviewer is instructed to give only corrections, missing results, or a brief confirmation rather than repeat the answer.

Review starts with acceptance criteria, excerpts from Pi edits, write paths, changes since the first tracked check, and verification gaps. Shell edits and earlier changes may be missing, so the reviewer can inspect the diff further.

</details>

<details>
<summary><strong>Tool access and recovery</strong></summary>

Planners and reviewers can inspect with enabled `read`, `grep`, `find`, `ls`, `bash`, and `codemode` tools. Bash is restricted to a single simple inspection command: `pwd`, `ls`, `find`, `rg`, `grep`, `cat`, `head`, `tail`, `wc`, `file`, `which`, `printf`, `echo`, `node --check`, or read-only Git `status`, `diff`, `log`, `show`, `rev-parse`, `rev-list`, and `ls-files`. `ls`, `rg`, and `grep` accept combined short flags such as `rg -in "foo|bar" README.md` only when each flag is allowed and takes no value. Shell chaining, redirection, substitutions, and options that can invoke side effects or write files are rejected. Other direct tools, including `edit` and `write`, are hidden and blocked even through Codemode. This is still not an OS-level sandbox.

Quoted arguments and combined short flags for `ls` are supported. A single RTK prefix is recognized for `ls`, `git`, and `rg`. The same argument checks apply.

When Context Mode is available, the planner and reviewer are prompted to group related inspections with `ctx_batch_execute`. Each batch allows up to five labeled commands and five batch-scoped queries. Each command must pass the Bash checks. Concurrency is capped at five, explicit timeouts at 60 seconds, and returned text at 16,000 characters. Other Context Mode tools remain execution-only. Successful `ctx_execute` results can verify an executor fast path. A planner blocked solely from calling a Context Mode tool can still request a fast path. The denial does not count as verification, and actual execution errors still require review.

The router blocks immediate retries of failed calls. Successful tool use allows a new attempt, including a test rerun after an edit. Denied calls stay blocked until a handoff or a new request. Equivalent errors across attempts prompt a strategy change. Two consecutive executor rounds with tool errors return to planning; a successful round resets that counter.

After two returns to planning without a successful edit or write, the planner must change the plan or report the blocker. This comparison uses normalized text and can miss paraphrases. Completion, a successful edit or write, or a new request resets this tracking.

Each successful planner-to-executor handoff counts as an attempt. The count resets per request. Set `PI_ORCHESTRATOR_MAX_ATTEMPTS` to a positive integer or `unlimited` (default). Invalid environment values warn and fall back to unlimited. `/orchestrator-limit` changes apply to the current Pi process; invalid arguments leave the limit unchanged.

</details>

<details>
<summary><strong>Parallel workers and file ownership</strong></summary>

`orchestrator_parallel` runs up to **five independent tasks** in fresh Pi sessions using the pinned executor model. Each worker receives `sharedContext` (up to 3,000 characters) plus its own task, `files`, and `deliverable`.

- Auto mode keeps greetings and simple status checks local. For larger tasks the model weighs independence, complexity, risk, and worker startup time.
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

`/orchestrator-stats` keeps counters in memory by model pair and selected effort. Reloading the extension resets them. `fastPathCompleted` counts verified direct completions. `fastPathRejections` counts reasons for declining a shortcut or falling back to review (for example `openDecision`, `unverified`, or `executionError`), without storing the decision text. Use `/orchestrator-stats json` for per-phase cache reads and input tokens, counts by model and tool, commands in successful batches, policy denials, and execution errors.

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
