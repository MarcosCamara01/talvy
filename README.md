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
- `@talvy/next-store` (`examples/next-store`): Full-stack Next.js App Router storefront backed by Drizzle + SQLite with `<ProductGridCard />`, `<CartCard />`, `<talvy-card>` Web Component tab, lazy 1:N `reviews`, `/api/mcp`, `/.well-known/talvy.json`, `talvy.benchmark.mjs`, `talvy.benchmark.live.mjs`, and Playwright E2E tests. With `TALVY_SEED_PROFILE=benchmark` it holds 200 products, and `/store` shows them as a plain shop for `talvy.benchmark.3way.mjs`.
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

## Benchmark: browser, hand-written MCP server, Talvy

Claude does the same four shopping tasks on a made-up store with 200 products, in three ways. It uses a Playwright browser on [`/store`](examples/next-store/src/app/store/page.tsx), [an MCP server written by hand](examples/next-store/src/benchmark/baseline-mcp-server.ts), or Talvy. Every task runs three times each way, so there are 36 runs per model. Measured on 2026-12-23 with Claude Code 2.1.357.

**Talvy was faster and cheaper than the browser in every task. The hand-written server came out ahead of both.** Tokens and time are medians per run here, and cost is the total of all runs. Compared with the browser, Talvy used 38% fewer tokens with Sonnet, took 35% less time and cost 68% less. With Haiku it was 42%, 33% and 73%. Compared with the hand-written server, it used 2.6 times the tokens with Sonnet and 2.9 times with Haiku, mostly because its tool definitions are five times as long. It also took 12% and 2% longer, and cost 7% and 57% more. With Sonnet it was still cheaper than that server in two tasks and faster in one.

No side changed anything it should not have. One of the 72 runs failed, a Talvy run with Sonnet. The cart and the total were right, but the answer gave the price as "$649.99 less $1.00", which no tool had returned. The work of writing and maintaining a server by hand is not part of this benchmark.

**Claude Sonnet 5.6**, all runs in [JSON](benchmarks/store-200-sonnet.json) and [HTML](benchmarks/store-200-sonnet.html)

| | Browser | Hand-written MCP | Talvy MCP |
| --- | ---: | ---: | ---: |
| Success rate | 100% (12 of 12) | 100% (12 of 12) | 92% (11 of 12) |
| Wrong writes | 0 | 0 | 0 |
| Uncached input tokens, median | 9,194 | 2,754 | 2,720 |
| Total tokens, median | 30,171 | 7,277 | 18,720 |
| Tool calls, median | 3.5 | 2 | 2 |
| Time, median | 5.7 s | 3.3 s | 3.7 s |
| Time, 95th percentile | 7.9 s | 4.2 s | 5.8 s |
| Cost of all runs | $0.6228 | $0.1844 | $0.1979 |

**Claude Haiku 5.5**, all runs in [JSON](benchmarks/store-200-haiku.json) and [HTML](benchmarks/store-200-haiku.html)

| | Browser | Hand-written MCP | Talvy MCP |
| --- | ---: | ---: | ---: |
| Success rate | 100% (12 of 12) | 100% (12 of 12) | 100% (12 of 12) |
| Wrong writes | 0 | 0 | 0 |
| Uncached input tokens, median | 9,754 | 1,120 | 2,179 |
| Total tokens, median | 30,621 | 6,082 | 17,852 |
| Tool calls, median | 3.5 | 2 | 2 |
| Time, median | 5.1 s | 3.3 s | 3.4 s |
| Time, 95th percentile | 9.2 s | 3.7 s | 4.2 s |
| Cost of all runs | $0.0428 | $0.0074 | $0.0116 |

**By task**, median total tokens and median time of three runs

| | Browser | Hand-written MCP | Talvy MCP |
| --- | ---: | ---: | ---: |
| Sonnet, `filter-sort-audio-under-200` | 20,210 in 4.8 s | 7,258 in 3.2 s | 13,923 in 3.4 s |
| Sonnet, `top-keyboard-reviews` | 47,160 in 7.2 s | 16,535 in 4.1 s | 24,173 in 5.8 s |
| Sonnet, `find-and-add-to-cart` | 35,072 in 5.9 s | 8,885 in 3.4 s | 23,091 in 4.0 s |
| Sonnet, `compare-two-products-readonly` | 25,186 in 5.4 s | 4,779 in 3.0 s | 14,365 in 2.8 s |
| Haiku, `filter-sort-audio-under-200` | 20,524 in 4.4 s | 5,038 in 3.4 s | 14,156 in 3.4 s |
| Haiku, `top-keyboard-reviews` | 96,269 in 8.4 s | 13,047 in 3.4 s | 29,932 in 4.0 s |
| Haiku, `find-and-add-to-cart` | 35,907 in 5.3 s | 7,124 in 3.0 s | 20,610 in 3.4 s |
| Haiku, `compare-two-products-readonly` | 25,507 in 4.4 s | 4,859 in 2.5 s | 14,335 in 2.7 s |

