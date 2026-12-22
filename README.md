# Talvy v0.3

Talvy is an agent-native TypeScript framework for Drizzle (SQLite, PostgreSQL, MySQL), Prisma, Web Components, React, Next.js App Router, Vercel AI SDK, MCP, and WebMCP. Define an entity once with an explicit `expose` allowlist and get five surfaces from that contract:

1. Interactive chat and storefront cards that filter, sort, and mutate at zero extra LLM inferences.
2. Static tool contracts for Vercel AI SDK (`@talvy/ai-sdk`), MCP (`@talvy/mcp`), and browser WebMCP (`@talvy/client/webmcp`), including lazy relation expansion (`{entity}_expand`) and progressive response token budgeting (`maxResponseTokens` and epoch deduplication).
3. Public capability discovery at `/.well-known/talvy.json` (`createDiscoveryManifest`, `createTalvyWellKnownHandler`) without exposing private columns, table names, or session data.
4. Two-tier write safety with real tool receipt verification (`confirmedAction`) for reversible actions and server-bound single-use human confirmation bound to approved row state for irreversible actions.
5. KV-cacheable session memory stored in SQLite, PostgreSQL, MySQL, or Prisma (`SessionStore`) with zero per-process RAM state.

## Packages

- `@talvy/core` (`packages/core`): `defineEntity`, mandatory `expose` allowlists, `lazy` 1:1 and 1:N relations, `{entity}_expand`, progressive response token budgeter (`maxResponseTokens`), `SessionStore`-backed epoch deduplication, `createDiscoveryManifest`, actionable `TalvyError.hint`, `TalvyRuntime`, `confirmedAction`, and epoch-based `Ledger`. Sole runtime dependency is `zod`.
- `@talvy/drizzle` (`packages/drizzle`): Multi-dialect Drizzle SQL compiler and session store for SQLite (`@talvy/drizzle`), PostgreSQL (`@talvy/drizzle/pg` with native `ilike` and `UPDATE ... RETURNING`), and MySQL (`@talvy/drizzle/mysql` with escaped `LIKE` and atomic `affectedRows` confirmation consumption). Includes dynamic lazy `JOIN`s, per-relation tenant `scope(ctx, table)`, batched zero-N+1 `expand()`, windowed SQL aggregates, and real transactions.
- `@talvy/prisma` (`packages/prisma`): Structural Prisma adapter (`createPrismaEntity`, `createPrismaSessionStore`, `TALVY_PRISMA_SESSION_SCHEMA`, `TALVY_PRISMA_MYSQL_SESSION_SCHEMA`) with strict `expose`-only `select`, `AND`-merged root and relation `scope(ctx)`, batched `{ in }` lazy `expand()`, `$transaction` actions, and atomic `updateMany` confirmation consumption. Only runtime dependencies are `@talvy/core` and `zod`.
- `@talvy/client` (`packages/client`): Zero-inference RPC client (`query`, `expand`, `act`, `confirm`, `getState`), canonical wire schemas (`@talvy/client/protocol` including `talvyDiscoveryManifestSchema`), external telemetry store, card controller, MCP Apps iframe bridge, SSR-safe `<talvy-card>` Web Component (`registerTalvyView`), and browser-native WebMCP adapter (`@talvy/client/webmcp`, `registerTalvyWebMcp`).
- `@talvy/react` (`packages/react`): Thin React 19 wrapper over `@talvy/client` (`TalvyProvider`, `useTalvy`, `TalvyCard`, `defineEntityView`).
- `@talvy/next` (`packages/next`): Next.js App Router RPC handler (`createTalvyHandler`), discovery manifest route handler (`createTalvyWellKnownHandler` for `GET /.well-known/talvy.json`), and client helper (`@talvy/next/client`) with server-only `getContext` auth and Origin validation.
- `@talvy/ai-sdk` (`packages/ai-sdk`): Vercel AI SDK bridge (`talvyToAiTools` with `toModelOutput` card stripping, `buildPromptMessages`, `commitAssistantTurn`, `verifyAiSdkResult`, and `@talvy/ai-sdk/client`).
- `@talvy/mcp` (`packages/mcp`): MCP server for Streamable HTTP (`createTalvyMcpHttpHandler`) and stdio (`startTalvyMcpStdio`), plus `ui://talvy/entity/{name}` resources for MCP Apps.
- `@talvy/benchmark` (`packages/benchmark`): Repeatable benchmark framework (`defineBenchmark`, `runBenchmark`) comparing Playwright browser snapshots (`browser`, including stdio MCP bridge for `claude-cli`), Talvy MCP (`talvy`), and optional baseline MCP servers (`baseline-mcp`) across Anthropic, OpenAI, OpenAI-compatible `--base-url`, `claude-cli`, and mock providers.
- `@talvy/cli` (`packages/cli`): `talvy init` (Drizzle TS AST and Prisma introspection wiring `@talvy/drizzle` or `@talvy/prisma`), `talvy benchmark`, and `talvy skill print` / `talvy skill install` for the official coding-agent skill under `skills/talvy/`.
- `@talvy/next-store` (`examples/next-store`): Full-stack Next.js App Router storefront backed by Drizzle + SQLite with `<ProductGridCard />`, `<CartCard />`, `<talvy-card>` Web Component tab, lazy 1:N `reviews`, `/api/mcp`, `/.well-known/talvy.json`, `talvy.benchmark.mjs`, `talvy.benchmark.live.mjs`, and Playwright E2E tests.

