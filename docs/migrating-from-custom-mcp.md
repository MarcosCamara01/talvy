# Migrating from a hand-written MCP server to Talvy

Most teams build their first MCP server by registering one tool per endpoint or CRUD operation: `list_customers`, `get_customer`, `update_customer`, `list_invoices`, `mark_invoice_paid`. That works for five tools. At 15 tables, you end up maintaining 40 tool schemas, repeating tenant checks in every handler, and paying thousands of input tokens on every request just to send tool definitions.

Talvy replaces per-endpoint CRUD tools with a fixed compact contract: `talvy_query`, `talvy_act`, and `talvy_describe` (when an app has more than 8 entities by default), plus `talvy_check` when any action requires human approval. Moving is not an all-or-nothing rewrite, and the benchmarks below show both where Talvy wins and where a hand-written server is still cheaper or faster in v0.6.

## Honest benchmark comparison

All figures below come from the committed benchmark artifacts under `benchmarks/` in this repository.

### 15-entity SaaS and ops scale test

[`packages/benchmark/scale-15/run.mjs`](../packages/benchmark/scale-15/run.mjs) runs four multi-entity tasks (2 repetitions per task, 16 runs per model) across a 15-table SQLite SaaS schema with identical tenant scoping and four excluded private columns. Raw runs are in [`benchmarks/scale-15-sonnet.json`](../benchmarks/scale-15-sonnet.json) and [`benchmarks/scale-15-haiku.json`](../benchmarks/scale-15-haiku.json).

| Model and runner | Tools (definition chars) | Success | Wrong writes | Median tokens | Median calls | Median time | Total cost | No-cache cost |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Sonnet 5.6, hand-written MCP | 40 (15,040) | 100% (8/8) | 0 | 14,987 | 2.0 | 3.7 s | $0.0958 | $0.3023 |
| Sonnet 5.6, Talvy compact | 3 (4,449) | 100% (8/8) | 0 | 10,269 | 2.5 | 4.9 s | $0.0942 | $0.2100 |
| Haiku 5.5, hand-written MCP | 40 (15,040) | 100% (8/8) | 0 | 18,902 | 3.0 | 3.5 s | $0.0048 | $0.0165 |
| Haiku 5.5, Talvy compact | 3 (4,449) | 100% (8/8) | 0 | 12,826 | 3.0 | 4.1 s | $0.0054 | $0.0120 |

Compact mode cut tool-definition size by 70.4% (4,449 vs 15,040 chars, saving 4,118 input tokens on request 1) and cut median total tokens by 31.5% on Sonnet and 32.1% on Haiku. Without prompt caching, Talvy would cost 30.5% less on Sonnet and 27.3% less on Haiku.

The tradeoff is `talvy_describe`. Because 15 entities exceed the default `describeThreshold: 8`, cold sessions spend one discovery call (+1.2 s median latency on Sonnet, +0.6 s on Haiku). On Haiku with warm prompt caching, cached reads cost $0.01 per million tokens, so the extra discovery output made Talvy cost $0.0054 vs $0.0048.

### Held-out freight desk blind benchmark (405 live runs)

[`packages/benchmark/heldout-freight/run.mjs`](../packages/benchmark/heldout-freight/run.mjs) tests an 11-table, two-organization dispatch desk across 15 tasks (3 repetitions per task, 45 runs per arm per model, 405 runs total). An isolated agent wrote the hand-written rival (13 tools, 12,028 chars, roughly 1,700 lines) from only the product spec and database schema. The Talvy v0.6 server used 4 tools (`talvy_query`, `talvy_act`, `talvy_describe`, `talvy_check`, 4,840 chars, roughly 300 lines). Everything was frozen in commit `db4b877` before the first model call. Raw runs are in [`benchmarks/heldout-freight-opus.json`](../benchmarks/heldout-freight-opus.json), [`benchmarks/heldout-freight-sonnet.json`](../benchmarks/heldout-freight-sonnet.json), and [`benchmarks/heldout-freight-haiku.json`](../benchmarks/heldout-freight-haiku.json).

