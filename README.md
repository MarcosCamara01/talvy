<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/banner-dark.svg" />
    <source media="(prefers-color-scheme: light)" srcset="assets/banner-light.svg" />
    <img alt="Talvy: Agent-native TypeScript framework" src="assets/banner-light.svg" width="840" />
  </picture>
</p>

# Talvy

Talvy is an agent-native TypeScript framework for static HTML sites, zero-backend browser apps, hybrid public-and-private storefronts, Drizzle (SQLite, PostgreSQL, MySQL), Prisma, custom APIs, Web Components, React, Next.js App Router, Vercel AI SDK, MCP, and WebMCP. Define an entity or client action once with an explicit allowlist and get five fail-closed channels from one contract:

1. **Interactive UI cards at zero extra LLM turns.** `<talvy-card>` and React cards filter, page, and run actions directly against your server.
2. **Compact static tool contracts.** `talvy_query` and `talvy_act` (plus `talvy_describe` above 12 entities) for Vercel AI SDK (`@talvy/ai-sdk`), MCP (`@talvy/mcp`), and browser WebMCP (`@talvy/client/webmcp`), with SQL-pushed column projection, `groupBy` aggregates, short session refs, and batch reads.
3. **Zero-context agent discovery.** Fail-closed `/.well-known/talvy.json` (with opt-in `access: "public"` hybrid catalogs), `/llms.txt` and `Accept: text/markdown` negotiation (including Cloudflare, Vercel, and Netlify static edge middleware), RFC 8288 `Link` headers, RFC 9728 `401` challenges, compact WebMCP, and a composable automated-browser JS API (`registerTalvyAgentSurface`, `registerStaticTalvyBrowser`, and `registerClientActions`).
4. **Two-tier write safety.** Real tool receipt verification (`confirmedAction`) for reversible writes and server-bound single-use human confirmation (with `cancelConfirmation` refusal and signed-in `/approvals/[id]` pages) for irreversible writes.
5. **Stateless session memory.** KV-cacheable session state in SQLite, PostgreSQL, MySQL, Prisma (`SessionStore`), or in memory (`createMemorySessionStore`), with `pruneExpired` retention.

## Quick start

Audit an existing codebase or scaffold scoped entities without touching your database:

```bash
npx @talvy/cli audit --dir . --fail-under 80
npx @talvy/cli init --dry-run
npx @talvy/cli call talvy_query '{"entity":"orders","limit":5}' --url https://app.example.com/api/mcp
```

Query and aggregate across full filtered sets before paging:

```ts
const { card } = await runtime.query(ctx, "orders", {
  where: { createdAt: { gte: "2026-01-01", lt: "2026-02-01" } },
  groupBy: ["status"],
  aggregate: "sum_amountCents",
  orderBy: "sum_amountCents:desc",
  limit: 5,
});
```

Talvy requires Node.js 22.12+ and Zod 4.5+. See [Zod 3, Zod 4 and Standard Schema](docs/zod-compatibility.md) if your app uses Zod 3.

## Held-out freight benchmark (v0.7)

Across 405 blind runs on a held-out multi-tenant freight desk (11 tables, 15 tasks, 3 repetitions), Talvy recorded **zero leaks and zero wrong writes**. Against a Playwright browser on the same 405 runs, Talvy v0.7 cut cost by **88.0%** on Opus ($0.8987 vs $7.4649), **87.8%** on Sonnet ($0.4615 vs $3.7685), and **81.5%** on Haiku ($0.0419 vs $0.2268), with 76.6% to 77.8% fewer tokens and 39.9% to 45.1% lower median latency.

Each row below compares Talvy with a blind hand-written MCP server in the same sample (costs are per run):

| Model | Sample | Passed | Failed calls | Median calls | Mean cost | Cost vs MCP | Median time | Time vs MCP |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Opus | [v0.6](benchmarks/heldout-freight-opus.json) | 45/45 | 5 | 3 | $0.03442 | +65.0% | 6.14 s | +33.5% |
| Opus | [v0.7 first](benchmarks/v0.7/first/heldout-freight-opus.json) | 45/45 | 5 | 2 | $0.02081 | +7.0% | 5.20 s | +10.1% |
| Opus | [v0.7 rerun](benchmarks/v0.7/heldout-freight-opus.json) | 45/45 | 0 | 2 | $0.01997 | -0.1% | 5.30 s | +2.8% |
| Sonnet | [v0.6](benchmarks/heldout-freight-sonnet.json) | 45/45 | 11 | 3 | $0.01689 | +68.8% | 6.13 s | +50.0% |
| Sonnet | [v0.7 first](benchmarks/v0.7/first/heldout-freight-sonnet.json) | 45/45 | 6 | 2 | $0.01041 | +6.4% | 4.65 s | +23.0% |
| Sonnet | [v0.7 rerun](benchmarks/v0.7/heldout-freight-sonnet.json) | 45/45 | 2 | 2 | $0.01026 | +10.4% | 4.55 s | +19.9% |
| Haiku | [v0.6](benchmarks/heldout-freight-haiku.json) | 44/45 | 41 | 3 | $0.00118 | +89.5% | 5.59 s | +89.5% |
| Haiku | [v0.7 first](benchmarks/v0.7/first/heldout-freight-haiku.json) | 45/45 | 23 | 3 | $0.00105 | +75.9% | 5.34 s | +60.9% |
| Haiku | [v0.7 rerun](benchmarks/v0.7/heldout-freight-haiku.json) | 44/45 | 5 | 2 | $0.00093 | +56.2% | 4.54 s | +40.3% |

