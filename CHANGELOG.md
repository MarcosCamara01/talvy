# Changelog

All notable changes to Talvy are documented in this file.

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
