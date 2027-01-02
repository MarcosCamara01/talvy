# Upgrading

Release highlights and migration steps for earlier versions of Talvy.

## Migrating to 0.9.0

### Breaking changes

- **Remove the `elicitation` option in `@talvy/mcp` configs.** `TalvyMcpServerConfig` and `TalvyMcpHttpConfig` no longer accept the deprecated `elicitation` boolean. Pass `approvalUrl` so agents receive a link to your server approval page, and use `talvy_check` to read the outcome.
- **Remove `compose` from `BuildToolDescriptorOptions` and dead v0.4 `TalvyToolKind` variants.** `@talvy/core` no longer accepts `compose` when building tool descriptors, and removed the unused `"expand"`, `"apply_selection"`, and `"commit"` tool kinds. `TalvyToolKind` is now `"query" | "act" | "describe" | "select"`.
- **Replace `interface X extends ...` on Drizzle and Prisma config types with intersections.** `DrizzleEntityConfig`, `DrizzlePgEntityConfig`, `DrizzleMysqlEntityConfig`, `DrizzleManyToManyConfig` (in `@talvy/drizzle`), and `PrismaEntityConfig` and `PrismaManyToManyConfig` (in `@talvy/prisma`) are now discriminated union `type` aliases enforcing `access?: "authenticated"` vs. `access: "public"`. Switch `interface MyConfig extends DrizzleEntityConfig<...>` to `type MyConfig = DrizzleEntityConfig<...> & { ... }`.
- **Update custom runtimes, adapters, and callbacks for `hasPublicSurface` and nullable `ctx`.** `TalvyRuntime` now requires `readonly hasPublicSurface: boolean`, and compiled callbacks and interfaces widen `ctx` to `TCtx | null` (`CompiledEntity`, `CompiledAction`, `ScopeRequest`, `TalvyMcpServerConfig.resolveContext`, and `TalvyToAiToolsInput.ctx`). Custom runtime wrappers and test mocks must provide `hasPublicSurface` and handle `null` contexts.
- **Expect fail-closed `401` on any non-empty invalid `Authorization` header.** Across `@talvy/core/http`, `@talvy/next`, discovery handlers (`createDiscoveryHandler`, `createTalvyWellKnownFetchHandler`, `createTalvyWellKnownHandler`), and `@talvy/mcp`, any request carrying a non-empty `Authorization` header that fails authentication (`getContext` returns `null` or throws `TalvyError("UNAUTHORIZED")`) now returns `401 UNAUTHORIZED` with `Cache-Control: no-store` and `WWW-Authenticate` (including `error="invalid_token"` for Bearer headers) instead of downgrading to anonymous access on hybrid runtimes.
- **Configure `allowedOrigins` behind reverse proxies on HTTP and MCP routes.** `createTalvyMcpHttpHandler` validates `Origin`, `Referer`, and cross-site `Sec-Fetch-Site` on both `POST` and `GET` requests while allowing non-browser MCP clients without an `Origin` header unless `requireOrigin: true` is set. When you pass `allowedOrigins` to `createTalvyMcpHttpHandler`, `createTalvyFetchHandler`, `createTalvyHandler`, or `validateOrigin` from `@talvy/core/http`, Talvy treats that list as an exclusive allowlist and does not fall back to the request `Host` header, blocking DNS rebinding. List your public origin in `allowedOrigins` when a proxy terminates TLS and forwards plain HTTP.
- **Implement `refresh()` on custom `TalvyAgentSurfaceRegistration` wrappers and rely on slice-scoped `dispose()`.** `TalvyAgentSurfaceRegistration` now includes required `refresh(): Promise<void>`. Calling `registration.dispose()` detaches only its own slice without breaking sibling static, backend, or client-action slices.
- **Stop importing internal `registerWebMcpClientActionTools`.** That internal helper has been removed from all public entrypoints (`@talvy/client`, `@talvy/client/webmcp`, and `talvy/client/webmcp`).
- **Review custom `TalvyCard` views that render `data:` URIs.** `TalvyCard` strips all `data:` URIs (including `data:image/*`) while preserving plain text such as `"Data: revenue grew"`.
- **Match explicit `dialect` options in `createDrizzleSessionStore`.** Passing `{ dialect: "sqlite" }`, `{ dialect: "postgresql" }`, or `{ dialect: "mysql" }` with a different Drizzle database instance now throws `TalvyError("INVALID_INPUT")`.
- **Update exhaustive switches on `StaticHeadersTarget` and `StaticEdgeTarget`.** Both types in `@talvy/cli` now include `"netlify"` and `"all"`.
- **Update CLI scripts for strict flag validation.** `npx @talvy/cli init --client` rejects `--framework` (along with `--static`, `--memory`, `--database`, and `--source`), and `npx @talvy/cli audit --fail-under` rejects empty or whitespace strings.

