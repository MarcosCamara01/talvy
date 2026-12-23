# Talvy v0.4

Talvy is an agent-native TypeScript framework for Drizzle (SQLite, PostgreSQL, MySQL), Prisma, Web Components, React, Next.js App Router, Vercel AI SDK, MCP, and WebMCP. Define an entity once with an explicit `expose` allowlist and get five surfaces from that contract:

1. Interactive chat and storefront cards that filter, sort, and mutate at zero extra LLM inferences.
2. Static tool contracts for Vercel AI SDK (`@talvy/ai-sdk`), MCP (`@talvy/mcp`), and browser WebMCP (`@talvy/client/webmcp`), including lazy relation expansion (`{entity}_expand`) and progressive response token budgeting (`maxResponseTokens` and epoch deduplication).
3. Public capability discovery at `/.well-known/talvy.json` (`createDiscoveryManifest`, `createTalvyWellKnownHandler`) without exposing private columns, table names, or session data.
4. Two-tier write safety with real tool receipt verification (`confirmedAction`) for reversible actions and server-bound single-use human confirmation bound to approved row state for irreversible actions.
5. KV-cacheable session memory stored in SQLite, PostgreSQL, MySQL, or Prisma (`SessionStore`) with zero per-process RAM state.

## Quickstarts

| Guide | What you get |
| --- | --- |
| [Next.js and Drizzle](docs/quickstart-drizzle.md) | A shop on SQLite or PostgreSQL that Claude Code can read, and change after you approve it |
| [Next.js and Prisma](docs/quickstart-prisma.md) | The same shop with Prisma 7 |
| [MCP, ChatGPT and WebMCP](docs/mcp-and-chatgpt.md) | Agents that sign in from anywhere, a public manifest, and tools for agents in the browser |

Each one takes about five minutes.

## Packages

- `@talvy/core` (`packages/core`): `defineEntity`, mandatory `expose` allowlists, `lazy` 1:1 and 1:N relations, `{entity}_expand`, progressive response token budgeter (`maxResponseTokens`), `SessionStore`-backed epoch deduplication, per-row `available` actions, session UI state, `createDiscoveryManifest`, actionable `TalvyError.hint`, `TalvyRuntime`, `confirmedAction`, and epoch-based `Ledger`. It depends on nothing, and `zod` 4.5 or later is its only peer.
- `@talvy/drizzle` (`packages/drizzle`): Multi-dialect Drizzle SQL compiler and session store for SQLite (`@talvy/drizzle`), PostgreSQL (`@talvy/drizzle/pg` with native `ilike` and `UPDATE ... RETURNING`), and MySQL (`@talvy/drizzle/mysql` with escaped `LIKE` and atomic `affectedRows` confirmation consumption). Includes dynamic lazy `JOIN`s, per-relation tenant `scope(ctx, table)`, batched zero-N+1 `expand()`, windowed SQL aggregates, and real transactions.
- `@talvy/prisma` (`packages/prisma`): Structural Prisma adapter (`createPrismaEntity`, `definePrismaAction`, `createPrismaSessionStore`, `TALVY_PRISMA_SESSION_SCHEMA`, `TALVY_PRISMA_MYSQL_SESSION_SCHEMA`) with strict `expose`-only `select`, `AND`-merged root and relation `scope(ctx)`, batched `{ in }` lazy `expand()`, `$transaction` actions, and atomic `updateMany` confirmation consumption. It depends only on `@talvy/core`, with `zod` as a peer.
- `@talvy/client` (`packages/client`): Zero-inference RPC client (`query`, `expand`, `act`, `confirm`, `getState`, `setUiState`), canonical wire schemas (`@talvy/client/protocol` including `talvyDiscoveryManifestSchema`), external telemetry store, card controller, MCP Apps iframe bridge, SSR-safe `<talvy-card>` Web Component (`registerTalvyView`), and browser-native WebMCP adapter (`@talvy/client/webmcp`, `registerTalvyWebMcp`).
- `@talvy/react` (`packages/react`): Thin React 19 wrapper over `@talvy/client` (`TalvyProvider`, `useTalvy`, `useAgentState`, `TalvyCard`, `defineEntityView`).
- `@talvy/next` (`packages/next`): Next.js App Router RPC handler (`createTalvyHandler`), discovery manifest route handler (`createTalvyWellKnownHandler` for `GET /.well-known/talvy.json`), and client helper (`@talvy/next/client`) with server-only `getContext` auth and Origin validation.
- `@talvy/ai-sdk` (`packages/ai-sdk`): Vercel AI SDK bridge (`talvyToAiTools` with `toModelOutput` card stripping, `buildPromptMessages`, `commitAssistantTurn`, `verifyAiSdkResult`, and `@talvy/ai-sdk/client`).
- `@talvy/mcp` (`packages/mcp`): MCP server for Streamable HTTP (`createTalvyMcpHttpHandler`) and stdio (`startTalvyMcpStdio`), with approval links, the OAuth challenge that ChatGPT needs, and `ui://talvy/entity/{name}` resources for MCP Apps.
- `@talvy/benchmark` (`packages/benchmark`): Repeatable benchmark framework (`defineBenchmark`, `runBenchmark`) comparing Playwright browser snapshots (`browser`, including stdio MCP bridge for `claude-cli`), Talvy MCP (`talvy`), and optional baseline MCP servers (`baseline-mcp`) across Anthropic, OpenAI, OpenAI-compatible `--base-url`, `claude-cli`, and mock providers. `inspectPage` measures one live page for `talvy audit`.
- `@talvy/cli` (`packages/cli`): `talvy init` (reads Drizzle or Prisma schemas and writes scoped entities, the routes and an approvals page), `talvy audit` (a 0 to 100 score of how ready an app is for agents), `talvy benchmark`, and `talvy skill print` / `talvy skill install` for the official coding-agent skill under `skills/talvy/`.
- `@talvy/next-store` (`examples/next-store`): Full-stack Next.js App Router storefront backed by Drizzle + SQLite with `<ProductGridCard />`, `<CartCard />`, `<talvy-card>` Web Component tab, lazy 1:N `reviews`, `/api/mcp`, `/.well-known/talvy.json`, `talvy.benchmark.mjs`, `talvy.benchmark.live.mjs`, and Playwright E2E tests.
- `@talvy/web` (`apps/web`): The website. Its live table and column lanes run Talvy on an in-memory SQLite database per request, and its 3D boards run on WebGPU through `vgpu` with still images as the fallback.

