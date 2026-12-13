# Pi Orchestrator

> **Experimental prerelease.** Use this build for real-world testing. Live model performance and quality are still under evaluation. Bash and Codemode rely on model instructions for read-only inspection.

Select one virtual model in Pi or Paseo. Pi keeps that selection while routing individual requests to LiteLLM models. The three mixed pairs expose the shared `low`, `medium`, `high`, `xhigh`, and `max` effort levels. For `astra-astra`, the effort selector sets the executor and parallel worker ceiling and pairs it with a higher planner and reviewer ceiling. Pi defaults new sessions to Medium.

| Model ID | Planner and reviewer | Executor |
| --- | --- | --- |
| `orchestrator/astra-astra` | Astra | Astra |
| `orchestrator/astra-luna` | Astra | Luna |
| `orchestrator/sol-luna` | Sol | Luna |
| `orchestrator/astra-sol` | Astra | Sol |

| Astra/Astra selector | Planner and reviewer | Executor and parallel workers |
| --- | --- | --- |
| Low | `high` | `low` |
| Medium (default) | `xhigh` | `medium` |
| High | `max` | `high` |

Execution mode is independent of the selected virtual model. In Paseo, the composer controls in `paseo-plugin/` switch Auto, Sequential, or Parallel without changing the planner/executor pair or model ID. The same controls can opt in to an automatically generated follow-up suggestion, choose a direct Pi model for generation, and insert the suggestion into an empty composer draft for editing. Native Pi supports inline ghost-text follow-ups with Tab or Right Arrow acceptance; configure it with `/orchestrator-followup on|off|toggle|model`.

## Setup

Tested with Pi 1.10.0 and Node 22. Pi supplies the extension imports. Your Pi catalog needs versioned model IDs under the `litellm` provider. At session startup, the router pins the highest numeric version whose ID exactly matches `chatgpt/gpt-<version>-<family>` for each role. Preview, experimental and other suffixed variants are excluded. If a family has no matching stable model, the request fails with an explicit error.

Install from GitHub over HTTPS to follow the default branch.

```sh
pi install git:github.com/jc-tanedo/pi-orchestrator
```

To pin this experimental build, append `@v0.2.0-experimental.1` to the package source. Start a new Pi session or run `/reload` after installation.

For local development, install from the checkout and check discovery.

```sh
pi install "$PWD"
pi --list-models orchestrator
```

The checkout stays in use. Start a new session after code changes. Run `/orchestrator-refresh` to force a LiteLLM catalog refresh and repin versions on demand; without it, versions stay fixed for the session. The picker names include the versions currently pinned. In Paseo, refresh the Pi provider catalog to update its cached labels. Existing LiteLLM aliases are separate options.

To add the Execution select control in Paseo, install the local plugin from `paseo-plugin/` with `paseo plugin install /path/to/pi-orchestrator/paseo-plugin`. The plugin persists mode in agent metadata and bridges it to the running Pi process through a per-agent mode file.

## Workflow

Each request gets the instructions and tool declarations for its current role. All roles reuse evidence and batch independent checks when safe.

1. Exact standalone requests to run `npm test` or `node --test` can go directly to the executor when Bash is active. Only that command and a handoff are permitted on this route. Tool failures return to planning. Otherwise the planner answers questions directly and investigates only enough to choose an approach. For changes, it calls `orchestrator_handoff` alone with a plan scaled to the task, including constraints and verification.
2. The executor checks assumptions, chooses routine implementation details and may correct regressions it introduces within the authorized scope. User restrictions still apply. It reports unrelated issues without fixing them. Material conflicts, missing permissions and blockers go back to planning via a handoff with evidence and a recommendation.
3. On success the executor sends a compact report through `orchestrator_handoff` with `complete=true`. The reviewer checks the original user request, reuses verification results and investigates remaining risks. It delegates concrete corrections or gives the final answer. Outside the fast path, a plain executor response still triggers review for compatibility and may be visible before the final answer.

### Effort and completion

The selector sets a ceiling per role. Short greetings and common status questions use low effort. Following successful file inspections, planning and execution use medium at most, or low for directory listings and file searches with `ls` and `find`. Errors and retries use the role ceiling. Workers retain the executor preset.

