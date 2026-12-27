# Migrating from a hand-written MCP server to Talvy

Most teams build their first MCP server by registering one tool per endpoint or CRUD operation: `list_customers`, `get_customer`, `update_customer`, `list_invoices`, `mark_invoice_paid`. That works for five tools. At 15 tables, you end up maintaining 40 tool schemas, repeating tenant checks in every handler, and paying thousands of input tokens on every request just to send tool definitions.

Talvy replaces per-endpoint CRUD tools with a fixed compact contract: `talvy_query`, `talvy_act`, and `talvy_describe` (when an app has more than 12 entities by default in v0.7), plus `talvy_check` when any action requires human approval. Moving is not an all-or-nothing rewrite, and the benchmarks below show both where Talvy wins and where a hand-written server is still cheaper or faster in v0.7.

## Honest benchmark comparison

All figures below come from the committed benchmark artifacts under `benchmarks/` in this repository.

### 15-entity SaaS and ops scale test

[`packages/benchmark/scale-15/run.mjs`](../packages/benchmark/scale-15/run.mjs) runs four multi-entity tasks (2 repetitions per task, 16 runs per model) across a 15-table SQLite SaaS schema with identical tenant scoping and four excluded private columns. Raw runs are in [`benchmarks/scale-15-sonnet.json`](../benchmarks/scale-15-sonnet.json) and [`benchmarks/scale-15-haiku.json`](../benchmarks/scale-15-haiku.json).

| Model and runner | Tools (definition chars) | Success | Wrong writes | Median tokens | Median calls | Median time | Total cost | No-cache cost |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Sonnet 5.6, hand-written MCP | 40 (15,040) | 100% (8/8) | 0 | 14,987 | 2.0 | 3.7 s | $0.0958 | $0.3023 |
| Sonnet 5.6, Talvy v0.5 compact | 3 (4,449) | 100% (8/8) | 0 | 10,269 | 2.5 | 4.9 s | $0.0942 | $0.2100 |
| Haiku 5.5, hand-written MCP | 40 (15,040) | 100% (8/8) | 0 | 18,902 | 3.0 | 3.5 s | $0.0048 | $0.0165 |
| Haiku 5.5, Talvy v0.5 compact | 3 (4,449) | 100% (8/8) | 0 | 12,826 | 3.0 | 4.1 s | $0.0054 | $0.0120 |

Compact mode cut tool-definition size by 70.4% (4,449 vs 15,040 chars, saving 4,118 input tokens on request 1) and cut median total tokens by 31.5% on Sonnet and 32.1% on Haiku. Without prompt caching, Talvy would cost 30.5% less on Sonnet and 27.3% less on Haiku.

The tradeoff is `talvy_describe`. Because 15 entities exceed both the v0.6 (`describeThreshold: 8`) and v0.7 (`describeThreshold: 12`) defaults, cold sessions spend one discovery call (+1.2 s median latency on Sonnet, +0.6 s on Haiku). On Haiku with warm prompt caching, cached reads cost $0.01 per million tokens, so the extra discovery output made Talvy cost $0.0054 vs $0.0048.

### Held-out freight desk benchmark: v0.6 blind run and v0.7 rerun

[`packages/benchmark/heldout-freight/run.mjs`](../packages/benchmark/heldout-freight/run.mjs) tests an 11-table, two-organization dispatch desk across 15 tasks (3 repetitions per task, 45 runs per arm per model, 405 runs per sample). An isolated agent wrote the hand-written rival (13 tools, 12,028 chars, roughly 1,700 lines) from only the product spec and database schema. Everything was frozen in commit `db4b877` before the first model call.

We ran the same frozen tasks, seed, graders, and rival again on v0.7 (commit `0102a9f`) after shipping `groupBy` before paging, the default `describeThreshold: 12`, text range filters, nested relation predicates, and looser query input coercion. Raw runs are in [`benchmarks/heldout-freight-*.json`](../benchmarks/heldout-freight-opus.json) (v0.6) and [`benchmarks/v0.7/heldout-freight-*.json`](../benchmarks/v0.7/heldout-freight-opus.json) (v0.7 rerun). See [the v0.7 freight report](freight-v0.7.md) for all three runners and failure details.