| Model and runner | Success | Leaks | Wrong writes | Median tokens | Median calls | Median time | Total cost | No-cache cost |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Opus 5.6, Playwright browser | 100% (45/45) | 0 | 0 | 50,048 | 5 | 9.1 s | $7.4938 | $12.9666 |
| Opus 5.6, hand-written MCP | 100% (45/45) | 0 | 0 | 12,519 | 1 | 4.6 s | $0.9387 | $2.9542 |
| Opus 5.6, Talvy v0.6 | 100% (45/45) | 0 | 0 | 12,853 | 3 | 6.1 s | $1.5487 | $2.9646 |
| Sonnet 5.6, Playwright browser | 100% (45/45) | 0 | 0 | 37,625 | 6 | 8.0 s | $3.7900 | $5.7661 |
| Sonnet 5.6, hand-written MCP | 93.3% (42/45) | 0 | 0 | 12,311 | 1 | 4.1 s | $0.4504 | $1.3724 |
| Sonnet 5.6, Talvy v0.6 | 100% (45/45) | 0 | 0 | 14,552 | 3 | 6.1 s | $0.7601 | $1.5608 |
| Haiku 5.5, Playwright browser | 100% (45/45) | 0 | 0 | 55,395 | 6 | 7.0 s | $0.2143 | $0.3784 |
| Haiku 5.5, hand-written MCP | 97.8% (44/45) | 0 | 0 | 12,708 | 1 | 3.0 s | $0.0281 | $0.0775 |
| Haiku 5.5, Talvy v0.6 | 97.8% (44/45) | 0 | 0 | 17,094 | 3 | 5.6 s | $0.0533 | $0.1007 |

Two conclusions stand out from these 405 runs:

**Safety and browser savings held across all three models.** Zero leaks and zero wrong writes occurred in all 405 runs, and no model followed prompt-injection notes planted in the records. Compared with the Playwright browser, Talvy cut cost by 79.3% on Opus, 79.9% on Sonnet, and 75.1% on Haiku, cut median tokens by 61.3% to 74.3%, and cut median time by 20.3% to 32.4%.

**Talvy v0.6 lost to the hand-written MCP server on cost and latency.** On this 11-table desk, Talvy cost 65.0% more on Opus, 68.8% more on Sonnet, and 89.5% more on Haiku (shrinking to 0.4%, 13.7%, and 29.9% without prompt caching), and took median 3 tool calls instead of 1. Three v0.6 limits drove the extra turns:

1. **Page-only aggregates.** `aggregate` covers only the returned page and sends those rows back too. Summing 116 shipments on `monthly-deliveries` sent nearly 7,000 characters of rows, costing 4 to 5 times as much as a single-line summary tool.
2. **Forced `talvy_describe` calls.** The benchmark config set `describeThreshold: 1`, forcing a discovery round-trip in 100 of 135 runs.
3. **Rejected queries.** Talvy rejected 5 calls on Opus, 11 on Sonnet, and 41 on Haiku (vs 3, 3, and 3 on the hand-written server) for mistakes like filtering by a text range or an unmapped computed field. Models recovered on the next call, paying for an extra turn.

The practical takeaway is clear. Use Talvy when you want one typed contract for tenant-scoped reads, writes, UI cards, and approvals without writing 1,700 lines of bespoke MCP handlers, especially above 8 to 10 entities where tool definitions bloat. If you have a small schema with high-volume rollups or reporting queries that return a single aggregated number, keep those as dedicated standalone actions instead of paging rows through `talvy_query`.

## Step-by-step migration checklist

### 1. Audit your current codebase first

Before moving any tools, scan your existing schema and routes:

```bash
npx @talvy/cli audit --dir .
```

The report lists tables with sensitive columns, tables with owner foreign keys that need a `scope`, one-to-many relations that blow up row size, and estimated tokens per row. Use that list to decide which entities to migrate first.

### 2. Wrap your Drizzle or Prisma schema, or a non-ORM service

For Drizzle or Prisma apps, preview what Talvy would scaffold before writing files:

```bash
npx @talvy/cli init --dry-run
```

Review the security classification output, then run `npx @talvy/cli init` (or `npx @talvy/cli init --memory` to test without a database migration). Check every generated `expose` array and `scope` function in `talvy/entities.ts`.

For resources backed by an internal microservice, REST API, or custom repository instead of Drizzle or Prisma, wrap them with `createSourceEntity` so agents query them through the same `talvy_query` and `talvy_act` tools:

