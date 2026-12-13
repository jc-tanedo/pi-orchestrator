# Pi Orchestrator

Select one virtual model in Pi or Paseo. Pi keeps that selection while routing individual requests to LiteLLM models. The three mixed pairs expose the shared `low`, `medium`, `high`, `xhigh`, and `max` effort levels. For `astra-astra`, the effort selector sets the executor and parallel worker effort and pairs it with a higher planner and reviewer effort. Pi defaults new sessions to Medium.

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

From the checkout, install the local package and check discovery.

```sh
pi install "$PWD"
pi --list-models orchestrator
```

The checkout stays in use. Start a new session after code changes. Run `/orchestrator-refresh` to force a LiteLLM catalog refresh and repin versions on demand; without it, versions stay fixed for the session. The picker names include the versions currently pinned. In Paseo, refresh the Pi provider catalog to update its cached labels. Existing LiteLLM aliases are separate options.

To add the Execution select control in Paseo, install the local plugin from `paseo-plugin/` with `paseo plugin install /path/to/pi-orchestrator/paseo-plugin`. The plugin persists mode in agent metadata and bridges it to the running Pi process through a per-agent mode file.

## Workflow

1. Each user request starts with the planner. It can answer directly, inspect with read, grep, find and ls, or dispatch read-only parallel reviews. Other tool calls are blocked except for the handoff.
2. The planner chooses the approach and calls `orchestrator_handoff` with the goal, files or symbols in scope, non-goals, ordered edits, constraints, checks and expected results, allowed contingencies and stop conditions. The executor follows that plan in order and passes relevant constraints to workers. Planned outcomes such as an initial failing test do not require consultation.
3. At the first unexpected issue, the executor is instructed to stop before retrying or attempting a fix and call `orchestrator_handoff` with the blocked step, evidence, changes made and decision needed. Workers report blockers to their caller. The planner revises the plan or asks the user for a missing decision. This is prompt guidance, not an automatic stop on every failure. The runtime still blocks identical failed calls and triggers replanning after two consecutive executor rounds with tool errors. A successful round resets the counter.
4. When the executor finishes normally, the planner reviews the evidence and can delegate corrections. It should speak to the user as one assistant without volunteering internal handoffs or roles. Planner-to-executor attempts count each successful handoff and reset with each new user request. The limit defaults to unlimited; set `PI_ORCHESTRATOR_MAX_ATTEMPTS` to a positive integer or `unlimited` for a process default. `/orchestrator-limit` displays the active limit, while `/orchestrator-limit <positive integer|unlimited>` changes it for the current Pi process. Invalid environment values warn and fall back to unlimited; invalid command values leave the current limit unchanged.

`orchestrator_parallel` runs independent tasks in fresh Pi sessions using the pinned executor model. The planner may dispatch read-only tasks; the executor may use coding tools. Each worker has an isolated transcript and no extensions, and cancellation propagates to workers. Each worker Agent gets a private random session ID, reused for its tool rounds and forwarded through Pi's stream API so cache-aware providers can keep affinity within that worker. This is only a provider hint; cache reuse depends on upstream support. Workers do not inherit the parent session's extension lifecycle, transcript, or Billion Context state, so this does not provide the full extension-level optimizations. The hard maximum is five concurrent tasks. Each worker makes its own model requests, increasing latency and quota use; tests use a fake runner for concurrency/cancellation and make no inference requests.

Native follow-up ghost text is off by default and persists per session branch. Choose a direct model with `/orchestrator-followup model`; enable or disable it with `/orchestrator-followup on` and `/orchestrator-followup off`. After a completed Orchestrator response in interactive Pi, the selected provider receives bounded latest-user and visible assistant text, excluding structured reasoning and tool calls. Pi may expand skill commands or prompt templates into the latest user message, so this bounded text can include their expanded content rather than only what was typed. The one-line suggestion appears dimly after the cursor only while the draft is empty. Tab or Right Arrow accepts it into the draft for editing; it is never sent automatically and does not overwrite existing text. Generation has an 18-second timeout and is canceled when another turn starts.

The tool guard is a workflow control, not a security sandbox. Review quality and the decision to delegate depend on the models. The plugin does not change the selected virtual model. On narrow layouts the mode control may be in the composer overflow menu.

## Tests

```sh
npm test
```

Tests run isolated Pi RPC sessions against a scripted provider, including nested worker calls, and unit-test worker concurrency/cancellation plus follow-up extraction, model filtering, acceptance, and rendering. They verify model discovery and latest-stable selection, mode selection, independent worker contexts, effort, tool restrictions, repeated-call recovery, and switching back to a normal model. They make no inference requests. The Paseo plugin is typechecked separately and is not installed into the daemon by the test suite.