## Coding-agent skill

Install the official Talvy skill (`skills/talvy/SKILL.md` and its references) into Claude Code, Codex, Cursor, or `.agents`:

```bash
node packages/cli/dist/cli.js skill install --target claude
node packages/cli/dist/cli.js skill install --target codex
node packages/cli/dist/cli.js skill install --target cursor
node packages/cli/dist/cli.js skill install --target agents
```

`install` keeps files that already exist unless you pass `--yes`. It never deletes any, but lists references left over from an older version. An agent without skill support can read the same files from the shell:

```bash
node packages/cli/dist/cli.js skill print
node packages/cli/dist/cli.js skill print references/nextjs.md
```

## Live benchmark results (`examples/next-store`)

Measured against live `examples/next-store` on `2026-12-22` (`benchmarks/next-store-results.json`, `benchmarks/next-store-results.html`) using `claude-cli` (`haiku`), 4 tasks, 2 repetitions per runner (8 runs each for `browser` vs `talvy`). In the demo storefront, the browser arm opens the interactive catalog card via the page's "Browse catalog" button (backed by the demo `/api/chat` endpoint), then filters products, expands customer reviews directly via each card's zero-inference `Reviews` panel (`POST /api/talvy/expand`), and adds items via the card's "Add to cart" button. All medians and total USD costs include all 8 runs per runner.

| Metric | Browser (Playwright accessibility bridge) | Talvy MCP | Delta |
| --- | ---: | ---: | ---: |
| Success rate | 100.0% (8/8) | 100.0% (8/8) | 0.0 pp |
| Failed / errored runs | 0 (0 err) | 0 (0 err) | 0 |
| Wrong writes | 0 | 0 | 0 |
| Uncached input tokens (median) | 11,593.5 | 1,776 | -84.7% |
| Cached input tokens (median) | 31,233 | 15,154 | -51.5% |
| Output tokens (median) | 653 | 411 | -37.1% |
| Total tokens (median) | 40,593.5 | 20,393.5 | -49.8% |
| Tool calls (median) | 5.0 | 2.0 | -60.0% |
| Median latency | 7,023.6 ms | 4,204.8 ms | -40.1% |
| p95 latency | 9,712.8 ms | 4,489.1 ms | -53.8% |
| Total USD cost (8 runs) | $0.027388 | $0.007950 | -71.0% |

All 8 runs on both runners passed with zero errors and zero wrong writes. On `add-mic-to-cart` rep 2, the browser runner hit one stale ref (`e8`), failed fast in 3.0 ms with an updated snapshot, and recovered immediately.

Reproduce with `examples/next-store` running on port `3199` and a signed session cookie from `POST /api/session`:

```bash
TALVY_BENCHMARK_URL=http://127.0.0.1:3199 \
TALVY_BENCHMARK_COOKIE="<cookie>" \
TALVY_BENCHMARK_MODEL=haiku \
  node packages/cli/dist/cli.js benchmark \
    --config examples/next-store/talvy.benchmark.live.mjs \
    --repetitions 2 \
    --out benchmarks-out
```