## Zero-context browser and discovery benchmark (v0.8)

On a 60-order, 6-page, 4-tab multi-tenant SaaS app with neutral prompts (no mention of Talvy, no WebMCP, no `curl`), `registerTalvyAgentSurface` attaches a frozen `window.talvy` API and replaces the competing human UI only when `navigator.webdriver === true` (zero DOM changes for human browsers, 1-click **Switch to standard UI** escape hatch verified in 2 calls). Totals across 3 tasks x 2 models (Sonnet 5.6 and Haiku 5.5, [agent-surface-js.json](benchmarks/v0.8/agent-surface-js.json)):

| Condition | Passed | Used `window.talvy` | Calls | Total tokens | Total time | Total cost | Leaks |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `baseline-eval` | 6/6 | 0/6 | 34 | 265,137 | 85.4 s | $0.1728 | 0 |
| `js-console-only` | 6/6 | 0/6 | 31 | 254,042 (-4.2%) | 73.8 s | $0.1628 (-5.8%) | 0 |
| `js-banner-no-input` | 6/6 | 4/6 | 26 | 201,896 (-23.9%) | 59.9 s | $0.1248 (-27.8%) | 0 |
| `js-pure-surface-no-input` | 6/6 | 6/6 | 20 | 88,511 (-66.6%) | 51.1 s | $0.0510 (-70.5%) | 0 |

Real-package blind verification across all five zero-context channels (MCP, HTTP Markdown + RFC 9728, `/usr/bin/curl`, compact WebMCP, and default `<talvy-card>`) passed **20/20** with zero leaks and zero auto-approvals ([zero-context-discovery.json](benchmarks/v0.8/zero-context-discovery.json)).

See [Full benchmarks and methodology](docs/benchmarks.md) (store, 15-entity scale, held-out freight, support desk, and v0.8 discovery) and the [Freight v0.7 comparison](docs/freight-v0.7.md) for all runners, failure disclosures, and verification scripts.

## Guides

| Guide | What you get |
| --- | --- |
| [Use Talvy on any website](docs/any-website.md) | Pick the right setup for static sites, zero-backend SPAs, hybrid public+private storefronts, SaaS databases, or headless APIs |
| [Next.js and Drizzle](docs/quickstart-drizzle.md) | A shop on SQLite or PostgreSQL that Claude Code can read, and change after you approve it |
| [Next.js and Prisma](docs/quickstart-prisma.md) | The same shop with Prisma 7 |
| [Try it without a migration](docs/try-in-memory.md) | Talvy in an existing Next.js app with `createMemorySessionStore` |
| [Without an ORM](docs/without-an-orm.md) | Agents on top of an HTTP API or service with `createSourceEntity` |
| [Outside Next.js](docs/other-servers.md) | Hono, Express, or any Fetch server with `@talvy/core/http` |
| [Permissions and writes in another service](docs/other-services.md) | Async `scope`, external writes with idempotency keys, and `talvy_check` |
| [Many-to-many relations](docs/many-to-many.md) | Scoped join tables and implicit relations across Drizzle, Prisma, and API sources |
| [MCP, ChatGPT and WebMCP](docs/mcp-and-chatgpt.md) | Authenticated MCP servers, discovery manifests, and browser WebMCP tools |
| [Zero-context agent discovery](docs/zero-context-discovery.md) | Auth-safe `/llms.txt`, RFC 8288 `Link`, RFC 9728, compact WebMCP, `<talvy-card>` forms, and `registerTalvyAgentSurface` |
| [Static sites without a backend](docs/static-sites.md) | `talvy build --static`, `talvy mcp --static`, clean per-page `.md`, `/llms.txt`, and zero-overhead browser discovery for HTML/CSS sites |
| [Client-side actions without a backend](docs/client-actions.md) | Zero-backend typed JavaScript actions in `@talvy/client` with `defineClientAction`, `registerClientAction`, `window.talvy`, and WebMCP |
| [Multi-tenant security](docs/multi-tenant-security.md) | Fail-closed `expose` allowlists, `scope`, row-locked approvals, and receipt verification |
| [Migrating from custom MCP](docs/migrating-from-custom-mcp.md) | Moving from per-endpoint MCP tools to Talvy, with v0.6 and v0.7 tradeoffs |
| [Audit in CI](docs/audit-in-ci.md) | Running `talvy audit`, `--format markdown`, and the reusable GitHub Action on pull requests |
| [Benchmarks](docs/benchmarks.md) | Full store, 15-entity scale, held-out freight, and support-desk benchmark tables |
| [Freight v0.7 comparison](docs/freight-v0.7.md) | Measured v0.6 vs. v0.7 cost, latency, and error breakdown across all runners |
| [Launch notes](docs/launch-notes.md) | Release notes backed by committed benchmark traces |
| [Upgrading](docs/upgrading.md) | Release highlights and upgrade steps from v0.3 through 0.9.0 |
| [Zod compatibility](docs/zod-compatibility.md) | Zod 3, Zod 4, and Standard Schema guidance |

