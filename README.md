# Pi Orchestrator

> [!WARNING]
> **Experimental.** Features and behavior may change between releases.
>
> **Requires LiteLLM.** A Codex sign-in in Pi alone is not enough: this extension only discovers its supported models through a Pi provider named `litellm`. Install/configure the LiteLLM plugin and a matching model catalog as described in [Before you install](#before-you-install).

Pi Orchestrator lets you use one model to plan and review a coding task and another to carry it out, all in the same [Pi](https://pi.dev/) conversation. Choose a model pair once. You don't need to switch models or copy the plan between chats.

For example, with **Astra / Luna**, you might ask:

> Add a CSV export to the orders page. Use the current filters, keep the columns in the same order as the table, and cover empty results.

Astra plans the change, Luna implements it and checks the result, and Astra reviews the work against those requirements. A question like “Where are the order filters defined?” can get a direct answer without an implementation or review step.

**Experimental** · [Releases](https://github.com/jc-tanedo/pi-orchestrator/releases) · [Installation](#installation) · [Model pairs](#model-pairs) · [Controls](#controls) · [Paseo](#paseo) · [Troubleshooting](#troubleshooting)

## Before you install

- **Pi and Node.js:** Supported setup for this release: Pi 1.10.0 with Node.js 22. Paseo is optional.
- **Model access:** Pi needs a configured provider named `litellm` with a stable model for each family in your chosen pair. The extension doesn't supply credentials or models.
- **Catalog names:** Model IDs must match `chatgpt/gpt-<version>-<family>`, for example `chatgpt/gpt-6.3-astra`. Versions are numeric. Preview builds and arbitrary aliases don't match. The four pairs below are built in; you can't substitute unrelated model IDs.

To see which models Pi can access:

```sh
pi --list-models litellm
```

## Installation

Install from the default branch over HTTPS. No SSH key is required.

```sh
pi install git:github.com/jc-tanedo/pi-orchestrator
```

To pin this prerelease instead:

```sh
pi install git:github.com/jc-tanedo/pi-orchestrator@v0.2.0-experimental.3
```

Start a new Pi session or run `/reload`. Open the model picker with `/model` and choose an `orchestrator` entry. If you have only Astra, choose **Astra / Astra**. Ask for work as you normally would. To return to a single model, select it in the same picker.

## Model pairs

| Select in Pi | Plans and reviews | Implements and runs workers |
| --- | --- | --- |
| `orchestrator/astra-astra` | Astra | Astra |
| `orchestrator/astra-luna` | Astra | Luna |
| `orchestrator/sol-luna` | Sol | Luna |
| `orchestrator/astra-sol` | Astra | Sol |

The first model handles questions and decides when to delegate. The second can finish a routine task directly after a successful check. For changes that need a separate review, say so in your request.

Pi Orchestrator selects the newest matching stable version of each family at session start. Versions stay fixed until you start a new session or run `/orchestrator-refresh`.

### Reasoning effort

The effort setting is an upper limit. Simple requests can use less reasoning. Mixed pairs use the same limit for both roles. **Astra / Astra** lets you reserve more reasoning for planning and review:

| Effort | Planning and review | Implementation and workers |
| --- | --- | --- |
| Low | `high` | `low` |
| Medium | `xhigh` | `medium` |
| High | `max` | `high` |

## Controls

**Execution mode** determines whether independent parts of a task can run in parallel. It doesn't change the selected models or reasoning effort.

| Pi command | Effect |
| --- | --- |
| `/orchestrator-mode auto` | Let the model decide when parallel work is worthwhile (default). |
| `/orchestrator-mode sequential` | Keep work in the main conversation without parallel workers. |
| `/orchestrator-mode parallel` | Prefer up to five workers for independent tasks. |
| `/orchestrator-limit` | Show the current execution attempt limit. |
| `/orchestrator-limit 3` | Allow up to three delegations to the executor per request. This is not a token or spending cap. |
| `/orchestrator-limit unlimited` | Restore the default of no attempt limit. |
| `/orchestrator-stats` | Show calls, timing and token usage for the last request and session. Add `json` for raw counters. |
| `/orchestrator-refresh` | Refresh the LiteLLM catalog and select the latest matching versions. |

Planning, review and workers can increase latency and model usage. Statistics are collected automatically in memory and reset when the extension reloads.

> [!WARNING]
> **The extension is not a sandbox.** Planning and review block direct edits and restrict Bash to simple, approved read-only inspection commands; Codemode nested calls are subject to the same tool restrictions. Workers share the filesystem, and these checks are not an OS-level security boundary. Disable tools in Pi or use an isolated environment if you need to prevent changes to files or external services.

## Paseo

You can select an Orchestrator model in Paseo once the extension is installed in the Pi environment used by your agent. The optional [Paseo companion](paseo-plugin/OVERVIEW.md) adds **Execution** and **Auto follow-up** controls to the composer. On narrow screens, look in the overflow menu.

To add those controls, run this on the Paseo daemon host, replacing the path with your local checkout:

```sh
paseo plugin install /path/to/pi-orchestrator/paseo-plugin
```

### Optional follow-up suggestions

Suggestions are off by default. When enabled, the selected model provider receives text from your latest request and the assistant's reply to suggest a next message. Accepting a suggestion fills an empty draft for editing. It never sends the message or replaces an existing draft.

- **Pi:** Choose a direct model with `/orchestrator-followup model`, then use `/orchestrator-followup on` or `/orchestrator-followup off`. Press **Tab** or **Right Arrow** to accept a suggestion.
- **Paseo:** Choose a model under **Auto follow-up** and select a suggestion above the composer to use it.

## Troubleshooting

| Symptom | What to check |
| --- | --- |
| No Orchestrator entries in the picker | Run `/reload` and confirm the extension is installed in the Pi environment you're using. For Paseo, check the daemon host. |
| `No stable LiteLLM model found` | Compare the provider name and model IDs with the [catalog requirements](#before-you-install). Both families in a mixed pair must be available. |
| The picker shows an older model version | Run `/orchestrator-refresh`. In Paseo, refresh the Pi provider catalog as well. |
| A Context Mode tool is unavailable during planning | Context Mode tools are reserved for execution. Ask the assistant to delegate the check if it needs one of those tools. |

See the [technical reference](docs/reference.md) for routing, verification, worker limits, context management and development documentation.
