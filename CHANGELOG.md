# Changelog

All notable changes to Talvy are documented in this file.

## 0.9.0 - 2027-01-02

This release adds fail-closed hybrid public and private entities, unified document-scoped browser composition, multi-mode `talvy audit`, Netlify static edge middleware, and `talvy init --client`. It also removes deprecated v0.4 and v0.8 options, enforces strict origin and authorization-header checks across HTTP and MCP handlers, and hardens static extraction, Drizzle dialect validation, page inspection, and Prisma session pruning. Read [Migrating to 0.9.0](docs/upgrading.md#migrating-to-090) before you upgrade.

### Breaking changes

- **Removed the `elicitation` option in `@talvy/mcp`.** `TalvyMcpServerConfig` and `TalvyMcpHttpConfig` no longer accept `elicitation`. Configure `approvalUrl` for out-of-band human approvals.
- **Removed dead v0.4 tool options and kinds from `@talvy/core`.** Deleted `BuildToolDescriptorOptions.compose` and the unused `"expand"`, `"apply_selection"`, and `"commit"` variants of `TalvyToolKind`.
- **Changed Drizzle and Prisma entity and many-to-many config interfaces to discriminated union types (`@talvy/drizzle`, `@talvy/prisma`).** `DrizzleEntityConfig`, `DrizzlePgEntityConfig`, `DrizzleMysqlEntityConfig`, `DrizzleManyToManyConfig`, `PrismaEntityConfig`, and `PrismaManyToManyConfig` are now `type` unions supporting `access?: "authenticated"` and `access: "public"`. Replace `interface X extends ...` with `type X = ... & ...`.
- **Added `readonly hasPublicSurface: boolean` to `TalvyRuntime` and widened compiled callback contexts to `TCtx | null` (`@talvy/core`, `@talvy/mcp`, `@talvy/ai-sdk`).** `CompiledEntity`, `CompiledAction`, `ScopeRequest`, `TalvyMcpServerConfig.resolveContext`, and `TalvyToAiToolsInput.ctx` now accept `TCtx | null`.
- **Enforced fail-closed `401` on any non-empty invalid `Authorization` header (`@talvy/core`, `@talvy/next`, `@talvy/mcp`).** Invalid credentials never downgrade to anonymous access on hybrid runtimes, and responses always include `Cache-Control: no-store` and `WWW-Authenticate` (with `error="invalid_token"` for Bearer headers).
- **Enabled strict `Origin` validation on MCP HTTP routes and exclusive `allowedOrigins` (`@talvy/core`, `@talvy/mcp`, `@talvy/next`).** `createTalvyMcpHttpHandler` validates `Origin`, `Referer`, and cross-site `Sec-Fetch-Site` on both `POST` and `GET`. When `allowedOrigins` is set in `createTalvyMcpHttpHandler`, `createTalvyFetchHandler`, `createTalvyHandler`, or `validateOrigin`, it acts as an exclusive allowlist and blocks DNS rebinding via the `Host` header.
- **Added required `refresh(): Promise<void>` to `TalvyAgentSurfaceRegistration` and scoped `dispose()` to the owning slice (`@talvy/client`).** Custom wrappers implementing `TalvyAgentSurfaceRegistration` must provide `refresh()`.
- **Removed internal `registerWebMcpClientActionTools` from all public entrypoints (`@talvy/client`, `@talvy/client/webmcp`, `talvy/client/webmcp`).** Only public WebMCP symbols remain exported.
- **Stripped all `data:` URIs in `TalvyCard` (`@talvy/react`).** All `data:` URIs are removed while plain `"Data: ..."` text is preserved.
- **Rejected explicit `dialect` mismatches in `createDrizzleSessionStore` (`@talvy/drizzle`).** Passing an explicit `dialect` that does not match the database instance throws `TalvyError("INVALID_INPUT")`.
- **Widened `StaticHeadersTarget` and `StaticEdgeTarget` in `@talvy/cli`.** Both unions now include `"netlify"` and `"all"`.
- **Enforced strict CLI flag validation (`@talvy/cli`).** `init --client` rejects `--framework` (along with `--static`, `--memory`, `--database`, and `--source`), and `audit --fail-under` rejects empty or whitespace strings.

### Added

- **Hybrid `access: "public" | "authenticated"` support (`@talvy/core`, `@talvy/drizzle`, `@talvy/prisma`, `@talvy/next`, `@talvy/mcp`, `@talvy/ai-sdk`, `@talvy/react`).** Mix public catalog entities, public relations, and public reversible actions with authenticated user entities in one runtime. `useAgentState` degrades cleanly to local React state on public pages.
- **Unified document-scoped browser composition host (`@talvy/client`).** `registerTalvyAgentSurface`, `registerStaticTalvyBrowser`, and `registerClientActions` compose concurrently on `window.talvy` and one shared WebMCP host, with cross-bundle state isolation, live `await registration.refresh()`, slice-scoped `registration.dispose()`, and `document.documentElement.dataset.talvySurface`.
- **Multi-mode `talvy audit`, Netlify static edge middleware, and `talvy init --client` (`@talvy/cli`).** `talvy audit` scores static HTML sites (without requiring `package.json`), client-action apps, hybrid apps, and database apps, reporting `coverage.staticPages`, `coverage.clientActions`, `project.staticPages`, and `project.clientActions`. `talvy build --static` adds `--headers netlify|all` and `--edge netlify|all` (generating `netlify/edge-functions/talvy-markdown.js` with `context.next` fallback handling and `excludedPath`, plus `netlify.toml`). `talvy init --client` scaffolds zero-backend browser actions.
- **Lazy `@talvy/mcp` loading and signal shutdown in `@talvy/cli`.** Non-MCP CLI commands no longer require `@modelcontextprotocol/sdk` in strict pnpm workspaces, and `talvy mcp --static` shuts down cleanly on `SIGINT` and `SIGTERM`.

### Security

- **Enforced hybrid public access invariants and oracle isolation (`@talvy/core`, `@talvy/drizzle`, `@talvy/prisma`, `@talvy/mcp`, `@talvy/ai-sdk`).** Rejected `access: "public"` combined with `risk: "irreversible"` or `authorizeRead` at both compile time and definition time, enforced fail-closed adapter relation checks, prevented anonymous `SessionStore` writes and session `ref` issuance, and isolated private entity, relation, aggregate, and action names from discovery output and error hints.
- **Hardened static HTML-to-Markdown and edge middleware (`@talvy/cli`, `@talvy/core`).** Enforced HTML5 first-attribute-wins parsing, full HTML5 entity decoding, hidden-style and CSS-escape filtering, bounded nesting depth, comment-safe and script-safe head injection, `<base>`-isolated static browser loading, safe percent-encoding for filenames containing spaces, `#`, or `?`, and non-destructive `Vary` and `Link` headers on edge middleware.
- **Hardened page inspection, React card sanitization, WebMCP host detection, and discovery parsing (`@talvy/benchmark`, `@talvy/react`, `@talvy/client`, `@talvy/core`).** `page-inspector` caps redirects, isolates manifest fetches, and guards against DOM clobbering. `TalvyCard` strips all `data:` URIs. `getModelContext` blocks DOM clobbering, and `prefersMarkdown` uses a linear scan instead of quadratic `Accept` header parsing.
- **Validated explicit Drizzle session-store dialects (`@talvy/drizzle`).** Added `isSqliteDb`, `isPgDb`, and `isMysqlDb` dialect guards so mismatched database instances fail closed with `TalvyError("INVALID_INPUT")`.

### Changed

- **Deduplicated shared core, Drizzle, client, and CLI internals.** Unified Drizzle SQLite, PostgreSQL, and MySQL session stores and adapters, extracted shared browser utilities in `@talvy/client`, shared plain-object and manifest helpers in `@talvy/core`, and routed the umbrella `talvy` CLI binary through `runCli` from `@talvy/cli`.

### Fixed

- **Serialized browser composition lifecycle races (`@talvy/client`).** Aborted mid-refresh disposal cleanly, serialized async WebMCP tool updates, guarded detach target fallbacks, and aligned WebMCP teardown across slices.
- **Fixed deterministic infinite loop and pruning cutoff in `createPrismaSessionStore.pruneExpired()` (`@talvy/prisma`).** Replaced unbounded and non-cursor ref and session pruning with primary-key and composite-key cursor pagination so 500 or more expired tombstones terminate cleanly with zero redundant writes and active sessions in early batches do not block pruning of idle sessions past row 500.
- **Bounded cold-start `saveRef()` lookups in `@talvy/prisma`.** Replaced unbounded session ref queries on cold start with primary-key cursor pagination in bounded batches.
- **Preserved domain `stack` fields in `@talvy/ai-sdk`.** Tool output serialization keeps plain data properties named `stack` while still stripping error stack traces.

## 0.8.1 - 2026-12-28

This patch changes how approvals and generated files behave. Read [Migrating an integration generated by 0.8.0](docs/upgrading.md#migrating-an-integration-generated-by-080) before you upgrade.

### Security

- **Only server code can approve or refuse an action (`@talvy/core`, `@talvy/mcp`, `@talvy/client`).** The RPC `confirm` route always returns 403. MCP form answers no longer approve or refuse a request, and `elicitation` is deprecated. Default cards and MCP Apps no longer show a `Confirm` button. Default cards link to `/approvals/<id>` instead.
- **MCP grants keep the session of the login that issued them (`@talvy/mcp`).** The new `createBearerContext` reads one bearer token, passes it to your verifier, and rejects a context without a session. Generated MCP routes ignore cookies and return 401 until you write the verifier.
- **`talvy init` denies reads when it finds no owner (`@talvy/cli`).** The generated scope returns no rows until you replace it with your access policy. Tables with identity, customer, payment, or internal records get no entity.

### Changed

- **`talvy init` keeps sessions in memory by default (`@talvy/cli`).** Pass `--database` to generate shared, durable session storage.
- **`talvy init` generates discovery routes (`@talvy/cli`).** Next.js, Hono, and Express apps get `/llms.txt` and `/.well-known/mcp/server-card.json`. Next.js apps also get a `TalvyBrowser` component. Apps that depend on `talvy` get `talvy/*` imports.

### Fixed

- `talvy audit` follows static entity spreads, named route re-exports, and repository object methods.
- Discovery responses reference OAuth protected resource metadata only when OAuth is configured.
- The bundled skill and guides match the current approval, storage, and MCP authentication behavior. `pnpm verify:pack` now installs the packed `talvy` tarball in a new Next.js app and checks the generated files.

## 0.8.0 - 2026-12-27

### Added

- **Zero-context agent discovery (`@talvy/core`, `@talvy/next`).** Auth-safe `/llms.txt` and `Accept: text/markdown` content negotiation (`createDiscoveryHandler`, `renderLlmsMarkdown`), RFC 8288 `Link` headers (`buildDiscoveryLinkHeader`), RFC 9728 `/.well-known/oauth-protected-resource` + `401 WWW-Authenticate` challenges, and `/.well-known/mcp/server-card.json` server cards.
- **Compact 3-tool WebMCP mode (`@talvy/client/webmcp`).** `registerTalvyWebMcp({ mode: "compact" })` registers `talvy_query`, `talvy_act`, and read-only `talvy_check` against `document.modelContext` (with fallback to `navigator.modelContext`).
- **Automated-browser JS API and zero-input agent surface (`@talvy/client`).** `registerTalvyAgentSurface` and `formatAgentSurfaceGuide` attach a frozen `window.talvy` API (`describe`, `query`, `act`, read-only `check`) and an opt-in zero-input text surface only when `navigator.webdriver === true`, with `?talvy_ui=human` and a **Switch to standard UI** escape hatch.
- **Accessible `<talvy-card>` action forms (`@talvy/client`).** Default table views render typed action parameter inputs, hide inline `Confirm` when a separate approval URL exists, reactively apply `registerTalvyView`, and support opt-in `webmcp-declarative` form attributes.

### Security

- Session-backed fail-closed defaults on standalone and generated discovery routes (`createTalvyWellKnownFetchHandler`, `createTalvyWellKnownHandler`, `createDiscoveryHandler`).
- Strict origin checks on discovery manifests, RPC endpoints, and approval URLs, plus DOM clobbering protection on `<talvy-card>` and agent-surface forms.

## 0.7.0

### Added

- **SQL `groupBy` and global aggregates (`@talvy/core`, `@talvy/drizzle`, `@talvy/prisma`).** Group across full filtered sets before paging, order by group keys, `count`, or aggregate results, and push grouping into SQLite, PostgreSQL, MySQL, and Prisma.
- **Default `describeThreshold: 12` and LLM input normalization (`@talvy/core`).** Entity and action descriptions appear inline up to 12 entities, and tool inputs normalize common LLM formatting quirks while keeping context, IDs, and approval checks strict.
- **Approval refusal, retention, and post-commit errors (`@talvy/core`, `@talvy/drizzle`, `@talvy/prisma`, `@talvy/mcp`).** Added `cancelConfirmation`, `refused` status in `talvy_check`, `store.pruneExpired`, `TalvyPostCommitError` (`committed: true`), and opt-in MCP Elicitation with fallback to `/approvals/<id>`.
- **CLI and CI tooling (`@talvy/cli`, `.github/actions/talvy-audit`).** Added `talvy call`, `talvy audit --format markdown`, Hono/Express scaffolding, automatic skill installation in `talvy init`, and a reusable `talvy-audit` GitHub Action.
- **Runnable drop-in examples and guides.** Added `examples/hono-prisma`, `examples/express-drizzle`, `docs/multi-tenant-security.md`, `docs/migrating-from-custom-mcp.md`, `docs/audit-in-ci.md`, `docs/many-to-many.md`, and `docs/freight-v0.7.md`.

### Security

- Row-locked confirmation consumption on PostgreSQL, strict Bearer vs. browser-session separation on approval routes, origin validation on embedded MCP messages, and hardened chained-route/unsigned-cookie auditing in `@talvy/cli`.

## 0.6.0

### Added

- Umbrella `talvy` package re-exporting all scoped `@talvy/*` packages under subpaths.
- `createMemorySessionStore`, `createSourceEntity`, `defineStandaloneAction`, `@talvy/core/http` standard Fetch handlers, async `scope` with `request.once`, external writes (`execution: "external"` + `outcome_unknown`), and `talvy_check`.
- Honest `talvy audit` (`schemaVersion: 2`) that refuses to score unjudged files or missing schemas, validated against 16 real open-source apps.
- Held-out freight benchmark suite (`packages/benchmark/heldout-freight/`).