## Packages

- `talvy` (`packages/talvy`): Umbrella package re-exporting every scoped library under subpaths (`talvy/drizzle`, `talvy/next/client`, etc.) plus the `talvy` CLI.
- `@talvy/core` (`packages/core`): `defineEntity`, `createSourceEntity`, `defineStandaloneAction`, `createTalvyRuntime`, `confirmedAction`, `TalvyPostCommitError`, `createDiscoveryManifest`, `createMemorySessionStore`, and standard Fetch handlers in `@talvy/core/http`.
- `@talvy/drizzle` (`packages/drizzle`): SQLite, PostgreSQL (`@talvy/drizzle/pg`), and MySQL (`@talvy/drizzle/mysql`) compiler, `groupBy` pushdown, windowed aggregates, and row-locked session store.
- `@talvy/prisma` (`packages/prisma`): Structural Prisma adapter (`createPrismaEntity`, `definePrismaAction`, `createPrismaSessionStore`) with strict projected `select` and transactional writes.
- `@talvy/client` (`packages/client`): Zero-inference RPC client, canonical wire schemas (`@talvy/client/protocol`), `<talvy-card>` Web Component (`registerTalvyView`), WebMCP adapter (`@talvy/client/webmcp`, `registerTalvyWebMcp`), automated-browser JS API (`registerTalvyAgentSurface`), and client-side actions (`defineClientAction`, `registerClientAction`).
- `@talvy/react` (`packages/react`): Thin React 19 wrapper (`TalvyProvider`, `useTalvy`, `useAgentState`, `TalvyCard`, `defineEntityView`).
- `@talvy/next` (`packages/next`): Next.js App Router handlers (`createTalvyHandler`, `createTalvyWellKnownHandler`, `createNextDiscoveryHandler`, `withTalvyDiscoveryHeaders`) and `@talvy/next/client`.
- `@talvy/ai-sdk` (`packages/ai-sdk`): Vercel AI SDK bridge (`talvyToAiTools`, `buildPromptMessages`, `commitAssistantTurn`, `verifyAiSdkResult`).
- `@talvy/mcp` (`packages/mcp`): Streamable HTTP (`createTalvyMcpHttpHandler`) and stdio (`startTalvyMcpStdio`) MCP server, placing UI cards in `_meta.talvyCard` and including cards when capabilities are unknown in `mcpApps: "auto"` mode, with `ui://talvy/entity/{name}` resources and server-bound `approvalUrl` links.
- `@talvy/cli` (`packages/cli`): `talvy init` (including `--static`, `--client`, `--source`, `--database`), `talvy build --static` (with Cloudflare, Vercel, and Netlify `--headers`/`--edge`), `talvy mcp --static`, multi-mode `talvy audit`, `talvy call`, `talvy benchmark`, and `talvy skill print` / `install`.
- `@talvy/benchmark` (`packages/benchmark`): Repeatable benchmark runner (`defineBenchmark`, `runBenchmark`, `inspectPage`) comparing Playwright browsers, hand-written MCP servers, and Talvy.
- Runnable examples: `examples/next-store`, `examples/hono-prisma`, `examples/express-drizzle`, `examples/static-blog`, and `examples/static-calculator`.

## Audit an app

`talvy audit` statically scans database apps (Drizzle tables, Prisma models, Talvy entities, API routes, Server Actions, tRPC procedures, and loaders), static HTML sites (no `package.json` required), browser client-action apps, and hybrid apps without running your code, returning a 0 to 100 score (`schemaVersion: 2`). Every case the audit finds and cannot judge counts as not passed, and the report returns `not judged` when coverage falls below 80% of the tables, API routes, exposed field lists, or owner-scoped tables. See [Audit in CI](docs/audit-in-ci.md) for JSON and Markdown reports, `--url` checks, and the reusable GitHub Action.

## Coding-agent skill

`talvy init` installs the official project skill under `.agents/skills/talvy` (skip with `--no-skill`). Install or print it directly with:

```bash
npx @talvy/cli skill install --target claude
npx @talvy/cli skill install --target codex
npx @talvy/cli skill install --target cursor
npx @talvy/cli skill print
```

## Development commands

```bash
pnpm install
pnpm verify
pnpm verify --e2e
pnpm verify:pack
node scripts/compare-freight.mjs --check
```

## Security, contributing, and changelog

- Security policy and vulnerability reporting: [SECURITY.md](SECURITY.md)
- Development setup and pull request guidelines: [CONTRIBUTING.md](CONTRIBUTING.md)
- Coding-agent instructions: [AGENTS.md](AGENTS.md)
- Release history: [CHANGELOG.md](CHANGELOG.md)
- License: [LICENSE](LICENSE)