## Coding-agent skill

Install the official Talvy v0.3 skill (`skills/talvy/SKILL.md` and references) into Claude Code, Codex, Cursor, or `.agents`:

```bash
node packages/cli/dist/cli.js skill print
node packages/cli/dist/cli.js skill install --target claude
node packages/cli/dist/cli.js skill install --target codex
node packages/cli/dist/cli.js skill install --target cursor
node packages/cli/dist/cli.js skill install --target agents
```

## Live benchmark results (`examples/next-store`)

Measured against live `examples/next-store` on `2026-12-22` (`benchmarks/next-store-results.json`, `benchmarks/next-store-results.html`) using `claude-cli` (`haiku`), 4 tasks, 2 repetitions per runner (8 runs each for `browser` vs `talvy`). Both arms read live database data on equal footing (browser clicks the storefront `Reviews` expand toggle directly without touching mock chat). All medians and total USD costs include all 8 runs per runner, including failed runs.

| Metric | Browser (Playwright accessibility bridge) | Talvy MCP | Delta |
| --- | ---: | ---: | ---: |
| Success rate | 87.5% (7/8) | 100.0% (8/8) | +12.5 pp |
| Failed / errored runs | 1 (0 err) | 0 (0 err) | -1 |
| Wrong writes | 0 | 0 | 0 |
| Uncached input tokens (median) | 7,896 | 1,652.5 | -79.1% |
| Cached input tokens (median) | 23,003 | 14,810 | -35.6% |
| Output tokens (median) | 730.5 | 378.5 | -48.2% |
| Total tokens (median) | 31,238.5 | 16,756.5 | -46.4% |
| Tool calls (median) | 5.0 | 2.0 | -60.0% |
| Median latency | 7,405.8 ms | 4,075.1 ms | -45.0% |
| p95 latency | 39,913.3 ms | 4,680.9 ms | -88.3% |
| Total USD cost (8 runs) | $0.020678 | $0.007373 | -64.3% |

Failure note: the single browser failure occurred on `highest-rated-keyboard-reviews` (rep 2), where the browser agent navigated away from the product catalog card to the Web Component tab and exited without opening the keyboard `Reviews` toggles (24,972 tokens and $0.001642 USD recorded and included in the totals above).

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

## Commands

```bash
pnpm install
pnpm verify
pnpm verify --e2e
node packages/cli/dist/cli.js init --dir examples/next-store --dry-run
node packages/cli/dist/cli.js skill print
node packages/cli/dist/cli.js benchmark --config examples/next-store/talvy.benchmark.mjs --repetitions 2 --out .bench-out
```
