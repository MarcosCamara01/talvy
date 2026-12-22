# Talvy v0.2

Talvy is an agent-native TypeScript framework built on Drizzle, SQLite, Web Components, React, Next.js App Router, Vercel AI SDK, and MCP. Define an entity once with an explicit `expose` column whitelist and get four surfaces from that definition:

1. Interactive chat and storefront cards that filter, sort, and mutate at zero extra LLM inferences.
2. Static tool contracts for Vercel AI SDK (`@talvy/ai-sdk`) and MCP (`@talvy/mcp`), including lazy relation expansion (`{entity}_expand`) and progressive response token budgeting (`maxResponseTokens` and epoch deduplication).
3. Two-tier write safety with real tool receipt verification (`confirmedAction`) for reversible actions and server-bound single-use human confirmation bound to approved row state for irreversible actions.
4. KV-cacheable session memory stored in Drizzle/SQLite (`SessionStore`) with zero per-process RAM state.

## Packages

- `@talvy/core` (`packages/core`): `defineEntity`, mandatory `expose` whitelists, `lazy` 1:1 and 1:N relations, `{entity}_expand` tool contract, progressive response token budgeter (`maxResponseTokens`), `SessionStore`-backed epoch deduplication, `TalvyRuntime`, `confirmedAction`, and epoch-based KV-cacheable `Ledger`. Sole runtime dependency is `zod`.
- `@talvy/drizzle` (`packages/drizzle`): Parameterized Drizzle SQL compiler with dynamic lazy `JOIN`s, per-relation tenant `scope(ctx, table)`, batched zero-N+1 `expand()`, windowed SQL aggregates, real transactions, and `DrizzleSessionStore`.
- `@talvy/client` (`packages/client`): Framework-agnostic zero-inference RPC client, canonical wire schemas (`@talvy/client/protocol`), external telemetry store, card controller, MCP Apps iframe bridge, and SSR-safe `<talvy-card>` Web Component (`registerTalvyView`) for HTML, Astro, Angular (`CUSTOM_ELEMENTS_SCHEMA`), Vue/Nuxt, and MCP Apps iframes.
- `@talvy/react` (`packages/react`): Thin React 19 wrapper over `@talvy/client` (`TalvyProvider`, `useTalvy`, `TalvyCard`, `defineEntityView`).
- `@talvy/next` (`packages/next`): Thin Next.js App Router handler (`createTalvyHandler`) and client helper (`@talvy/next/client`) with server-only `getContext` authentication and Origin validation.
- `@talvy/ai-sdk` (`packages/ai-sdk`): Vercel AI SDK bridge (`talvyToAiTools` with `toModelOutput` card stripping, `buildPromptMessages`, `commitAssistantTurn`, `verifyAiSdkResult`, and `@talvy/ai-sdk/client` card rendering helpers).
- `@talvy/mcp` (`packages/mcp`): MCP server for Streamable HTTP (`createTalvyMcpHttpHandler`) and stdio (`startTalvyMcpStdio`), plus `ui://talvy/entity/{name}` visual resources for MCP Apps.
- `@talvy/benchmark` (`packages/benchmark`): Repeatable benchmark framework (`defineBenchmark`, `runBenchmark`) comparing fair Playwright browser snapshots (`browser`), Talvy MCP (`talvy`), and optional baseline MCP servers (`baseline-mcp`) across Anthropic, OpenAI, OpenAI-compatible `--base-url`, `claude-cli`, and deterministic mock providers with terminal tables, `talvy-benchmark.json`, `talvy-benchmark.html`, and `--fail-on-regression` checks.
- `@talvy/cli` (`packages/cli`): `talvy init` (zero-LLM Drizzle TS AST and Prisma schema introspection, automatic sensitive-column exclusion, framework detection, and starter scaffolding) and `talvy benchmark`.
- `@talvy/next-store` (`examples/next-store`): Full-stack Next.js App Router storefront example backed by Drizzle + SQLite with `<ProductGridCard />`, `<CartCard />`, `<talvy-card>` Web Component tab, lazy 1:N `reviews` expansion, `/api/mcp`, `talvy.benchmark.mjs`, and Playwright E2E tests.
- `@talvy/web` (`apps/web`): The website. Its live table and column lanes run Talvy on an in-memory SQLite database per request, and its 3D boards run on WebGPU through `vgpu` with still images as the fallback.

Native `@talvy/vue` bindings remain planned after v0.2; Vue and Nuxt already work through `<talvy-card>` in `@talvy/client`.

## Commands

```bash
pnpm install
pnpm verify
pnpm verify --e2e
node packages/cli/dist/cli.js init --dir examples/next-store --dry-run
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
