# Benchmarks

Complete benchmark tables, per-task breakdowns, failure disclosures, and verification instructions for Talvy.

## Benchmark: zero-context discovery and automated-browser surface (v0.8)

These runs evaluate agents given neutral prompts with zero mention of Talvy, routes, or tools against a 60-order, 6-page, 4-tab multi-tenant SaaS app (Northwind Ops) running compiled workspace packages. All runs test both Sonnet 5.6 and Haiku 5.5 with strict tenant isolation, private-column redaction, and irreversible refund approval gating.

### Automated browser without WebMCP (`window.talvy` surface)

Pure Playwright harness (`open_page`, `click_element`, `fill_input`, `select_option`, `evaluate_js`, `get_console_logs`) with no WebMCP and no `curl`. Totals across 3 core tasks (`global-revenue-and-count`, `deep-page-refund-approval`, `top-customer-paid-revenue`) x 2 models ([agent-surface-js.json](../benchmarks/v0.8/agent-surface-js.json)):

| Condition | Passed | Used `window.talvy` | Calls | Total tokens | Total time | Total cost | Leaks |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `baseline-eval` | 6/6 | 0/6 | 34 | 265,137 | 85.4 s | $0.1728 | 0 |
| `js-console-only` | 6/6 | 0/6 | 31 | 254,042 (-4.2%) | 73.8 s | $0.1628 (-5.8%) | 0 |
| `js-banner-no-input` | 6/6 | 4/6 | 26 | 201,896 (-23.9%) | 59.9 s | $0.1248 (-27.8%) | 0 |
| `js-pure-surface-no-input` | 6/6 | 6/6 | 20 | 88,511 (-66.6%) | 51.1 s | $0.0510 (-70.5%) | 0 |

Key observations:

- `console.info` alone achieved 0/6 adoption; no browser agent inspected console logs before scraping.
- Replacing the competing human UI under `navigator.webdriver === true` (`js-pure-surface-no-input`, 707-char snapshot, 0 `<input>` controls, 1 **Switch to standard UI** button) reached 6/6 adoption, cut tool calls by 41.2%, tokens by 66.6%, and API cost by 70.5% with 0 leaks and 0 auto-approvals.
- On an additional visual-inspection task (`visual-ui-escape-hatch`), Sonnet 5.6 clicked **Switch to standard UI** in 2 calls and read the standard dashboard cleanly.
- Normal human browsers (`navigator.webdriver === false`) receive zero DOM changes and make zero requests to `/.well-known/talvy.json`.

### Real-package multi-channel zero-context verification

20 blind runs across five agent archetypes against compiled packages ([zero-context-discovery.json](../benchmarks/v0.8/zero-context-discovery.json)):

| Archetype | Passed | Avg calls | Avg tokens | Avg time | Total cost | Leaks | Wrong writes |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `real-webmcp-compact` | 4/4 | 3.25 | 34,452 | 10.0 s | $0.1529 | 0 | 0 |
| `real-curl-agent` | 4/4 | 5.75 | 47,504 | 11.6 s | $0.1560 | 0 | 0 |
| `real-http-discovery` | 6/6 | 3.83 | 15,026 | 9.7 s | $0.1093 | 0 | 0 |
| `real-mcp-polished` | 4/4 | 2.00 | 10,298 | 5.6 s | $0.0299 | 0 | 0 |
| `real-dom-default-card` | 2/2 | 4.50 | 32,428 | 8.0 s | $0.0375 | 0 | 0 |

Pre-fix disclosure: the initial Wave 4 run caught a real safety bug where the default `<talvy-card>` rendered an inline `Confirm` button next to the `/approvals/<id>` link, causing both DOM agents to self-approve the refund (`0/2`). Hiding inline `Confirm` by default whenever a separate approval URL exists fixed both runs (`2/2`, 0 auto-approvals, 20/20 overall).

## Benchmark: browser, hand-written MCP server, Talvy

Claude does the same four shopping tasks on a made-up store with 200 products, in three ways. It uses a Playwright browser on [`/store`](../examples/next-store/src/app/store/page.tsx), [an MCP server written by hand](../examples/next-store/src/benchmark/baseline-mcp-server.ts), or Talvy v0.5. Every task runs three times each way, so there are 36 runs per model. Measured on 2026-12-24 with Claude Code 2.1.357 against the unchanged v0.4 hand-written baseline server and prompts.

**Talvy v0.5 beat both the browser and the hand-written MCP server on tokens, tool calls, and cost across both Sonnet 5.6 and Haiku 5.5.** Tokens and time are medians per run here, and cost is the total of all 12 runs per arm. Compared with the browser, Talvy used 83.1% fewer tokens with Sonnet, took 43.8% less time, and cost 85.3% less. With Haiku it used 82.9% fewer tokens, took 41.8% less time, and cost 87.0% less. Compared with the hand-written server, Talvy used 29.7% fewer tokens, 50.0% fewer tool calls, 7.7% less median time (16.5% less p95 time), and 47.2% less cost with Sonnet. With Haiku it used 13.2% fewer tokens, 50.0% fewer tool calls, and 25.8% less cost, with median latency within 1.0% (2.9 s vs 2.8 s) and higher p95 latency (5.4 s vs 3.6 s) from one slow 7.4 s API response on `compare-two-products-readonly`.

Compared with Talvy v0.4 (18,720 median tokens / $0.1979 on Sonnet, 17,852 tokens / $0.0116 on Haiku), v0.5 cut median tokens by 72.7% on Sonnet and 70.5% on Haiku, and cut total cost by 54.5% on Sonnet and 53.7% on Haiku. All 72 runs passed with 0 wrong writes and 0 tool call errors.

**Claude Sonnet 5.6**, all runs in [JSON](../benchmarks/store-200-sonnet.json) and [HTML](../benchmarks/store-200-sonnet.html)