## Audit an app

`talvy audit` scores from 0 to 100 how ready an app is for agents, and lists what to fix first. It reads the code and never runs it.

```bash
npx @talvy/cli audit                                  # the current folder
npx @talvy/cli audit --dir apps/shop --fail-under 80  # exits with 1 below 80, for CI
npx @talvy/cli audit --json audit.json --html audit.html
npx -p @talvy/cli -p playwright talvy audit --url https://shop.example
```

| Category | Points | What it checks |
| --- | ---: | --- |
| Exposure hygiene | 30 | `expose` lists, queries in API routes and the public manifest leave private columns out |
| Row-level isolation | 30 | Rows with an owner column, such as `tenantId`, `workspaceId` or `userId`, are filtered by it in `scope`, and no `scope` denies every read |
| Context efficiency | 20 | One-to-many relations are lazy and set `maxItemsPerParent`, rows stay under 150 tokens, and a live page is short or offers typed tools |
| Discovery and actions | 20 | There are entities, actions, `/.well-known/talvy.json` and an MCP endpoint, and a live page registers WebMCP tools |

Each check earns the share of its cases that pass. A category with nothing to check is left out, and the others share its points. A critical finding keeps the score at 49 or less. It means that any caller can read a credential, such as `apiKey`, or the rows of another owner.

- The audit reads Drizzle tables, Prisma models, Talvy entities, and the routes of Next.js and Express apps. Without entities it judges the raw tables.
- It follows constants, helpers and imports inside the folder. Code it cannot follow, such as a policy from a package, does not change the score. The report lists it under "Worth knowing", so you can check it by hand.
- It recognizes private columns by their names, and it looks at queries in route files, not in the modules they call. A full score is not a security review.
- Token figures are estimates from column names and types. For `examples/next-store` they are within 15% of the text part of an answer. Claude Code reads the structured part instead, which repeats the rows for the card, so its model receives more.
- `--url` opens one `http://` or `https://` page in headless Chromium and stops after 45 seconds. It measures the page as an agent sees it, reads the site's manifest, and asks the browser which WebMCP tools the page offers.

## Paging

`client.query()` and the `{entity}_select` tool accept `limit` and `offset`, a whole number from 0 to 10,000. The result and its card report the page.

```ts
const { card } = await client.query("products", { category: "audio", limit: 10, offset: 10 });
card.totalCount; // 34, every row that matches the filters and the scope
card.hasMore; // true, because rows 21 to 34 are left
card.total; // the aggregate over the 10 returned rows
```

Talvy runs an extra `count(*)` only when the page cannot tell the total, which is when it comes back full or lies past the end.

An entity that exposes a column called `offset` needs a `filters` list that leaves it out, because the name is now an option of every query.

## Row-level scope

`scope` on an entity or a relation limits the rows a caller can reach. Once you configure it, it has to return a condition for every caller. If it returns `undefined` or `null`, or throws, Talvy denies the read with `FORBIDDEN` before it touches a table. The rule covers selects, `{entity}_expand` and actions.

```ts
// Drizzle
scope: (ctx, table) => (isAdmin(ctx) ? sql`1 = 1` : eq(table.tenantId, ctx.tenantId)),

// Prisma
scope: (ctx) => (isAdmin(ctx) ? {} : { tenantId: ctx.tenantId }),
```

Prisma ignores a field set to `undefined`, so `{ tenantId: undefined }` would match every tenant. Talvy denies that too.

## Per-row actions

An action can say which rows it applies to. Talvy calls `available` on the server for every row it returns.

```ts
addToCart: defineAction({
  // risk, params, authorize and execute as usual
  available: ({ row }) => row.stock > 0,
  guard: ({ rows }) =>
    rows.every((row) => row.stock > 0) ? { ok: true } : { ok: false, reason: "Out of stock." },
}),
```

When an action does not apply to a row, the row carries `_actions` with the names of those that do. Cards and the model's tool results get the same field.

| `_actions` | Meaning |
| --- | --- |
| missing | Every action applies, or no action of the entity declares `available` |
| `["toggleFavorite"]` | Only the listed actions apply |
| `[]` | No action applies |

```tsx
import { isActionAvailable } from "@talvy/client";

<button disabled={!isActionAvailable(row, "addToCart")}>Add to cart</button>
```

`_actions` is a hint. `authorize` and `guard` still decide when the action runs, so a rule that must hold belongs in `guard` too. Pass `isActionAvailable` the row from `card.rows`, because a schema that drops unknown fields also drops `_actions`.

The list also leaves out actions that `authorize` refuses for the row. Talvy asks it about the actions that need no parameters. Both callbacks run once per row on every read, so keep them cheap. If one throws, the row does not list that action.

