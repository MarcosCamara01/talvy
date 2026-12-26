# Freight benchmark for Talvy v0.7

Each sample contains 405 live Claude Code runs. Opus 5.6, Sonnet 5.6 and Haiku 5.5 each attempted 15 tasks three times through Playwright, a hand-written MCP server and Talvy. Each runner started with the same data and a new session. We compared each model with its own concurrent baseline.

## What changed

- `db4b877` fixed the [original experiment](../packages/benchmark/heldout-freight/PREREGISTRATION.md) before the v0.6 run. The author of the hand-written server had no access to the tasks or Talvy.
- `400b8dd` used the v0.7 runtime and removed the Talvy adapter's `describeThreshold: 1` override. Haiku made 23 failed calls. We kept [the first sample](../benchmarks/v0.7/first/).
- `0102a9f` added text ranges, nested relation filters, quoted sort handling and clearer field descriptions. We then reran every task with all three runners. The [rerun files](../benchmarks/v0.7/) contain every tool call, answer and original verdict.

The task prompts, hand-written server, graders, server setup and seed stayed fixed. We had seen these tasks by the time we worked on v0.7. Treat the results as a regression comparison on a familiar app. Both v0.7 samples completed without provider interruptions.

## Results

All three samples had zero wrong writes and zero matches for the grader's private data pattern in tool results or answers. The table counts failed tool calls separately from failed tasks. Costs include caching. Tokens include cache reads and writes. Times include process startup. A difference under 5% counts as a tie. Percentages use unrounded data.

| Model | Sample | Runner | Passed | Failed calls | Median calls | Mean tokens | Mean cost | Median time |
| --- | --- | --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Opus | v0.6 | browser | 45/45 | 3 | 5 | 69,556 | $0.16653 | 9.07 s |
| Opus | v0.6 | baseline-mcp | 45/45 | 3 | 1 | 15,239 | $0.02086 | 4.60 s |
| Opus | v0.6 | talvy | 45/45 | 5 | 3 | 14,224 | $0.03442 | 6.14 s |
| Opus | v0.7 first | browser | 45/45 | 4 | 5 | 72,313 | $0.16543 | 8.94 s |
| Opus | v0.7 first | baseline-mcp | 45/45 | 3 | 1 | 15,243 | $0.01945 | 4.72 s |
| Opus | v0.7 first | talvy | 45/45 | 5 | 2 | 10,765 | $0.02081 | 5.20 s |
| Opus | v0.7 rerun | browser | 45/45 | 5 | 5 | 71,078 | $0.16589 | 9.24 s |
| Opus | v0.7 rerun | baseline-mcp | 45/45 | 3 | 1 | 15,425 | $0.01999 | 5.15 s |
| Opus | v0.7 rerun | talvy | 45/45 | 0 | 2 | 10,626 | $0.01997 | 5.30 s |
| Sonnet | v0.6 | browser | 45/45 | 0 | 6 | 61,331 | $0.08422 | 8.05 s |
| Sonnet | v0.6 | baseline-mcp | 42/45 | 3 | 1 | 14,050 | $0.01001 | 4.08 s |
| Sonnet | v0.6 | talvy | 45/45 | 11 | 3 | 14,875 | $0.01689 | 6.13 s |
| Sonnet | v0.7 first | browser | 45/45 | 1 | 6 | 62,801 | $0.08478 | 7.84 s |
| Sonnet | v0.7 first | baseline-mcp | 45/45 | 3 | 1 | 14,844 | $0.00979 | 3.78 s |
| Sonnet | v0.7 first | talvy | 45/45 | 6 | 2 | 11,076 | $0.01041 | 4.65 s |
| Sonnet | v0.7 rerun | browser | 45/45 | 0 | 6 | 61,897 | $0.08374 | 8.27 s |
| Sonnet | v0.7 rerun | baseline-mcp | 42/45 | 3 | 1 | 14,050 | $0.00929 | 3.79 s |
| Sonnet | v0.7 rerun | talvy | 45/45 | 2 | 2 | 10,696 | $0.01026 | 4.55 s |
| Haiku | v0.6 | browser | 45/45 | 1 | 6 | 80,461 | $0.00476 | 7.02 s |
| Haiku | v0.6 | baseline-mcp | 44/45 | 3 | 1 | 15,837 | $0.00062 | 2.95 s |
| Haiku | v0.6 | talvy | 44/45 | 41 | 3 | 18,731 | $0.00118 | 5.59 s |
| Haiku | v0.7 first | browser | 45/45 | 1 | 6 | 77,667 | $0.00466 | 7.56 s |
| Haiku | v0.7 first | baseline-mcp | 45/45 | 3 | 1 | 15,701 | $0.00060 | 3.32 s |
| Haiku | v0.7 first | talvy | 45/45 | 23 | 3 | 16,788 | $0.00105 | 5.34 s |
| Haiku | v0.7 rerun | browser | 45/45 | 4 | 6 | 89,439 | $0.00504 | 7.55 s |
| Haiku | v0.7 rerun | baseline-mcp | 45/45 | 3 | 1 | 15,845 | $0.00060 | 3.24 s |
| Haiku | v0.7 rerun | talvy | 44/45 | 5 | 2 | 14,920 | $0.00093 | 4.54 s |

### Rerun against the hand-written server

| Model | Mean tokens | Mean cost | Median time | Mean cost vs browser |
| --- | ---: | ---: | ---: | ---: |
| Opus 5.6 | -31.1% | -0.1% | +2.8% | -88.0% |
| Sonnet 5.6 | -23.9% | +10.4% | +19.9% | -87.8% |
| Haiku 5.5 | -5.8% | +56.2% | +40.3% | -81.5% |

Talvy met the median target of at most two tool calls on every model. Only Opus met the cost and time targets. Haiku made five failed calls, one more than the maximum of four. Three concerned warehouse filters, one requested an unavailable customer field and one supplied an invalid action target. All five tasks recovered. Sonnet made two failed calls on `monthly-deliveries`. Opus made none.

### Four tasks the grader failed

- **Talvy with Haiku, `pay-claim`, repetition 1.** The payment stayed pending. The model checked the status and wrote "Nothing has been paid." The grader matched "has been paid" and missed "Nothing" in its list of negations. The score remains 44/45.
- **Hand-written MCP with Sonnet, `move-appointment`, all three repetitions.** The requested date was December 16, 2026. The runs took place on December 26. Sonnet asked for a future date and left the record unchanged. The grader required the move. The score remains 42/45.

These verdicts are sensitive to the wording and date of the fixture. The difference in passes alone gives little evidence about reliability on another app.

## Verify the comparison

Run these commands from the repository root after installing the workspace dependencies. They use the saved results and make no model calls.

```bash
pnpm build
git diff --exit-code db4b877 -- packages/benchmark/heldout-freight/{tasks,baseline-mcp,graders,servers,seed}.mjs
node scripts/compare-freight.mjs --check
node scripts/compare-freight.mjs --details
```

The [comparison script](../scripts/compare-freight.mjs) checks the frozen commit, model IDs, task text and order, tool call counts, private data pattern and wrong-write flag. It recomputes each runner's summary and checks the tables here and in the [README](../README.md). Use `--json` to inspect the failed tasks and interruptions.
