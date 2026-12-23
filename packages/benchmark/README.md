# @talvy/benchmark

Gives one model the same tasks through a browser and through your MCP server, and records success, tokens, cost, time and unwanted writes. It was made for [Talvy](https://www.npmjs.com/package/@talvy/core), and works with any MCP server.

```bash
npm install --save-dev @talvy/benchmark @talvy/cli playwright @ai-sdk/anthropic
npx playwright install chromium
```

```js
// talvy.benchmark.mjs
import { defineBenchmark } from "@talvy/benchmark";

const app = "http://localhost:3000";

export default defineBenchmark({
  name: "Catalog tasks, browser vs MCP",
  appUrl: app,
  mcpUrl: `${app}/api/mcp`,
  mcpHeaders: { authorization: `Bearer ${process.env["BENCHMARK_TOKEN"]}` },
  provider: { kind: "anthropic", model: "claude-sonnet-5-6" },
  repetitions: 5,
  tasks: [
    {
      id: "cheapest-active",
      prompt: "What is the cheapest active product, and how much does it cost? Don't change anything.",
      // Compare the answer with data you know.
      verify: ({ answer }) => /cable tidy/i.test(answer) && /4\.50/.test(answer),
    },
  ],
  thresholds: { minSuccessRate: 0.8, maxWrongWrites: 0 },
});
```

```bash
npx @talvy/cli benchmark --config talvy.benchmark.mjs --out benchmark-results --fail-on-regression
```

This prints a table and writes `talvy-benchmark.json` and `talvy-benchmark.html`. With `--fail-on-regression`, a missed threshold ends in an error, for CI.

| Runner | Runs when you set |
| --- | --- |
| `browser` | `appUrl` |
| `talvy` | `mcpUrl`, or `talvyMcp` for a stdio server |
| `baseline-mcp` | `baselineMcp`, another MCP server to compare with |

| Provider `kind` | Needs |
| --- | --- |
| `anthropic`, `openai`, `openai-compatible` | The matching `@ai-sdk/*` package and an API key |
| `claude-cli` | Claude Code installed and signed in |
| `mock` | Nothing. It returns numbers you typed in, so use it only to try a config |

- For tasks that write, add `reset` to restore the data before every run and `getState` to read what really changed. `verify` gets that as `state`, and can return `{ passed: false, wrongWrite: true }`.
- A `reset` that fails before the first run stops the benchmark. After that, it only fails the run it was for.
- The files are written again after every run, so a benchmark you stop halfway keeps its results.
- `claude-cli` also records the tokens of every single request, and the cost is what Claude Code reports. A run that hits the time limit keeps its tool calls and tokens, and its cost counts as unknown.
- Every runner gets the same system prompt and step limit, and they take turns.
- The JSON and HTML hold the prompts and every tool call with its full answer. Look for private data before you publish them.
- Measure a production build. A dev server compiles on the first visit.

## From code

```ts
// scripts/benchmark.mts
import { formatTerminalTable, runBenchmark } from "@talvy/benchmark";
import config from "../talvy.benchmark.mjs";

const report = await runBenchmark(config, { outDir: "benchmark-results" });
console.log(formatTerminalTable(report));
```

ESM only. Needs Node 22.12 or later. For the full guide, run `npx @talvy/cli skill print references/benchmark.md`.
