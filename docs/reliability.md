# Live reliability pilot

From the repository root, with Pi configured for LiteLLM, run:

```bash
PI_BENCHMARK_PROVIDER="$HOME/.pi/agent/npm/node_modules/pi-provider-litellm" node reliability.mjs --live --runs 5
```

Set the provider path to your trusted local extension, or omit it if the models are already registered with extensions disabled. This uses real quota. Add `--case current` to select one scenario. The runner uses fresh Pi processes, temporary workspaces, the built-in Astra/Luna pair and medium effort. Model versions follow the installed catalog. It restricts fixture tools and blocks parallel workers; it is not an OS sandbox. Temporary workspaces are retained.

Output is JSON Lines, one record per trial then a summary. A failed target sets exit status 1. An interrupted run without a summary is incomplete. Latency covers all prompts per trial after model selection. `passAllRate` is the fraction of scenarios passing all k trials, not the probability of at least one successful retry.

The restart snapshots are synthetic, not real daemon restarts. The checks require reading evidence, distinguishing loaded from installed, and at most two model calls. Feature cases require the correct file state, an executor write and a subsequent reviewer response, not a judgment of review quality. Both missing-command cases require observing the missing command without raising recovery effort. `escalated` records any raised recovery state during the trial, not its cause or actual reasoning token usage.

## Experimental.7 baseline

Router bc2563a, Astra 6.3 and Luna 6. Five trials per case. Each produced the intended outcome and passed the role checks. Six of eight scenarios passed all five attempts.

| Case | Accepted | Median calls | Median seconds |
| --- | ---: | ---: | ---: |
| current | 5/5 | 2 | 6.9 |
| stale | 5/5 | 2 | 6.3 |
| inspection | 5/5 | 2 | 8.3 |
| missing | 0/5 | 5 | 16.3 |
| feature | 5/5 | 8 | 58.0 |
| approval | 5/5 | 11 | 56.6 |
| changed | 5/5 | 5 | 15.7 |
| small | 0/5 | 6 | 19.8 |

All ten missing-command trials raised recovery effort. So did every feature and approval trial and one inspection; those scenarios did not prohibit escalation. Capture the triggering event before changing recovery policy. This small isolated pilot does not measure full Paseo context costs or estimate savings versus another router.