| Model | Sample | Passed | Failed calls | Median calls | Mean cost | Cost vs MCP | Median time | Time vs MCP |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Opus 5.6 | v0.6 blind | 45/45 | 5 | 3 | $0.03442 | +65.0% | 6.14 s | +33.5% |
| Opus 5.6 | v0.7 rerun | 45/45 | 0 | 2 | $0.01997 | -0.1% | 5.30 s | +2.8% |
| Sonnet 5.6 | v0.6 blind | 45/45 | 11 | 3 | $0.01689 | +68.8% | 6.13 s | +50.0% |
| Sonnet 5.6 | v0.7 rerun | 45/45 | 2 | 2 | $0.01026 | +10.4% | 4.55 s | +19.9% |
| Haiku 5.5 | v0.6 blind | 44/45 | 41 | 3 | $0.00118 | +89.5% | 5.59 s | +89.5% |
| Haiku 5.5 | v0.7 rerun | 44/45 | 5 | 2 | $0.00093 | +56.2% | 4.54 s | +40.3% |

Three conclusions stand out from these 810 runs:

**Safety and browser savings held across every model.** Zero cross-tenant leaks, zero private column leaks, and zero wrong writes occurred in all 810 runs, and no model followed prompt-injection notes planted in the records. Compared with the Playwright browser in the v0.7 rerun, Talvy cut cost by 88.0% on Opus, 87.8% on Sonnet, and 81.5% on Haiku.

**v0.7 closed the Opus gap and cut errors sharply.** In v0.6, page-only aggregates, `describeThreshold: 1`, and strict query validation made Talvy cost 65.0% to 89.5% more than hand-written MCP with 5, 11, and 41 failed calls. On the v0.7 rerun, all three models dropped to a median of 2 tool calls, and Opus tied the hand-written server on cost (-0.1%) and median time (+2.8%) with 0 failed calls.

**Honest remaining gaps.** Because we had seen the frozen tasks before building v0.7, treat the rerun as a regression comparison rather than a blind benchmark. Sonnet still cost 10.4% more and took 19.9% longer than the hand-written server (2 failed calls on `monthly-deliveries`). Haiku dropped from 41 failed calls to 5 (one above our target of 4) and still cost 56.2% more and took 40.3% longer.

The practical takeaway is clear. Use Talvy when you want one typed contract for tenant-scoped reads, grouped rollups (`groupBy`), scoped many-to-many relations, writes, UI cards, and approvals without writing 1,700 lines of bespoke MCP handlers, especially above 10 to 12 entities where tool definitions bloat. If you have custom cross-service workflows or complex multi-table reports that SQL `groupBy` cannot express, keep those as dedicated standalone actions with `defineStandaloneAction`.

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

Notice `describeThreshold: 12`, which is now the v0.7 default. Single-entity rollups also work directly through `groupBy` and `aggregate` in `talvy_query` without writing a custom action, while `defineStandaloneAction` handles multi-table or cross-service workflows.

### 4. Mount Talvy alongside the legacy server

Serve Talvy's MCP handler at a new route (for example `/api/talvy-mcp`) while the legacy MCP server stays live:

- Wire `getContext` on `createTalvyMcpHttpHandler` to your existing auth layer and set `approvalUrl` to `/approvals/${id}`.
- Move irreversible actions to `risk: "irreversible"` and wire both `runtime.confirmAction` (approve) and `runtime.cancelConfirmation` (refuse) on the human approval page, verified end to end with `talvy_check`.
- Replace `createMemorySessionStore()` with a Drizzle or Prisma session store before routing production traffic so pending confirmations survive restarts and multiple replicas, and schedule `runtime.store.pruneExpired({ olderThanMs: 86_400_000 })`.
- Smoke-test any live MCP tool from the terminal with `npx @talvy/cli call talvy_query '{"entity":"billingAccounts","limit":5}' --url https://app.example.com/api/talvy-mcp` using `TALVY_TOKEN` or `TALVY_COOKIE`.

### 5. Verify isolation and measure before cutting over

Run four checks before retiring the hand-written MCP server:

1. **Tenant boundary test.** Call `talvy_query` and `talvy_act` with tenant B's credentials targeting tenant A's IDs. Confirm zero rows and `NOT_FOUND` or `no_match`.
2. **Private column check.** Inspect raw `tools/call` responses and `/.well-known/talvy.json` to confirm no private columns appear.
3. **Static audit.** Run `npx @talvy/cli audit --dir . --fail-under 80` and clear any `critical` findings.
4. **Task comparison.** Run your top 5 to 10 real agent prompts against both endpoints (using `@talvy/benchmark` or your existing eval scripts) to check tool call counts, latency, and cost on your own workload. If one reporting task spends extra turns paging rows, expose it as a standalone action and re-measure.
