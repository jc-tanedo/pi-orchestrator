<p align="center"><img src="assets/orchestrator-banner.svg" alt="Pi Orchestrator model flow: one model plans, another implements, and the first reviews." width="100%"></p>

<p align="center"><sub>Inspired by Gemini Orchestrator.</sub></p>

In [Pi](https://pi.dev/), one model can handle all three steps. With a model pair, the first model plans and reviews the changes, and the second implements them.

[Releases](https://github.com/jc-tanedo/pi-orchestrator/releases) · [Quick start](#quick-start) · [Workflow](#the-workflow) · [Model pairs](#choose-your-pair) · [Controls](#commands-and-controls) · [Paseo](#paseo)

> [!WARNING]
> **Experimental.** Requires Pi 1.10+, Node.js 22, and a configured `litellm` provider.

![Scripted Pi-style walkthrough showing Astra planning, Luna implementing, and Astra reviewing. Responses are illustrative, not live model output or test results.](assets/orchestrator-demo.gif)

<p align="center"><sub>Illustrative scripted interaction; responses are not live model output.</sub></p>

<details>
<summary>Open the still image</summary>

![Still image of the illustrative Pi Orchestrator walkthrough at the review step. The sample response is scripted.](assets/orchestrator-cover.png)

</details>

## Quick start

**Before you begin:** Pi 1.10.0 and Node.js 22. Paseo is optional. Custom pairs can use any direct models available in Pi. For the four built-in pairs, configure the `litellm` provider in Pi (see the [Pi provider docs](https://github.com/badlogic/pi-mono/blob/main/packages/coding-agent/docs/providers.md)) with stable Astra, Sol or Luna models. Model IDs must match `chatgpt/gpt-<numeric-version>-<family>`; for example, `chatgpt/gpt-6.3-astra`. Preview builds and arbitrary aliases are not supported.

1. Confirm Pi can see your models:

   ```sh
   pi --list-models
   ```

2. Install the extension over HTTPS (no SSH key required):

   ```sh
   pi install git:github.com/jc-tanedo/pi-orchestrator
   ```

   To pin the current experimental release instead:

   ```sh
   pi install git:github.com/jc-tanedo/pi-orchestrator@v0.2.0-experimental.8
   ```

3. Run `/reload`, open `/model`, and choose an `orchestrator` model pair. Start with **Astra / Luna**; if only Astra is available, choose **Astra / Astra**.

This is Pi's actual model picker, captured with an isolated scripted catalog. The entries are fixture data, not a live availability claim.

![Pi 1.10.0 model picker with the Orchestrator Astra / Luna pair selected above example LiteLLM catalog entries. Captured offline with fixture models, not a live model listing.](assets/pi-model-picker.png)

Now ask for work as usual. To return to a single model, select it in the same model picker.

## The workflow

The first model answers questions and decides when to delegate. For a coding task, it scopes the request, the second model implements and checks the change, and the first model reviews the completion evidence. Straightforward, low-risk tasks can take a shorter verified path.

| Role | What it does |
| --- | --- |
| **Planner / reviewer** | Clarifies scope, sets acceptance criteria, and checks the outcome against the request. |
| **Executor** | Makes the planned changes, runs relevant checks, and reports evidence. |
| **Workers** | Optionally handle independent work in parallel when the task benefits from it. |

Substantial implementation requests go to the executor and receive an independent review; approval-only follow-ups retain the original scope. Routine tasks may stay with the planner. A question such as “Where are the order filters defined?” can get a direct answer. For a change, try a concrete request such as:

> Add a CSV export to the orders page. Keep the current filters and column order, and cover empty results.

## Choose your pair

| Pi model | Plans and reviews | Implements and runs workers |
| --- | --- | --- |
| `orchestrator/astra-astra` | Astra | Astra |
| `orchestrator/astra-luna` | Astra | Luna |
| `orchestrator/sol-luna` | Sol | Luna |
| `orchestrator/astra-sol` | Astra | Sol |

For built-in pairs, the newest matching stable model version is selected when a session starts. It stays fixed for that session; start a new one or run `/orchestrator-refresh` to pick up a newer catalog version.

### Custom pairs

Run `/orchestrator-create`, choose a planner and an executor, then enter a name such as `My Team`. Select `orchestrator/my-team` in `/model`. You can mix providers or choose the same model twice. Both providers may receive conversation context and tool results.

The planner also reviews; the executor runs workers. Both use the selected effort limit, subject to model support. Custom pairs save exact provider/model IDs in `orchestrator-pairs/` under Pi's agent directory, not credentials. They do not track newer versions. Use `/orchestrator-pairs` to list pairs, replace unavailable models, or change assignments. Confirm to save, or cancel to leave the pair unchanged.

<details>
<summary>Reasoning effort for Astra / Astra</summary>

The effort setting is an upper limit; simple requests may use less. With the same-model pair, the planner and reviewer can use more reasoning than the executor:

| Pi effort | Planning and review | Implementation and workers |
| --- | --- | --- |
| Low | `high` | `low` |
| Medium | `xhigh` | `medium` |
| High | `max` | `high` |

For mixed pairs, the selected effort limit applies to both roles.

</details>

## Commands and controls

Execution mode affects parallel work, not your model pair or reasoning effort.

| Command | Effect |
| --- | --- |
| `/orchestrator-create` | Choose two models and name a new pair. |
| `/orchestrator-pairs` | List and edit saved custom pairs. |
| `/orchestrator-mode auto` | Let the model decide when parallel work is worthwhile (default). |
| `/orchestrator-mode sequential` | Keep work in the main conversation without parallel workers. |
| `/orchestrator-mode parallel` | Prefer up to five workers for independent tasks. |
| `/orchestrator-limit` | Show the current delegation-attempt limit. |
| `/orchestrator-limit 3` | Limit the executor to three delegations for the request. This is not a token or spending cap. |
| `/orchestrator-limit unlimited` | Restore the default: no attempt limit. |
| `/orchestrator-stats` | Show timing, calls and token usage for the last request and session; add `json` for raw counters. |
| `/orchestrator-refresh` | Refresh the LiteLLM catalog and select the latest matching versions. |

Statistics are collected automatically in memory and reset when Pi reloads the extension. Planning, review and parallel workers may add latency and model usage.

> [!WARNING]
> **This extension is not a sandbox.** Planners can use any tool enabled by Pi, including edits, writes, Bash and Context Mode. Reviewers are limited to read-only inspection tools and approved Bash commands. Workers share the filesystem, and these checks are not an OS-level security boundary. Use Pi permissions or an isolated environment if you need to prevent file or external-service changes.

## Paseo

Paseo is optional. Install the extension in the Pi environment used by your agent. The [Paseo companion plugin](paseo-plugin/OVERVIEW.md) adds **Execution** and **Auto follow-up** controls to the composer; on narrow screens, find them in the overflow menu.

On the Paseo daemon host, install the companion from your local checkout:

```sh
paseo plugin install /path/to/pi-orchestrator/paseo-plugin
```

<details>
<summary>Optional auto follow-up suggestions</summary>

Auto follow-up is off by default. When enabled, the selected provider uses your latest request and assistant reply to suggest a next message. Accepting a suggestion fills an empty draft; it never sends the message or replaces a non-empty draft. In Pi, choose a direct model with `/orchestrator-followup model`, then use `/orchestrator-followup on` or `/orchestrator-followup off`. Press **Tab** or **Right Arrow** to accept. In Paseo, choose a model under **Auto follow-up** and select a suggestion above the composer.

</details>

## Troubleshooting

| Symptom | Try this |
| --- | --- |
| No Orchestrator models appear | Confirm Pi 1.10.0+, Node.js 22 and the Pi environment; run `/reload`. In Paseo, check the daemon host. |
| `No stable LiteLLM model found` | Confirm the provider is named `litellm`, and that its model IDs match the required family format. Both models in a mixed pair must be available. |
| An older model version is selected | Run `/orchestrator-refresh`. In Paseo, refresh the Pi provider catalog too. |
| A planner makes a direct change instead of delegating | Planners can use enabled tools directly. Ask for a handoff when you want the executor and reviewer workflow. |

For implementation details, verification behavior, worker limits, context management and development notes, see the [technical reference](docs/reference.md).