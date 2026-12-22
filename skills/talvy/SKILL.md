---
name: talvy
description: Build secure, token-efficient agent interfaces with Talvy v0.3 using typed entities, lazy relations, zero-inference UI cards, MCP, discovery manifests, and WebMCP.
---

# Talvy v0.3 integration workflow

Use Talvy when an application exposes database records and mutations to both humans and AI agents. Keep all business logic, field allowlists, row-level scoping, and irreversible write confirmations on the server.

## Step 1. Inspect the repository

Run the dry-run scaffolder to detect the framework, ORM, schema files, sensitive columns, and tenant or user scope columns before writing code.

```bash
npx @talvy/cli init --dry-run
```

Review the security report carefully. Confirm every sensitive column (emails, passwords, tokens, wholesale costs, internal margins, secrets) stays excluded from `expose`. Confirm every multi-tenant or user-owned table has a fail-closed `scope`.

## Step 2. Define security-first entities

Pick the adapter matching your database layer:

- SQLite with Drizzle: `drizzleEntity` and `createDrizzleSessionStore` from `@talvy/drizzle`
- PostgreSQL with Drizzle: `createDrizzlePgEntity` and `createDrizzlePgSessionStore` from `@talvy/drizzle/pg` (or `drizzleEntity({ dialect: "postgresql", ... })`)
- MySQL with Drizzle: `createDrizzleMysqlEntity` and `createDrizzleMysqlSessionStore` from `@talvy/drizzle/mysql` (or `drizzleEntity({ dialect: "mysql", ... })`)
- Prisma: `createPrismaEntity` and `createPrismaSessionStore` from `@talvy/prisma` (add models from `TALVY_PRISMA_SESSION_SCHEMA`)
- Custom backend: `defineEntity` from `@talvy/core`

Enforce four rules on every entity:

1. Declare a strict `expose` allowlist. Excluded columns never appear in SQL `SELECT` or Prisma `select`.
2. Provide a fail-closed `scope` returning a predicate bound to `ctx.tenantId` and `ctx.userId`.
3. Define mutations with `defineAction`. Mark destructive or financially committing writes as `risk: "irreversible"` with a clear `summarize` callback.
4. Resolve `TalvyContext` exclusively on the server in `getContext(req)`. Never trust client headers or prompt text for `tenantId`, `userId`, `sessionId`, or `roles`.

## Step 3. Configure lazy relations and response budgets

Keep initial `*_select` payloads small.

- Mark 1:N relations with `cardinality: "many"`, `lazy: true`, and `maxItemsPerParent` (typically 3 to 10).
- Attach per-relation `scope` on every tenant-scoped related table so `expand` cannot cross tenant boundaries.
- Enable runtime optimization in `createTalvyRuntime`:

```ts
optimization: {
  maxResponseTokens: 1200,
  deduplicate: true,
}
```

Agents call `{entity}_select` first to get compact rows and a `ref`, then call `{entity}_expand` only for the rows and relations they need.

## Step 4. Build zero-inference interactive cards

Let users filter, sort, paginate, favorite, add to cart, and confirm actions directly in the UI without triggering an LLM round-trip.

- React and Next.js apps: wrap with `TalvyProvider` and register views using `defineEntityView` and `TalvyCard` from `@talvy/react`.
- Framework-agnostic apps (HTML, Astro, Vue, Angular, MCP Apps iframes): call `defineTalvyCardElement()` and `registerTalvyView(entity, renderer)` from `@talvy/client` and render `<talvy-card>`.

Every zero-inference UI interaction records a UI event in the session store so the next agent turn sees what the human changed.

## Step 5. Wire server transports and browser discovery

Expose the same `TalvyRuntime` across all channels:

- App Router RPC: `createTalvyHandler` from `@talvy/next` at `src/app/api/talvy/[...talvy]/route.ts` (serves `/query`, `/expand`, `/action`, `/confirm`, `/state`).
- AI SDK chat route: `talvyToAiTools` and `buildPromptMessages` from `@talvy/ai-sdk`, plus `TalvyMessageCards` from `@talvy/ai-sdk/client`.
- MCP server: `createTalvyMcpHttpHandler` from `@talvy/mcp` at `src/app/api/mcp/route.ts`.
- Public capability manifest: `createTalvyWellKnownHandler` from `@talvy/next` at `src/app/.well-known/talvy.json/route.ts`.
- Browser WebMCP bridge: call `registerTalvyWebMcp` from `@talvy/client/webmcp` on the client. It feature-detects `navigator.modelContext`, reads `/.well-known/talvy.json`, and routes every tool call through `TalvyClient` RPC so server auth and two-tier confirmation remain enforced.

## Step 6. Verify with tests and benchmarks

Run full verification before shipping:

1. Unit and integration tests covering `expose` allowlists, cross-tenant isolation, lazy `expand()`, and concurrent single-use confirmation consumption.
2. Playwright E2E tests asserting zero private field leakage in DOM, `/api/talvy`, `/api/chat`, `/api/mcp`, and `/.well-known/talvy.json`, zero LLM calls on card clicks, and `409` on confirmation replay.
3. Run `npx @talvy/cli benchmark --config talvy.benchmark.mjs --fail-on-regression` to compare browser automation against Talvy MCP on task pass rate, token usage, latency, and wrong writes.

## References

- Copy-pasteable v0.3 code snippets: `references/patterns.md`
- Security review checklist: `references/security-checklist.md`