The router keeps full role effort for complex requests, including design work, migrations, explicit reviews and long instructions. The planner can flag high `risk`, unresolved `decisions` or `uncertainty` at handoff. These signals, tool errors, parallel dispatch, multiple edited paths or stale checks prevent shortcut completion. Classification uses request text and observed evidence without an extra inference. The heuristics can miss risks, especially for compound shell commands.

The planner may set `fastPath=true` on its first handoff for an authorized, low-risk operation such as publishing an already reviewed change. The executor uses low effort and can finish directly after a successful inspection round. An execution tool error or parallel dispatch cancels the shortcut. An explicit completion handoff still requests review. The planner assesses risk and the executor assesses whether the check proves success. The runtime can detect a successful tool call but cannot establish what it verified.

For normal completion, supply a short `report`, `complete=true` and `evidence` with six arrays of strings. Use `changes`, `acceptanceCriteria`, `verification`, `unverified`, `risks` and `blockers`. Blockers return to planning. Setting `evidence.routine=true` allows a low-effort first review when the report includes criteria and verification, lists no gaps or risks, and the previous tool round succeeded. Complex, incomplete and legacy reports receive the role ceiling.

### Incremental verification and review

Within one request the plugin tracks successful standalone Bash checks for `node --test`, `npm test`, `npm run test`, `pytest`, `python -m pytest` and `cargo test`. After a check, on edits and at review it uses read-only Git status, the branch and file metadata to compare tracked and untracked changes. A rerun refreshes the record. A failed check loses its previous passing status.

The executor can reuse a previous result when inputs still match. Changes restricted to README.md or Markdown under docs are candidates only when the check is independent of those files. Explicit requests to rerun checks take priority. No command is suppressed. Unavailable Git state, conflicts, large status reports and unsupported files make reuse uncertain. Ignored files, environment changes and external services need separate consideration.

Review starts with the acceptance criteria, bounded excerpts from Pi's edit results, write paths, changed paths since the first tracked check and verification gaps. These observations can be incomplete, especially for shell edits and changes before the first check. Inspect the relevant diff further when needed.

### Tool access and recovery

The planner and reviewer can inspect using active `read`, `grep`, `find`, `ls`, `bash` and `codemode` tools. Pi must already have the tools enabled. Other direct tools such as `edit` and `write` are hidden and blocked, including attempts to call them through Codemode. **Read-only Bash and Codemode use relies on model instructions.** Shell commands can still modify files or external state. Keep those tools disabled in Pi when this is unacceptable.

Identical failed calls are blocked. Equivalent errors across execution attempts prompt a strategy change. After two handoffs back to planning without a successful edit or write, the planner must change its plan or report the blocker. This check compares normalized text, so paraphrases may evade it. A completed execution, successful edit or write, or new request resets this tracking. Two consecutive executor rounds with tool errors return to planning. A successful round resets the counter. Planner-to-executor attempts count each successful handoff and reset with each new user request. The limit defaults to unlimited; set `PI_ORCHESTRATOR_MAX_ATTEMPTS` to a positive integer or `unlimited` for a process default. `/orchestrator-limit` displays the active limit, while `/orchestrator-limit <positive integer|unlimited>` changes it for the current Pi process. Invalid environment values warn and fall back to unlimited; invalid command values leave the current limit unchanged.

`orchestrator_parallel` runs independent tasks in fresh Pi sessions using the pinned executor model. Use workers for substantial independent tasks and assign disjoint files for edits. Use `sharedContext` (up to 3,000 characters) for shared requirements, file locations and findings. Each worker receives only this brief and its own task, `files` and `deliverable`. Multiple editing workers must each declare files. Overlapping normalized paths are rejected before launch. File ownership is an assignment rule, with no filesystem isolation or symlink checks. The planner and reviewer may dispatch only read-only workers, whose tools remain limited to read, grep, find and ls. Execution workers can use coding tools and adapt routine details within their assignment. Each worker has an isolated transcript and no extensions, and cancellation propagates to workers. Each worker Agent gets a private random session ID, reused for its tool rounds and forwarded through Pi's stream API so cache-aware providers can keep affinity within that worker. This is only a provider hint; cache reuse depends on upstream support. Workers do not inherit the parent session's extension lifecycle, transcript, or Billion Context state, so this does not provide the full extension-level optimizations. The hard maximum is five concurrent tasks. Each worker makes its own model requests, increasing latency and quota use; tests use a fake runner for concurrency/cancellation and make no inference requests.