## Selections the agent can see

`useAgentState` works like `useState`, for a choice the agent should know about, such as the rows a person checked.

```tsx
const [selectedIds, setSelectedIds, { isLoading, error }] = useAgentState("products.selected", [], {
  parse: z.array(z.number()).parse,
});
```

A change shows at once and goes to `POST /api/talvy/ui-state` without a model call. The `SessionStore` keeps it with the session, so it survives a reload and a server restart. If it changed since the last message, the next prompt starts with it, and the model knows what "these" means.

```text
<talvy_ui_state untrusted="true">
{"products.selected":[8,6]}
</talvy_ui_state>

add these to cart
```

- Disable the control while `isLoading` is true. A change made before the stored value arrives replaces it.
- Run `await client.flushUiState()` before you send a chat message, so a click made just before it reaches the server first.
- Pass `parse`. The stored value may come from an older version of your page. When `parse` throws, the hook uses the initial value.
- Store ids, not records. A session holds up to 16 keys of up to 4 KB each, and the prompt cuts each value at 1,000 characters.

Without React, use `client.setUiState(key, value)`, `client.getUiState()` and `client.getSnapshot().uiState`. Server code writes the same state with `runtime.store.setUiState(ctx, key, value)`.

`examples/next-store` uses both features. Check some products, type "add these to cart", and try the monitor arm, which is out of stock.

## Upgrading from v0.3

- **Create the `talvy_ui_state` table.** Every chat turn reads it. The `ensureTalvy...SessionStoreSchema` functions create it. With drizzle-kit, export `talvyUiState`, `talvyPgUiState` or `talvyMysqlUiState` from your schema. With Prisma, add the `TalvyUiState` model from `TALVY_PRISMA_SESSION_SCHEMA` and migrate.
- **Replace `scope: () => undefined`.** `talvy init` v0.3 wrote that stub, as `(_ctx, _table) => undefined`, for every table without a `tenantId`, `userId` or `ownerId`. Those entities now answer `FORBIDDEN`. Return a condition, or remove `scope` if every caller may read the rows, as in a public catalog. `talvy audit` lists the ones that are left.
- **Install `zod` 4.5 or later in the app.** The packages use that copy now. They used to bring their own, and with two versions `tsc` ran out of memory.
- **Extend your own `SessionStore`.** It needs `getUiState`, `setUiState` and `deleteUiState`. `createUiStateMethods` from `@talvy/core` builds them from three queries.
- **Expect a 500 for rows that your schema rejects.** They used to answer `INVALID_INPUT`, which blamed the caller. All handlers now print the cause of a 500 on the server.
- **Add a page for approvals.** People need one to approve what an agent asked for over MCP. `talvy init` writes it in a new app. For yours, copy it from `npx @talvy/cli skill print references/mcp-webmcp.md` and set `approvalUrl` on the MCP handler.
- **Rename exposed fields called `offset` or `_actions`.** `defineEntity` rejects `_actions`. It accepts `offset` only when a `filters` list leaves it out.
- **Deploy the server and the browser bundle together.** Both check messages strictly, so a v0.3 page refuses v0.4 cards. A v0.3 server also refuses sessions that v0.4 wrote, so a rollback needs new sessions.

## Commands

```bash
pnpm install
pnpm verify
pnpm verify --e2e
node packages/cli/dist/cli.js init --dir examples/next-store --dry-run
node packages/cli/dist/cli.js audit --dir examples/next-store
node packages/cli/dist/cli.js skill print
node packages/cli/dist/cli.js benchmark --config examples/next-store/talvy.benchmark.mjs --repetitions 2 --out .bench-out
```

### Website

```bash
pnpm build                                 # packages first
pnpm --filter @talvy/web build
pnpm --filter @talvy/web start             # http://localhost:3200
pnpm --filter @talvy/web test:e2e          # needs Google Chrome
pnpm --filter @talvy/web posters           # after changing the shader, a board, a pose or a tone
pnpm --filter @talvy/next-store build && pnpm --filter @talvy/web measure
```

`measure` replays the three tasks on the page against `examples/next-store` and rewrites `apps/web/src/race/race.json`, the source of every number in the race and the benchmark table. It follows a script and calls no model.

The site follows the device's light or dark setting. `apps/web/src/app/globals.css` holds the page colours and `apps/web/src/board/tone.ts` holds the 3D boards' colours. `test/tone.test.ts` keeps the shared ones equal.

Each 3D board times its own frames. On a slow GPU it casts fewer rays per pixel and then lowers its resolution, in the steps listed in `apps/web/src/board/effort.ts`. It draws nothing while nothing moves.

`NEXT_PUBLIC_SITE_URL` sets the address used in social previews. `NEXT_PUBLIC_REPO_URL` adds the GitHub link to the nav.