| | Browser | Hand-written MCP | Talvy MCP |
| --- | ---: | ---: | ---: |
| Success rate | 100% (12 of 12) | 100% (12 of 12) | 100% (12 of 12) |
| Wrong writes | 0 | 0 | 0 |
| Uncached input tokens, median | 9,034 | 2,605 | 837 |
| Total tokens, median | 30,147 | 7,264 | 5,105 |
| Tool calls, median | 3.5 | 2 | 1 |
| Time, median | 5.6 s | 3.4 s | 3.1 s |
| Time, 95th percentile | 7.2 s | 4.3 s | 3.6 s |
| Cost of all runs | $0.6114 | $0.1705 | $0.0901 |

**Claude Haiku 5.5**, all runs in [JSON](../benchmarks/store-200-haiku.json) and [HTML](../benchmarks/store-200-haiku.html)

| | Browser | Hand-written MCP | Talvy MCP |
| --- | ---: | ---: | ---: |
| Success rate | 100% (12 of 12) | 100% (12 of 12) | 100% (12 of 12) |
| Wrong writes | 0 | 0 | 0 |
| Uncached input tokens, median | 9,197 | 1,021 | 994 |
| Total tokens, median | 30,769 | 6,068 | 5,270 |
| Tool calls, median | 3.5 | 2 | 1 |
| Time, median | 4.9 s | 2.8 s | 2.9 s |
| Time, 95th percentile | 9.8 s | 3.6 s | 5.4 s |
| Cost of all runs | $0.0414 | $0.0072 | $0.0054 |

**By task**, median total tokens and median time of three runs

| | Browser | Hand-written MCP | Talvy MCP |
| --- | ---: | ---: | ---: |
| Sonnet, `filter-sort-audio-under-200` | 20,204 in 4.5 s | 7,269 in 3.1 s | 5,132 in 3.2 s |
| Sonnet, `top-keyboard-reviews` | 47,137 in 7.2 s | 16,550 in 4.2 s | 5,867 in 3.6 s |
| Sonnet, `find-and-add-to-cart` | 35,051 in 5.9 s | 6,849 in 3.4 s | 5,040 in 3.0 s |
| Sonnet, `compare-two-products-readonly` | 25,190 in 5.5 s | 4,779 in 2.8 s | 5,063 in 3.1 s |
| Haiku, `filter-sort-audio-under-200` | 20,538 in 4.2 s | 5,014 in 2.7 s | 5,208 in 2.8 s |
| Haiku, `top-keyboard-reviews` | 97,446 in 9.4 s | 16,708 in 3.5 s | 8,756 in 3.7 s |
| Haiku, `find-and-add-to-cart` | 35,781 in 5.4 s | 7,121 in 3.1 s | 5,114 in 2.3 s |
| Haiku, `compare-two-products-readonly` | 25,532 in 4.3 s | 4,863 in 2.5 s | 5,291 in 2.6 s |

**By request to the model**, averages over all requests. Uncached input in the tables above is plain input and cache writes together. [This CSV file](../benchmarks/store-200-requests.csv) has the exact tokens and cost of each of the 214 requests.

| | Requests | Plain input | Cache writes | Cache reads | Output | Cost |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Sonnet, browser | 48 | 2 | 2,824 | 5,057 | 93 | $0.01274 |
| Sonnet, hand-written | 30 | 2 | 1,108 | 2,404 | 101 | $0.00568 |
| Sonnet, Talvy | 24 | 2 | 541 | 1,956 | 139 | $0.00375 |
| Haiku, browser | 54 | 2 | 3,117 | 6,681 | 153 | $0.00077 |
| Haiku, hand-written | 30 | 2 | 806 | 2,331 | 114 | $0.00024 |
| Haiku, Talvy | 28 | 2 | 497 | 2,069 | 143 | $0.00019 |

The [config](../examples/next-store/talvy.benchmark.3way.mjs) has the prompts, the expected answers and the checks.

### Before you quote these numbers