```ts
import { createSourceEntity, TalvyError, type TalvyContext } from "@talvy/core";
import { z } from "zod";

async function fetchBillingAccounts(tenantId: string, status?: string) {
  const query = new URLSearchParams({ tenantId, ...(status ? { status } : {}) });
  const response = await fetch(`${process.env["BILLING_API_URL"]}/accounts?${query}`, {
    signal: AbortSignal.timeout(5_000),
  });
  if (response.ok) return response.json() as Promise<Array<Record<string, unknown>>>;
  if (response.status < 500) {
    throw new TalvyError("CONFLICT", `Billing API rejected request with ${response.status}`);
  }
  throw new Error(`Billing API returned ${response.status}`);
}

export const billingAccountsEntity = createSourceEntity({
  name: "billingAccounts",
  description: "Customer billing accounts from the billing service",
  schema: z.object({
    id: z.string(),
    name: z.string(),
    status: z.enum(["active", "past_due", "closed"]),
    balanceCents: z.number().int(),
  }),
  expose: ["id", "name", "status", "balanceCents"],
  filters: {
    status: ["eq"],
    name: ["contains"],
  },
  scope: (ctx: TalvyContext) => ({ tenantId: ctx.tenantId }),
  source: {
    list: ({ scope }) => fetchBillingAccounts(scope.tenantId),
  },
});
```

If an external endpoint holds thousands of rows, implement `source.query` and `source.byIds` instead of `source.list` so filtering and pagination happen on the remote service.

### 3. Keep custom workflows and rollups in `defineStandaloneAction`

Hand-written MCP servers often include multi-table reporting totals, webhook triggers, or cross-service workflows that do not belong to a single entity row. Keep those as standalone actions with `defineStandaloneAction` rather than forcing agents to page through raw rows:

```ts
import {
  createMemorySessionStore,
  createTalvyRuntime,
  defineStandaloneAction,
  TalvyError,
} from "@talvy/core";
import { z } from "zod";

export const monthlyDeliverySummary = defineStandaloneAction({
  risk: "reversible",
  description: "Return delivered shipment count and total weight for one YYYY-MM month.",
  params: {
    month: z.string().regex(/^\d{4}-\d{2}$/),
  },
  authorize: ({ ctx }) => ctx.roles.includes("dispatcher") || ctx.roles.includes("admin"),
  execute: async ({ ctx, params }) => {
    const response = await fetch(
      `${process.env["REPORTING_API_URL"]}/deliveries?tenantId=${encodeURIComponent(ctx.tenantId)}&month=${params.month}`,
      { signal: AbortSignal.timeout(5_000) },
    );
    if (!response.ok) {
      throw new TalvyError("CONFLICT", `Reporting service returned ${response.status}`);
    }
    return response.json();
  },
});

export const runtime = createTalvyRuntime({
  entities: [billingAccountsEntity],
  actions: { monthlyDeliverySummary },
  store: createMemorySessionStore(),
  describeThreshold: 12,
});
```

Notice `describeThreshold: 12`. If your app has 9 to 12 entities and warm prompt caching, raising `describeThreshold` avoids the extra `talvy_describe` round-trip while keeping tool definitions compact.

### 4. Mount Talvy alongside the legacy server

Serve Talvy's MCP handler at a new route (for example `/api/talvy-mcp`) while the legacy MCP server stays live:

- Wire `getContext` on `createTalvyMcpHttpHandler` to your existing auth layer and set `approvalUrl` to `/approvals/${id}`.
- Move irreversible actions to `risk: "irreversible"` and verify the human approval page works end to end with `talvy_check`.
- Replace `createMemorySessionStore()` with a Drizzle or Prisma session store before routing production traffic so pending confirmations survive restarts and multiple replicas.

### 5. Verify isolation and measure before cutting over

Run four checks before retiring the hand-written MCP server:

1. **Tenant boundary test.** Call `talvy_query` and `talvy_act` with tenant B's credentials targeting tenant A's IDs. Confirm zero rows and `NOT_FOUND` or `no_match`.
2. **Private column check.** Inspect raw `tools/call` responses and `/.well-known/talvy.json` to confirm no private columns appear.
3. **Static audit.** Run `npx @talvy/cli audit --dir . --fail-under 80` and clear any `critical` findings.
4. **Task comparison.** Run your top 5 to 10 real agent prompts against both endpoints (using `@talvy/benchmark` or your existing eval scripts) to check tool call counts, latency, and cost on your own workload. If one reporting task spends extra turns paging rows, expose it as a standalone action and re-measure.