### Context and measurement

Shared prompt sections precede role-specific rules, and common tool declarations come first in stable order. Cache reuse depends on provider support. The saved transcript is unchanged. For requests older than the two most recent ones, the provider view shortens large successful file inspections (over 8,192 characters) and long plans (over 2,048 characters) followed by a completion handoff. It preserves user messages, errors, checks, completion evidence and open plans. This shortening is disabled when Pi registers Billion Context's `/acp` command. For other external compressors set `PI_ORCHESTRATOR_CONTEXT=off`.

Run `/orchestrator-stats` after a task for the last request and in-memory totals by pair and selected effort. Use `/orchestrator-stats json` for raw counts including per-phase cache reads and input tokens. Phase times include tool waits. Calls count assistant responses including workers, with worker calls also shown separately. Worker time overlaps the dispatching phase. Cache share is cache reads divided by uncached input plus cache reads and writes. Reasoning counts sum provider-reported values when available. Stats keep counters only and reset on extension reload.

Native follow-up ghost text is off by default and persists per session branch. Choose a direct model with `/orchestrator-followup model`; enable or disable it with `/orchestrator-followup on` and `/orchestrator-followup off`. After a completed Orchestrator response in interactive Pi, the selected provider receives bounded latest-user and visible assistant text, excluding structured reasoning and tool calls. Pi may expand skill commands or prompt templates into the latest user message, so this bounded text can include their expanded content rather than only what was typed. The one-line suggestion appears dimly after the cursor only while the draft is empty. Tab or Right Arrow accepts it into the draft for editing; it is never sent automatically and does not overwrite existing text. Generation has an 18-second timeout and is canceled when another turn starts.

The tool guard is a workflow control, not a security sandbox. Review quality and the decision to delegate depend on the models. The plugin does not change the selected virtual model. On narrow layouts the mode control may be in the composer overflow menu.

## Comparing direct Pi and orchestration

Run the offline harness without contacting a model provider.

```sh
npm run --silent evaluate
```

Each scenario runs in two fresh temporary Git repositories with matching JSON route and link fixtures. The eight scenarios cover a question, Git inspection, a bug, a feature, a refactor, a two-file change, ambiguity and recovery from malformed JSON. The scripted provider checks the harness and grading. Its action sequence and token counts are fixtures.

For live evaluation, use a configured LiteLLM model ID and a pair available in the local Pi catalog. This sends the fixtures to the configured provider and consumes inference quota. For a single case, for example, set the shell variable DIRECT_MODEL_ID to the desired model ID first.

```sh
npm run --silent evaluate -- --live --direct="$DIRECT_MODEL_ID" --pair=astra-astra --effort=medium --case=bug
```

Omit `--case` for all eight pairs of runs. Case names are `question`, `git`, `bug`, `feature`, `refactor`, `multi`, `ambiguity` and `recovery`. Live mode uses Pi's configured catalog with discovered extensions, context files, skills and MCP disabled. The benchmark guard restricts file calls to the two fixture paths and Bash to `git status --short`. This is a tool policy, with no OS-level isolation. Temporary repositories remain available at the paths in the JSON report.

Rows include measured duration from prompt to settlement, model calls, reported reasoning tokens, cache share, tool errors, execution attempts, criteria satisfied and regressions. First-attempt success means acceptance without a tool error or second delegation. A question mark in the final answer is a proxy for clarification. Compare both variants across repeated live runs before drawing conclusions about speed or quality. A failed acceptance check sets a nonzero exit code.

## Tests

```sh
npm test
```

To compare identical scripted tool workloads with and without the fast path, run

```sh
node --test --test-name-pattern='benchmark routine' test/rpc.test.mjs
```

The benchmark reports model calls, effort and the number of common leading system-prompt characters. Use live stats for actual latency and cache hits.

Tests run isolated Pi RPC sessions against a scripted provider, including nested worker calls, and unit-test worker concurrency/cancellation plus follow-up extraction, model filtering, acceptance, and rendering. They exercise real Bash and Codemode calls in temporary directories, role-specific prompts, blocked writes and completion routing. They verify model discovery and latest-stable selection, mode selection, independent worker contexts, effort, tool restrictions, repeated-call recovery, and switching back to a normal model. They make no inference requests. The Paseo plugin is typechecked separately and is not installed into the daemon by the test suite.
