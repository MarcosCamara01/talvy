# Upgrading

Release highlights and migration steps for earlier versions of Talvy.

## What's new in v0.6

- **Try it without a migration.** `talvy init --memory` keeps the sessions in memory with `createMemorySessionStore`. They live in one process, and a restart loses them. [Guide](try-in-memory.md).
- **Entities without an ORM.** `createSourceEntity` reads from an API or a service, and `talvy init --source` writes a first one. `defineStandaloneAction` adds actions that belong to no row, such as sending a report. [Guide](without-an-orm.md).
- **Any server with standard requests.** `createTalvyFetchHandler` and `createTalvyWellKnownFetchHandler` from `@talvy/core/http` serve the routes that needed Next.js. [Guide](other-servers.md).
- **Permissions from another service.** A `scope` can be async, and `request.once` asks a question once for all scopes of a call. A failure denies access and goes to the server log. [Guide](other-services.md#permissions).
- **Writes in another service.** `execution: "external"` runs an action without a transaction and gives it an `idempotencyKey`. When the service fails without a clear answer, or refuses some of several rows, the result is `outcome_unknown`. [Guide](other-services.md#writes).
- **Agents learn what came of an approval.** MCP servers with irreversible actions have one more tool, `talvy_check`, which reads it and approves nothing. The benchmarks above ran without it. [Guide](other-services.md#find-out-what-happened).
- **Shorter Drizzle entities.** Leave out `schema`, and Talvy reads the types from `table` and `expose`. Declare only the columns that it can't read, such as timestamps.
- **`talvy init` writes `/.well-known/talvy.json`** in Next.js apps.
- **One package for everything.** `talvy` has all the libraries under subpaths such as `talvy/drizzle`. Of the peers, only `zod` is required. The scoped packages stay.

### Upgrading from v0.5

- **No database migration required.** The session tables are the same.
- **Handle `outcome_unknown`.** `ActionExecutionResult` has one more status, so a `switch` that checks every case no longer compiles without it. Only external and standalone actions return it.
- **Update your approval page before you add external actions.** The page that `talvy init` wrote in v0.5 shows "Approved and done" for `outcome_unknown`. Copy the new one from `npx @talvy/cli skill print references/mcp-webmcp.md`.
- **`DetectedStack.orm` can be `null`.** It is in the result of `runInitCommand` from `@talvy/cli`, for an app that starts from `--source`.
- **Deploy the server and the browser bundle together.** Both check messages strictly, and a v0.5 page refuses an `outcome_unknown`.

## Upgrading from v0.4

- **No database migration required.** Short session refs (`r1`, `r2`) and confirmation predicate envelopes reuse the existing `talvy_refs` and `talvy_confirmations` tables and stay backwards-compatible with legacy `ref_<uuid>` handles.
- **Compact tool mode is now the default (`toolMode: "compact"`).** `createTalvyRuntime` registers `talvy_query` and `talvy_act` (plus `talvy_describe` above `describeThreshold`, now `12` by default). Pass `toolMode: "entity"` if existing prompts or tests expect per-entity `{entity}_select` and `{entity}_act` tool names.
- **MCP cards moved to `_meta.talvyCard`.** `@talvy/mcp` no longer places `_talvyCard` inside `structuredContent` or `content`, and defaults to `mcpApps: "auto"` (omitting cards when known client capabilities lack MCP Apps support and including them when capabilities are unknown). Pass `mcpApps: "always"` if a custom non-standard MCP client expects `_meta.talvyCard` without advertising `io.modelcontextprotocol/ui`.
- **LLM tool outputs use columnar `{ cols, rows }`.** UI cards (`_talvyCard` and `client.query()`) continue returning row objects as before. If custom server code parses `runtime.callTool()` output directly, read `{ cols, rows }` or call `decodeColumnarRows` from `@talvy/core`.
- **Computed numeric aggregates require explicit `fromAggregate`.** A `computed` field with `mapFilter` supports `where` and `orderBy` automatically, and enables `sum_`, `avg_`, `min_`, and `max_` only when `fromAggregate` is provided so private source units never leak raw values. `mapFilter` makes its source column searchable, so don't map a column that must stay private.

## Upgrading from v0.3

- **Create the `talvy_ui_state` table.** Every chat turn reads it. The `ensureTalvy...SessionStoreSchema` functions create it. With drizzle-kit, export `talvyUiState`, `talvyPgUiState` or `talvyMysqlUiState` from your schema. With Prisma, add the `TalvyUiState` model from `TALVY_PRISMA_SESSION_SCHEMA` and migrate.
- **Replace `scope: () => undefined`.** `talvy init` v0.3 wrote that stub, as `(_ctx, _table) => undefined`, for every table without a `tenantId`, `userId` or `ownerId`. Those entities now answer `FORBIDDEN`. Return a condition, or remove `scope` if every caller may read the rows, as in a public catalog. `talvy audit` lists the ones that are left.
- **Install `zod` 4.5 or later in the app.** The packages use that copy now. They used to bring their own, and with two versions `tsc` ran out of memory.
- **Extend your own `SessionStore`.** It needs `getUiState`, `setUiState` and `deleteUiState`. `createUiStateMethods` from `@talvy/core` builds them from three queries.
- **Expect a 500 for rows that your schema rejects.** They used to answer `INVALID_INPUT`, which blamed the caller. All handlers now print the cause of a 500 on the server.
- **Add a page for approvals.** People need one to approve what an agent asked for over MCP. `talvy init` writes it in a new app. For yours, copy it from `npx @talvy/cli skill print references/mcp-webmcp.md` and set `approvalUrl` on the MCP handler.
- **Rename exposed fields called `offset` or `_actions`.** `defineEntity` rejects `_actions`. It accepts `offset` only when a `filters` list leaves it out.
- **Deploy the server and the browser bundle together.** Both check messages strictly, so a v0.3 page refuses v0.4+ cards.