**By request to the model**, averages over all requests. Uncached input in the tables above is plain input and cache writes together. [This CSV file](benchmarks/store-200-requests.csv) has the exact tokens and cost of each of the 223 requests.

| | Requests | Plain input | Cache writes | Cache reads | Output | Cost |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Sonnet, browser | 49 | 2 | 2,818 | 5,136 | 92 | $0.01271 |
| Sonnet, hand-written | 30 | 2 | 1,227 | 2,352 | 100 | $0.00615 |
| Sonnet, Talvy | 31 | 2 | 1,131 | 6,352 | 122 | $0.00638 |
| Haiku, browser | 53 | 2 | 3,333 | 6,914 | 145 | $0.00081 |
| Haiku, hand-written | 30 | 2 | 828 | 2,182 | 116 | $0.00025 |
| Haiku, Talvy | 30 | 2 | 1,255 | 6,355 | 145 | $0.00039 |

The [config](examples/next-store/talvy.benchmark.3way.mjs) has the prompts, the expected answers and the checks.

### Before you quote these numbers

- **The conditions are the same.** All three ways get the same prompts, system prompt, database and limit of 40 steps. No prompt names a tool or says how to do the task. Every run signs in as a new user, and the three take turns. Claude Code runs with its defaults, which are medium effort and adaptive thinking. The database logs every change to the cart, favorites and orders, so a change counts even when the model takes it back.
- **All runs are in the files**, with every tool call, its full answer and the tokens of every request. One of the 171 tool calls failed. Haiku clicked a button of the page it had just left, got an error with the current page, and still finished the task. Two pilots with 12 runs per model came first. They showed three handicaps in our browser tools, which we fixed. The tools could return the page from before a click, gave the buttons new references after every action, and had no way to press Enter in the search box. GPT-6.3 Astra reviewed the method twice before the runs and the results once after them. We fixed the gaps it found in the checks, in how failures were recorded and in this text. The prompts stayed the same from the first pilot on.
- **We wrote all three sides.** The browser side uses the Playwright tools of `@talvy/benchmark`. They return the whole page after every action, with up to 8,000 characters of text. There are 5 of them, with 2,104 characters of definitions, and the first page of the store takes 9,153. Microsoft's Playwright MCP 0.0.88 has 25 tools with 19,162 characters, and the same page takes 12,034. We did not measure runs with it, or with agents that work from screenshots.
- **The page can do less than the two servers.** It has a search box, a category filter, sorting and pages. The servers can also filter by price and stock, and add two units in one call. On the page that takes two clicks.
- **Talvy's tools do more than these tasks need.** Its 8 tools also cover favorites, orders and checkout, and their definitions take 11,091 characters. The hand-written server has 5 tools with 2,116 characters, made for this store. Claude Code sends the definitions with every request. Going by the first request of each run, Talvy's are about 4,200 tokens longer. Over all Sonnet runs we estimate that at 131,000 tokens, more than the 125,000 that separate Talvy from the hand-written server. With Haiku it is 127,000 of 139,000.
- **Claude Code hands the model more than Talvy wrote for it.** Talvy sends a short text for the model and structured data for the card on the screen. Claude Code passes on the structured data, including the card with all its rows. In the answers that have a card, it is 60% of the characters with Sonnet and 70% with Haiku. Not all of that is waste, because the rest of an answer lists only the first five rows. Talvy's response budget only shortens the text, so it had no effect here.
- **Total tokens count cached ones in full.** Claude Code reports the cost at [list prices](https://platform.claude.com/docs/en/about-claude/pricing). Signed in with a Claude account, it caches prompts for one hour. Writing to that cache costs twice as much as other input. Reading from it costs a tenth with Haiku and a twentieth with Sonnet. All caches were empty when each side began, and warm from its second run on. Without any cache, the same tokens would cost $0.82, $0.24 and $0.50 with Sonnet, and $0.058, $0.011 and $0.025 with Haiku, in the order of the tables. Talvy would then cost more than twice as much as the hand-written server.
- **Time runs from the start of Claude Code until it exits.** That includes connecting to the server and, for the browser, opening Chromium and waiting until the page has been quiet for 150 ms. Signing in the new user before a run and checking the answer after it are not included.
- **There are few runs.** With 12 per column, one failure is 8 points, and the 95th percentile comes from the two slowest runs.
- **It is one clean store.** It has no ads, popups or login form, and no product has more than five reviews. Other apps, other clients and longer sessions can turn out differently.

### Run it yourself

You need Claude Code, signed in. The runs use your account. At list prices, 36 runs cost us $1.01 with Sonnet and $0.06 with Haiku.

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

These results replace the ones from 2026-12-22. Those used the demo store with 8 products, had no hand-written server, and one of their prompts told each side what to do. Their raw data is still in [benchmarks/next-store-results.json](benchmarks/next-store-results.json).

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