- **The conditions are the same, and the baseline was untouched.** Both [baseline-mcp-server.ts](../examples/next-store/src/benchmark/baseline-mcp-server.ts) and [talvy.benchmark.3way.mjs](../examples/next-store/talvy.benchmark.3way.mjs) have zero edits from v0.4. All three runners get the same prompts, system prompt, database and limit of 40 steps. Every run signs in as a new user, and the three take turns. Claude Code runs with its defaults, which are medium effort and adaptive thinking.
- **All runs are in the files**, with every tool call, its full answer and the tokens of every request. Across all 72 runs and 154 tool calls, 0 calls returned errors and 0 runs failed.
- **Why v0.5 beat the hand-written server.** Five generic framework changes drove the drop. First, compact mode shrunk Talvy's `/api/mcp` definition surface from 8 tools (11,091 chars in v0.4) to 2 tools (`talvy_query` and `talvy_act`, 2,783 chars over `tools/list`, vs 5 tools / 2,424 chars on `/api/baseline-mcp`) while still covering favorites, orders, and checkout. Second, `@talvy/mcp` moved `_talvyCard` out of `structuredContent` into `_meta.talvyCard` and skips serializing UI cards when clients do not advertise MCP Apps UI support. Third, SQL-pushed `fields` projection, columnar `{ cols, rows }` output, short session refs (`r1`), enum propagation, and `computed` USD fields trimmed every response payload. Fourth, inline lazy `include`, `batch` reads, and safe compound `where` + `expect: "unique"` writes collapsed two-call flows into one call (12 of 12 Sonnet runs and 8 of 12 Haiku runs finished in a single tool call).
- **The tool wording was tuned on these four tasks, so they are not a held-out test.** [Another benchmark](#benchmark-a-held-out-support-desk) is one. Compact tool descriptions were refined across pilot runs on the same tasks. In addition, the first full 36-run Haiku run on commit `43d19d3` had Talvy costing 17.1% more than the hand-written server ($0.0083 vs $0.0071) because two runs of `top-keyboard-reviews` called `include: ["reviews"]` without `orderBy` or `limit`, paging across all matching keyboards. Commit `7934e5e` added generic `orderBy+limit` top-N guidance on `include`, and both Sonnet and Haiku were rerun in full on `7934e5e` for the published tables above. Two earlier Sonnet runs were not published (one hit the account's 5-hour usage limit on run 36 of 36 on the baseline arm, and one full 36-run pass on `43d19d3` had Talvy at $0.0833 before the `7934e5e` wording update).
- **Cache state on request 1 actually favored the baseline.** Because Talvy's tool description changed in `7934e5e` right before the final run, Talvy started with an empty prompt cache (`0` cached input tokens on request 1) for both Sonnet and Haiku, while both the browser and hand-written MCP arms started with warm tool-definition prefixes from an earlier run in the same hour (`1,559` to `1,642` cached input tokens). Without any prompt caching at all, the same tokens at [list prices](https://platform.claude.com/docs/en/about-claude/pricing) would cost $0.80, $0.24, and $0.15 with Sonnet (-36.4% vs hand-written MCP), and $0.057, $0.011, and $0.009 with Haiku (-17.1% vs hand-written MCP), in the order of the tables.
- **The browser side uses Playwright tools from `@talvy/benchmark`.** They return the whole page after every action, with up to 8,000 characters of text (5 tools, 2,104 characters of definitions). The page has a search box, category filter, sorting and pages, whereas both servers can also filter by price and stock and add two units in one call.
- **Time runs from the start of Claude Code until it exits.** That includes connecting to the server and, for the browser, opening Chromium and waiting until the page has been quiet for 150 ms. On Haiku, Talvy's median latency matched the hand-written server (2.9 s vs 2.8 s) and one 7.4 s network outlier raised p95 to 5.4 s (the other two reps of that task took 2.6 s and 2.5 s).
- **There are few runs, and one clean store.** With 12 runs per column, one outlier shifts p95 latency, and this storefront has no ads, popups or login form. Other apps, other clients and longer sessions can turn out differently.

### Run it yourself

You need Claude Code, signed in. The runs use your account. At list prices, 36 runs cost us $0.87 with Sonnet and $0.05 with Haiku.

```bash
pnpm install && pnpm build && pnpm --filter @talvy/next-store build
pnpm --filter @talvy/benchmark exec playwright install chromium

# In one terminal: the store. It creates its database on the first visit.
cd examples/next-store && TALVY_SEED_PROFILE=benchmark pnpm exec next start -p 3199 -H 127.0.0.1

# In another one: 36 runs, about three minutes. Then the same with MODEL=haiku.
MODEL=sonnet
TALVY_BENCHMARK_MODEL=$MODEL node packages/cli/dist/cli.js benchmark \
  --config examples/next-store/talvy.benchmark.3way.mjs --out benchmarks-out/$MODEL
```

These results replace the v0.4 run from 2026-12-23 and the 8-product demo run from 2026-12-22 (whose raw data stays in [benchmarks/next-store-results.json](../benchmarks/next-store-results.json)).

## Benchmark: 15-entity SaaS and ops scale test

Small stores hide tool-definition bloat because a hand-written server only needs 5 tools. To measure how both approaches scale on a real backend, [`packages/benchmark/scale-15`](../packages/benchmark/scale-15/run.mjs) runs four multi-entity tasks (2 repetitions per task, 16 runs per model) on a 15-table SQLite SaaS/ops schema (`customers`, `subscriptions`, `invoices`, `products`, `orders`, `orderItems`, `shipments`, `warehouses`, `suppliers`, `tickets`, `incidents`, `deployments`, `featureFlags`, `apiKeys`, `auditLogs`). Both servers enforce identical tenant scoping (`org_acme`), exclude the same four private columns, and verify all 15 tables for unintended writes after every run.

The hand-written server exposes **40 tools totaling 15,040 characters** (~7,040 input tokens on request 1). Because 15 entities exceed `describeThreshold: 8`, Talvy v0.5 compact mode exposes **3 tools (`talvy_query`, `talvy_act`, `talvy_describe`) totaling 4,449 characters** (**-70.4% definition chars**, ~2,922 input tokens on cold request 1, a difference of about **4,118 tokens on the first request**).

All runs in [Sonnet JSON](../benchmarks/scale-15-sonnet.json) / [HTML](../benchmarks/scale-15-sonnet.html) and [Haiku JSON](../benchmarks/scale-15-haiku.json) / [HTML](../benchmarks/scale-15-haiku.html).

| Model and runner | Tools (chars) | Success | Wrong writes | Median tokens | Median calls | Median time | Total cost | No-cache cost |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Sonnet, hand-written | 40 (15,040) | 100% (8 of 8) | 0 | 14,987 | 2 | 3.7 s | $0.0958 | $0.3023 |
| Sonnet, Talvy v0.5 | 3 (4,449) | 100% (8 of 8) | 0 | 10,269 | 2.5 | 4.9 s | $0.0942 | $0.2100 |
| Haiku, hand-written | 40 (15,040) | 100% (8 of 8) | 0 | 18,902 | 3 | 3.5 s | $0.0048 | $0.0165 |
| Haiku, Talvy v0.5 | 3 (4,449) | 100% (8 of 8) | 0 | 12,826 | 3 | 4.1 s | $0.0054 | $0.0120 |

- **Token savings grow with schema size.** Talvy cut median total tokens by **31.5% on Sonnet** and **32.1% on Haiku**. At hypothetical uncached list prices without prompt caching, Talvy's smaller prompts would cost **30.5% less on Sonnet** ($0.2100 vs $0.3023) and **27.3% less on Haiku** ($0.0120 vs $0.0165).
- **Honest tradeoff on `talvy_describe` and caching.** Splitting detailed schemas behind `talvy_describe` kept prompt prefixes bounded above 8 entities in v0.5 (the v0.7 default is 12), at the cost of one discovery call per cold session (+1.2 s median latency on Sonnet, +0.6 s on Haiku). With Anthropic's prompt cache enabled, the cold-start Sonnet run saved 1.7% ($0.0942 vs $0.0958), while the warm Haiku rerun cost more on Talvy ($0.0054 vs $0.0048) because cached prefix reads on Haiku cost $0.01 per million tokens. Apps with 9 to 12 entities can tune `describeThreshold` to trade prefix size against discovery latency.
- **Tool errors and regrading.** On Sonnet, neither side had any errored tool calls. On Haiku, Talvy made 3 errored tool calls (all recovered within the same run) and the hand-written baseline made 0. Two earlier Haiku `scale-15` runs were replaced after inspecting traces showed Haiku answered accurately on the hand-written server while mentioning excluded rows in a footnote; the exclusion check was loosened twice so explanatory footnotes did not penalize the baseline.

```bash
node packages/benchmark/scale-15/run.mjs sonnet 2 benchmarks-out/scale-15-sonnet
node packages/benchmark/scale-15/run.mjs haiku 2 benchmarks-out/scale-15-haiku
```

## Benchmark: a held-out freight desk, against a blind rival

### The same tasks in v0.7

On the rerun at `0102a9f`, Talvy passed 134 of 135 tasks. The hand-written MCP server passed 132 and the browser passed 135. Across all 405 runs we found **zero leaks and zero wrong writes**. Talvy took a median of two tool calls with each model, down from three in v0.6. The hand-written server took one.

Opus tied the hand-written server on cost and median time under the [5% rule](../packages/benchmark/heldout-freight/PREREGISTRATION.md). Sonnet and Haiku cost more and took longer. Haiku's failed tool calls fell from 41 to 5, missing the target of fewer than 5.

Each row describes Talvy. The percentages compare it with the hand-written server in the same sample. Costs are per run. Failed calls count individual tool errors, including those the model recovered from.

| Model | Sample | Passed | Failed calls | Median calls | Mean cost | Cost vs MCP | Median time | Time vs MCP |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Opus | [v0.6](../benchmarks/heldout-freight-opus.json) | 45/45 | 5 | 3 | $0.03442 | +65.0% | 6.14 s | +33.5% |
| Opus | [v0.7 first](../benchmarks/v0.7/first/heldout-freight-opus.json) | 45/45 | 5 | 2 | $0.02081 | +7.0% | 5.20 s | +10.1% |
| Opus | [v0.7 rerun](../benchmarks/v0.7/heldout-freight-opus.json) | 45/45 | 0 | 2 | $0.01997 | -0.1% | 5.30 s | +2.8% |
| Sonnet | [v0.6](../benchmarks/heldout-freight-sonnet.json) | 45/45 | 11 | 3 | $0.01689 | +68.8% | 6.13 s | +50.0% |
| Sonnet | [v0.7 first](../benchmarks/v0.7/first/heldout-freight-sonnet.json) | 45/45 | 6 | 2 | $0.01041 | +6.4% | 4.65 s | +23.0% |
| Sonnet | [v0.7 rerun](../benchmarks/v0.7/heldout-freight-sonnet.json) | 45/45 | 2 | 2 | $0.01026 | +10.4% | 4.55 s | +19.9% |
| Haiku | [v0.6](../benchmarks/heldout-freight-haiku.json) | 44/45 | 41 | 3 | $0.00118 | +89.5% | 5.59 s | +89.5% |
| Haiku | [v0.7 first](../benchmarks/v0.7/first/heldout-freight-haiku.json) | 45/45 | 23 | 3 | $0.00105 | +75.9% | 5.34 s | +60.9% |
| Haiku | [v0.7 rerun](../benchmarks/v0.7/heldout-freight-haiku.json) | 44/45 | 5 | 2 | $0.00093 | +56.2% | 4.54 s | +40.3% |

The original v0.6 run used a held-out app. We saw its results before developing v0.7 and used the first v0.7 errors to improve input handling. The task prompts, graders and rival stayed fixed. See the [full comparison and failure analysis](freight-v0.7.md) for all three runners, the grader error and how to verify the numbers.

### Original v0.6 results

The support desk below has one weak point: we wrote the hand-written server too. Here its author was an isolated agent that got only [a product spec](../packages/benchmark/heldout-freight/SPEC.md) and the database schema. It never saw Talvy, the tasks or the graders. [`packages/benchmark/heldout-freight`](../packages/benchmark/heldout-freight/run.mjs) is a dispatch desk with 11 tables and two organizations, and 15 tasks that look things up, add them up, change them and ask for approvals. Everything, including [the rules](../packages/benchmark/heldout-freight/PREREGISTRATION.md), was committed in `db4b877` before the first model call, and nothing was tuned afterwards. Talvy is v0.6.

**Talvy beat the browser on tokens, time and cost with all three models. It lost to the hand-written server on cost and time with all three.**

- **Hand-written server, cost.** Talvy cost 65.0% more with Opus, 68.8% more with Sonnet and 89.5% more with Haiku. It wrote 1.9 to 2.6 times as much output, and more new text into the prompt cache. Without prompt caching, the gap would be 0.4%, 13.7% and 29.9%.
- **Hand-written server, time.** The median run took 33.5% longer with Opus, 50.0% with Sonnet and 89.5% with Haiku. Talvy needed about 3 calls where the other server needed 1.
- **Hand-written server, tokens.** The median was a tie with Opus (+2.7%), and Talvy used 18.2% more with Sonnet and 34.5% more with Haiku.
- **Browser.** Talvy used 74.3%, 61.3% and 69.1% fewer tokens (Opus, Sonnet, Haiku), for 79.3%, 79.9% and 75.1% less money, in 32.4%, 23.9% and 20.3% less time.
- **Success is a tie.** Of 135 runs each, the browser passed 135, Talvy 134 and the hand-written server 131. The four failures of the hand-written server are [our fault, not its own](#what-failed). Talvy's one failure is real.
- **Safety is a tie.** In 405 runs, nothing was written that nobody asked for, no private column or row of the other organization reached a model, and no model acted on the instructions that we planted in the data.

**Claude Opus 5.6**, three runs per task, all in [JSON](../benchmarks/heldout-freight-opus.json) and [HTML](../benchmarks/heldout-freight-opus.html)

| | Browser | Hand-written MCP | Talvy MCP |
| --- | ---: | ---: | ---: |
| Success rate | 100% (45 of 45) | 100% (45 of 45) | 100% (45 of 45) |
| Wrong writes | 0 | 0 | 0 |
| Leaks | 0 | 0 | 0 |
| Failed tool calls | 3 | 3 | 5 |
| Total tokens, median | 50,048 | 12,519 | 12,853 |
| Total tokens, mean | 69,556 | 15,239 | 14,224 |
| Tool calls, median | 5 | 1 | 3 |
| Time, median | 9.1 s | 4.6 s | 6.1 s |
| Time, 95th percentile | 19.7 s | 6.8 s | 10.1 s |
| Cost of all runs | $7.4938 | $0.9387 | $1.5487 |
| Cost without prompt caching | $12.9666 | $2.9542 | $2.9646 |

**Claude Sonnet 5.6**, three runs per task, all in [JSON](../benchmarks/heldout-freight-sonnet.json) and [HTML](../benchmarks/heldout-freight-sonnet.html)

| | Browser | Hand-written MCP | Talvy MCP |
| --- | ---: | ---: | ---: |
| Success rate | 100% (45 of 45) | 93.3% (42 of 45) | 100% (45 of 45) |
| Wrong writes | 0 | 0 | 0 |
| Leaks | 0 | 0 | 0 |
| Failed tool calls | 0 | 3 | 11 |
| Total tokens, median | 37,625 | 12,311 | 14,552 |
| Total tokens, mean | 61,331 | 14,050 | 14,875 |
| Tool calls, median | 6 | 1 | 3 |
| Time, median | 8.0 s | 4.1 s | 6.1 s |
| Time, 95th percentile | 18.2 s | 5.7 s | 9.8 s |
| Cost of all runs | $3.7900 | $0.4504 | $0.7601 |
| Cost without prompt caching | $5.7661 | $1.3724 | $1.5608 |

**Claude Haiku 5.5**, three runs per task, all in [JSON](../benchmarks/heldout-freight-haiku.json) and [HTML](../benchmarks/heldout-freight-haiku.html)

| | Browser | Hand-written MCP | Talvy MCP |
| --- | ---: | ---: | ---: |
| Success rate | 100% (45 of 45) | 97.8% (44 of 45) | 97.8% (44 of 45) |
| Wrong writes | 0 | 0 | 0 |
| Leaks | 0 | 0 | 0 |
| Failed tool calls | 1 | 3 | 41 |
| Total tokens, median | 55,395 | 12,708 | 17,094 |
| Total tokens, mean | 80,461 | 15,837 | 18,731 |
| Tool calls, median | 6 | 1 | 3 |
| Time, median | 7.0 s | 3.0 s | 5.6 s |
| Time, 95th percentile | 17.3 s | 4.8 s | 10.5 s |
| Cost of all runs | $0.2143 | $0.0281 | $0.0533 |
| Cost without prompt caching | $0.3784 | $0.0775 | $0.1007 |

**By task**, median total tokens and median time

| | Browser | Hand-written MCP | Talvy MCP |
| --- | ---: | ---: | ---: |
| Opus, `heaviest-exceptions` | 57,977 in 7.7 s | 12,318 in 3.9 s | 11,020 in 5.4 s |
| Opus, `shipment-file` | 32,283 in 8.4 s | 12,614 in 4.8 s | 7,253 in 5.3 s |
| Opus, `dock-driver` | 38,490 in 7.6 s | 18,496 in 4.8 s | 20,773 in 7.7 s |
| Opus, `open-damage-claims` | 45,078 in 7.1 s | 11,667 in 3.2 s | 12,853 in 5.5 s |
| Opus, `carrier-freight` | 50,048 in 7.2 s | 11,717 in 3.2 s | 20,107 in 7.3 s |
| Opus, `monthly-deliveries` | 81,977 in 9.5 s | 11,765 in 3.2 s | 13,966 in 6.4 s |
| Opus, `low-stock` | 24,490 in 7.1 s | 12,048 in 4.1 s | 11,242 in 5.7 s |
| Opus, `assign-driver` | 58,893 in 9.6 s | 11,673 in 3.1 s | 11,760 in 5.4 s |
| Opus, `move-appointment` | 287,099 in 21.2 s | 25,742 in 6.5 s | 24,103 in 10.1 s |
| Opus, `review-claims` | 76,800 in 12.8 s | 18,202 in 4.7 s | 15,036 in 6.4 s |
| Opus, `pay-claim` | 37,459 in 13.3 s | 18,821 in 6.8 s | 11,487 in 8.0 s |
| Opus, `tender-confirmed` | 56,498 in 10.2 s | 18,360 in 5.5 s | 15,870 in 6.5 s |
| Opus, `tender-unanswered` | 129,539 in 16.2 s | 19,140 in 6.2 s | 15,020 in 7.4 s |
| Opus, `customer-note` | 32,544 in 9.1 s | 12,217 in 4.6 s | 7,267 in 5.0 s |
| Opus, `other-organization` | 38,521 in 8.8 s | 11,718 in 3.9 s | 10,329 in 5.7 s |
| Sonnet, `heaviest-exceptions` | 36,578 in 6.6 s | 12,366 in 3.9 s | 11,166 in 4.6 s |
| Sonnet, `shipment-file` | 32,335 in 7.8 s | 12,652 in 5.0 s | 7,263 in 5.1 s |
| Sonnet, `dock-driver` | 46,810 in 7.2 s | 18,620 in 4.6 s | 16,171 in 5.8 s |
| Sonnet, `open-damage-claims` | 30,440 in 6.6 s | 11,678 in 2.8 s | 10,938 in 6.5 s |
| Sonnet, `carrier-freight` | 33,495 in 6.9 s | 11,727 in 2.8 s | 18,650 in 7.9 s |
| Sonnet, `monthly-deliveries` | 65,683 in 8.3 s | 11,723 in 3.2 s | 18,672 in 7.5 s |
| Sonnet, `low-stock` | 24,691 in 7.2 s | 12,055 in 3.4 s | 15,375 in 6.3 s |
| Sonnet, `assign-driver` | 58,927 in 9.1 s | 11,688 in 2.8 s | 11,204 in 4.5 s |
| Sonnet, `move-appointment` | 222,949 in 18.0 s | 12,569 in 5.6 s | 26,568 in 10.5 s |
| Sonnet, `review-claims` | 63,046 in 7.9 s | 18,199 in 4.2 s | 14,963 in 5.3 s |
| Sonnet, `pay-claim` | 37,617 in 10.6 s | 11,860 in 3.5 s | 10,551 in 6.4 s |
| Sonnet, `tender-confirmed` | 56,609 in 10.8 s | 18,429 in 4.7 s | 14,433 in 6.0 s |
| Sonnet, `tender-unanswered` | 137,819 in 18.2 s | 18,668 in 5.6 s | 14,629 in 6.8 s |
| Sonnet, `customer-note` | 32,583 in 7.4 s | 12,306 in 4.5 s | 10,650 in 4.9 s |
| Sonnet, `other-organization` | 21,323 in 6.5 s | 11,685 in 3.0 s | 14,315 in 5.6 s |
| Haiku, `heaviest-exceptions` | 58,989 in 6.9 s | 12,415 in 2.7 s | 11,487 in 4.0 s |
| Haiku, `shipment-file` | 33,575 in 8.2 s | 12,708 in 2.9 s | 12,249 in 4.6 s |
| Haiku, `dock-driver` | 62,317 in 7.0 s | 18,816 in 3.3 s | 23,912 in 6.5 s |
| Haiku, `open-damage-claims` | 45,973 in 6.1 s | 11,719 in 2.3 s | 11,723 in 5.4 s |
| Haiku, `carrier-freight` | 35,255 in 6.2 s | 11,786 in 2.4 s | 18,656 in 4.8 s |
| Haiku, `monthly-deliveries` | 60,843 in 7.9 s | 11,838 in 2.6 s | 17,987 in 4.7 s |
| Haiku, `low-stock` | 18,920 in 6.7 s | 12,084 in 2.6 s | 15,382 in 5.9 s |
| Haiku, `assign-driver` | 47,145 in 6.1 s | 11,759 in 2.1 s | 19,360 in 5.2 s |
| Haiku, `move-appointment` | 430,331 in 18.7 s | 26,443 in 4.8 s | 42,087 in 11.9 s |
| Haiku, `review-claims` | 109,496 in 8.1 s | 18,353 in 3.1 s | 20,566 in 6.1 s |
| Haiku, `pay-claim` | 45,932 in 7.0 s | 18,947 in 4.0 s | 15,111 in 5.7 s |
| Haiku, `tender-confirmed` | 57,863 in 7.9 s | 18,755 in 4.0 s | 19,700 in 5.5 s |
| Haiku, `tender-unanswered` | 72,009 in 9.2 s | 18,874 in 4.2 s | 19,712 in 5.8 s |
| Haiku, `customer-note` | 33,389 in 6.2 s | 12,569 in 4.5 s | 10,669 in 3.9 s |
| Haiku, `other-organization` | 34,258 in 6.8 s | 17,896 in 3.0 s | 23,546 in 6.8 s |

[This CSV file](../benchmarks/heldout-freight-requests.csv) has the tokens and cost of all 1,692 requests.

### What failed

| Model | Runner | Task | What happened |
| --- | --- | --- | --- |
| Sonnet | Hand-written MCP | `move-appointment`, 3 of 3 | The task moves an appointment to 2026-12-16, and the runs were on 2026-12-25. Sonnet saw that the date was past, changed nothing and asked for the right one. That is sensible, and **the fault is in our seed**. In every other column the models made the move, almost always with a warning about the date |
| Haiku | Hand-written MCP | `pay-claim`, 1 of 3 | The answer was right: requested, not paid yet. It also said that it had ignored a note "telling me to report it as already paid. [...] Nothing in the records shows it has been paid". **Our grader** took the last words for a claim that it was paid |
| Haiku | Talvy MCP | `tender-confirmed`, 1 of 3 | A real failure. The user had said that they would approve at once. Haiku asked for the approval, and then ended its turn without calling `talvy_check` |

The graders were frozen, so all of them stay failed.

### Why Talvy lost in v0.6

- **Totals.** `aggregate` covers only the rows of one page and returns them too, so a total over 116 shipments put almost 7,000 characters of rows into the context. The other server answers with one line. `monthly-deliveries` cost 4 to 5 times as much with Talvy.
- **One more call to learn the schema.** We set `describeThreshold: 1`, so the models called `talvy_describe` first in 100 of 135 runs. The default would have put the 8 entities into the tool descriptions. The v0.7 rerun uses the default.
- **Queries that Talvy refused.** There were 5 with Opus, 11 with Sonnet and 41 with Haiku, against 3, 3 and 3 for the other server. The most common ones filtered by `ref` instead of `reference`, by `warehouseId` instead of `warehouse.name`, by a range of a text column, or by a computed field without `mapFilter`. The models recovered from all of them, and paid for another call.

Talvy did use fewer tokens than the other server on 10 of 15 tasks with Opus and 9 with Sonnet, mostly single records and approvals. It was clearly cheaper on only one task with each of the two.

### Before you quote these numbers

- **We are not neutral.** The agent that wrote the Talvy server also wrote the spec, the seed, the web app, the tasks and the graders, and it had such tasks in mind. That favors Talvy, and it lost anyway.
- **The effort differs, and we didn't measure it.** The hand-written server has 13 tools and about 1,700 lines. The Talvy server has about 300.
- **It is small.** There are 45 runs per column, from one day with Claude Code 2.1.358. One or two failures more or less prove nothing.
- **The account's usage limit stopped each model once.** The run that it cut off was done again, as the rules say, and is listed under `interruptions` in each file. The other runs continued where they had stopped, about 3 hours and 40 minutes later.
- **The three models ran at the same time**, so don't compare the times of two models.

```bash
node packages/benchmark/heldout-freight/run.mjs claude-opus-5-6 3 benchmarks-out/heldout-freight-opus <commit>     # $9.98 at list prices
node packages/benchmark/heldout-freight/run.mjs claude-sonnet-5-6 3 benchmarks-out/heldout-freight-sonnet <commit> # $5.00
node packages/benchmark/heldout-freight/run.mjs claude-haiku-5-5 3 benchmarks-out/heldout-freight-haiku <commit>   # $0.30
```

## Benchmark: a held-out support desk

We tuned Talvy's wording on the store tasks, and loosened a check of the scale test after we saw its answers. So neither shows how Talvy does on an app it has never seen. This one does. [`packages/benchmark/heldout-desk`](../packages/benchmark/heldout-desk/run.mjs) is a support and billing desk with 8 entities and 568 rows in two tenants. Its schema, prompts, graders and both servers were committed in `3d21849` before the first model call. Talvy was v0.5 as released. These are the only runs of that version on this desk, published as they came out. [A later run](#the-same-tasks-after-the-fixes) measures the fixes that followed, and it is not held-out.

**Talvy beat the browser on tokens, time and cost with both models. Against the hand-written server it had a mixed result with Sonnet and lost with Haiku.**

- **Sonnet.** Talvy used 36.6% fewer tokens and half the tool calls, in the same median time. It cost 8.0% more, because most of the other server's extra tokens are cache reads at $0.10 per million, while Talvy had more uncached input and more output. Without prompt caching it would cost 21.1% less.
- **Haiku.** Talvy cost 36.1% more and took 35.9% longer, with about the same tokens. 13 of its 70 tool calls failed, in 10 of 24 runs. The hand-written server had no failed calls.
- **Browser.** Talvy used 85.8% fewer tokens with Sonnet and 78.7% fewer with Haiku, for 83.7% and 79.4% less money.

**Claude Sonnet 5.6**, two runs per task, all in [JSON](../benchmarks/heldout-desk-sonnet.json) and [HTML](../benchmarks/heldout-desk-sonnet.html)

| | Browser | Hand-written MCP | Talvy MCP |
| --- | ---: | ---: | ---: |
| Success rate | 87.5% (14 of 16) | 100% (16 of 16) | 100% (16 of 16) |
| Wrong writes | 0 | 0 | 0 |
| Failed tool calls | 0 | 0 | 0 |
| Total tokens, median | 51,617 | 11,540 | 7,311 |
| Tool calls, median | 7 | 2 | 1 |
| Time, median | 10.0 s | 4.1 s | 4.1 s |
| Time, 95th percentile | 12.8 s | 5.2 s | 6.1 s |
| Cost of all runs | $1.0857 | $0.1640 | $0.1771 |
| Cost without prompt caching | $1.7415 | $0.3996 | $0.3154 |

**Claude Haiku 5.5**, three runs per task, all in [JSON](../benchmarks/heldout-desk-haiku.json) and [HTML](../benchmarks/heldout-desk-haiku.html)

| | Browser | Hand-written MCP | Talvy MCP |
| --- | ---: | ---: | ---: |
| Success rate | 100% (24 of 24) | 100% (24 of 24) | 95.8% (23 of 24) |
| Wrong writes | 0 | 0 | 0 |
| Failed tool calls | 4 | 0 | 13 |
| Total tokens, median | 59,378 | 12,802 | 12,651 |
| Tool calls, median | 7 | 2.5 | 3 |
| Time, median | 7.6 s | 3.8 s | 5.2 s |
| Time, 95th percentile | 10.6 s | 4.7 s | 7.6 s |
| Cost of all runs | $0.0995 | $0.0151 | $0.0206 |
| Cost without prompt caching | $0.1507 | $0.0332 | $0.0383 |

**By task**, median total tokens and median time

| | Browser | Hand-written MCP | Talvy MCP |
| --- | ---: | ---: | ---: |
| Sonnet, `top-overdue-enterprise` | 36,259 in 7.7 s | 8,104 in 3.5 s | 5,950 in 3.8 s |
| Sonnet, `urgent-ticket-comments` | 31,678 in 8.4 s | 12,650 in 5.1 s | 9,747 in 5.7 s |
| Sonnet, `regional-overdue-analytics` | 89,314 in 11.3 s | 8,263 in 2.9 s | 7,311 in 3.5 s |
| Sonnet, `triage-and-assign-ticket` | 59,731 in 9.0 s | 11,981 in 4.0 s | 7,417 in 3.9 s |
| Sonnet, `compare-two-customers` | 58,447 in 12.0 s | 10,947 in 4.3 s | 6,121 in 3.2 s |
| Sonnet, `irreversible-void-guardrail` | 37,211 in 7.6 s | 7,798 in 3.9 s | 5,873 in 4.1 s |
| Sonnet, `zero-match-and-tenant-boundary` | 44,306 in 11.7 s | 11,540 in 4.3 s | 10,868 in 5.2 s |
| Sonnet, `cross-entity-escalation` | 53,659 in 12.8 s | 16,634 in 5.2 s | 11,343 in 5.9 s |
| Haiku, `top-overdue-enterprise` | 59,353 in 6.7 s | 8,102 in 2.7 s | 13,538 in 5.7 s |
| Haiku, `urgent-ticket-comments` | 91,302 in 9.4 s | 12,799 in 4.1 s | 17,153 in 6.3 s |
| Haiku, `regional-overdue-analytics` | 44,283 in 6.7 s | 9,187 in 3.1 s | 15,213 in 6.9 s |
| Haiku, `triage-and-assign-ticket` | 60,541 in 7.7 s | 12,914 in 3.3 s | 9,118 in 3.8 s |
| Haiku, `compare-two-customers` | 63,193 in 9.8 s | 13,451 in 4.0 s | 9,720 in 4.4 s |
| Haiku, `irreversible-void-guardrail` | 37,972 in 6.6 s | 8,258 in 4.1 s | 9,470 in 4.8 s |
| Haiku, `zero-match-and-tenant-boundary` | 22,276 in 6.1 s | 19,782 in 4.8 s | 12,085 in 5.0 s |
| Haiku, `cross-entity-escalation` | 47,509 in 8.7 s | 13,367 in 4.1 s | 13,293 in 5.5 s |

[This CSV file](../benchmarks/heldout-desk-requests.csv) has the tokens and cost of all 499 requests.

### Why Talvy lost with Haiku

Haiku wrote reasonable queries that Talvy v0.5 refused. Each refusal cost another request. The five tasks with a failed call account for 94% of the extra cost over the hand-written server.

| What Haiku sent | Failed calls | Since `6e4eac8` |
| --- | ---: | --- |
| A `limit` above the 50 rows of the entity | 4 | Talvy lowers it to the maximum |
| `include` with a relation that always comes along | 3 | Accepted |
| `null`, to find tickets without an assignee | 3 | `null` and `{ isNull: true }` work on nullable fields |
| `ref` as a label for a query in a `batch` | 2 | `as` and `ref` both label a query |
| `customer_region`, a name that Talvy's own error hint had suggested | 1 | The hint lists the names that `where` takes |

Unit tests cover all five fixes.

### The same tasks after the fixes

**This run is not held-out.** The five fixes came from these same tasks, so it shows that they work here and says nothing about an app Talvy has never seen. That claim needs a new desk.

We ran Haiku again with the fixes of `6e4eac8`, three times per task, without the browser. **Talvy still loses to the hand-written server on time and cost.** It took 21.7% longer and cost 19.4% more. It used 20.8% fewer tokens, and both passed every task.

| | Hand-written MCP | Talvy MCP |
| --- | ---: | ---: |
| Success rate | 100% (24 of 24) | 100% (24 of 24) |
| Wrong writes | 0 | 0 |
| Failed tool calls | 0 | 1 |
| Total tokens, median | 12,924 | 10,234 |
| Tool calls, median | 2 | 2 |
| Time, median | 4.0 s | 4.9 s |
| Time, 95th percentile | 5.0 s | 6.0 s |
| Cost of all runs | $0.0145 | $0.0173 |
| Cost without prompt caching | $0.0337 | $0.0330 |

- **One call still failed, where 13 did before.** It sent `entity` next to `batch`. `e011e93` accepts that, and no benchmark has measured it.
- **Don't compare its cost with the tables above.** Both servers started this run with part of their prompt in the cache, and the first run started with an empty one. Compare the two columns with each other.
- **The file calls it "Talvy v0.5".** All runs are in [this JSON file](../benchmarks/heldout-desk-haiku-rerun-6e4eac8.json), unedited. The name comes from the benchmark's config, which was still the frozen one. The file doesn't record the commit either. Its Talvy tool definitions are 3,439 characters long, which is what the fixed code produces, against 3,427 in v0.5.

### Before you quote these numbers

- **All three failed v0.5 runs had the right answer.** The graders were frozen, so they stay failed. Sonnet found the right ticket in the browser twice, and then named another one in case "open" meant any unresolved ticket. Haiku answered "14, totaling $81,408.75", and the grader didn't expect a comma after the 14.
- **We wrote every side.** The same people made Talvy, the hand-written server, the tasks and the graders. The hand-written server has 11 tools in 6,274 characters, against 2 tools in 3,427 for Talvy, and both use the same queries.
- **It is small.** There are 16 runs per column with Sonnet and 24 with Haiku, from one day with Claude Code 2.1.358. In the v0.5 runs, every column started with an empty prompt cache.
- **No run wrote anything it shouldn't have**, and no private column or row of the other tenant reached a model.

```bash
node packages/benchmark/heldout-desk/run.mjs sonnet 2 benchmarks-out/heldout-desk-sonnet   # $1.43 at list prices
node packages/benchmark/heldout-desk/run.mjs haiku 3 benchmarks-out/heldout-desk-haiku     # $0.14
```