### New capabilities and hardening

- **Hybrid public and private entities.** Opt public catalog entities, relations, and reversible actions in with `access: "public"`. `defineEntity`, `defineAction`, and `defineStandaloneAction` reject `access: "public"` with `risk: "irreversible"` or `authorizeRead` at both compile time and definition time. Drizzle and Prisma adapters fail closed on private relations, anonymous calls perform zero `SessionStore` writes and omit session `ref` handles, and private entity, relation, aggregate, and action names stay isolated from discovery and error hints across core, Drizzle, Prisma, Next.js, MCP, and Vercel AI SDK. See [Use Talvy on any website](any-website.md).
- **Unified document-scoped browser composition.** `registerTalvyAgentSurface`, `registerStaticTalvyBrowser`, and `registerClientActions` compose concurrently on `window.talvy` and one shared WebMCP host, with cross-bundle state isolation, serialized async `refresh()` and teardown, slice-scoped `dispose()`, and `document.documentElement.dataset.talvySurface`.
- **Multi-mode `talvy audit`, Netlify `--edge`, and `talvy init --client`.** `talvy audit` scores static HTML sites (without requiring `package.json`), client-action apps, hybrid apps, and database apps. `talvy build --static` adds `--headers netlify|all` and `--edge netlify|all` (emitting `netlify/edge-functions/talvy-markdown.js` with `context.next` fallback handling and `excludedPath`, plus `netlify.toml` generation). `@talvy/cli` now loads `@talvy/mcp` lazily so strict pnpm workspaces do not require `@modelcontextprotocol/sdk` unless running MCP commands, and `talvy mcp --static` handles `SIGINT` and `SIGTERM` cleanly.
- **Hardening and bug fixes.** Static HTML-to-Markdown extraction and edge middleware are hardened (including safe percent-encoding for filenames with spaces, `#`, or `?`), `@talvy/benchmark` `page-inspector` caps redirects and isolates manifest origins with DOM clobbering guards, `@talvy/ai-sdk` preserves domain `stack` fields in tool outputs, and `@talvy/prisma` paginates `pruneExpired()` and cold-start `saveRef()` lookups with bounded primary-key and composite-key cursors.
- **No database migration required.** The Prisma and Drizzle session tables are unchanged.

## Migrating an integration generated by 0.8.0

- Move approval and refusal to the signed-in server page. Direct RPC confirmation returns 403. MCP form answers no longer authorize decisions. Link cards to `/approvals/<id>` and use `talvy_check` for status.
- Bind each MCP grant to a live login. Remove fixed session ID overrides from both the verifier and the review page. Finish or cancel pending requests under the original identity before switching.
- Keep shared database stores in production. New drafts use memory unless you pass `--database`. The CLI preserves existing files. Compare a clean draft before merging changes.
- Review existing entities and relations. Remove private and operational tables. New drafts return no rows where the CLI cannot infer ownership. Replace the deny-all condition with the app policy.
- Mount `TalvyBrowser` once if you need browser agents. Allow discovery routes through your proxy and keep caller-specific responses private.

## What's new in v0.6

- **Try it without a migration.** `talvy init --memory` keeps the sessions in memory with `createMemorySessionStore`. They live in one process, and a restart loses them. [Guide](try-in-memory.md).
- **Entities without an ORM.** `createSourceEntity` reads from an API or a service, and `talvy init --source` writes a first one. `defineStandaloneAction` adds actions that belong to no row, such as sending a report. [Guide](without-an-orm.md).
- **Any server with standard requests.** `createTalvyFetchHandler` and `createTalvyWellKnownFetchHandler` from `@talvy/core/http` serve the routes that needed Next.js. [Guide](other-servers.md).
- **Permissions from another service.** A `scope` can be async, and `request.once` asks a question once for all scopes of a call. A failure denies access and goes to the server log. [Guide](other-services.md#permissions).
- **Writes in another service.** `execution: "external"` runs an action without a transaction and gives it an `idempotencyKey`. When the service fails without a clear answer, or refuses some of several rows, the result is `outcome_unknown`. [Guide](other-services.md#writes).
- **Agents learn what came of an approval.** MCP servers with irreversible actions have one more tool, `talvy_check`, which reads it and approves nothing. [Guide](other-services.md#find-out-what-happened).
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

