# Talvy v0.1

Talvy is an agent-native TypeScript framework built on Drizzle, SQLite, Web Components, React, Next.js App Router, Vercel AI SDK, and MCP. Define an entity once with an explicit `expose` column whitelist and get four surfaces from that definition:

1. Interactive chat and storefront cards that filter, sort, and mutate at zero extra LLM inferences.
2. Static tool contracts for Vercel AI SDK (`@talvy/ai-sdk`) and MCP (`@talvy/mcp`).
3. Two-tier write safety with real tool receipt verification (`confirmedAction`) for reversible actions and server-bound single-use human confirmation for irreversible actions.
4. KV-cacheable session memory stored in Drizzle/SQLite (`SessionStore`) with zero per-process RAM state.

## Packages

- `@talvy/core` (`packages/core`): `defineEntity`, mandatory `expose` whitelists, static tool descriptors, `SessionStore` contract, `TalvyRuntime`, `confirmedAction`, and epoch-based KV-cacheable `Ledger`. Sole runtime dependency is `zod`.
- `@talvy/drizzle` (`packages/drizzle`): Parameterized Drizzle SQL compiler with `JOIN` support, windowed SQL aggregates, mandatory `scope(ctx)`, real transactions, and `DrizzleSessionStore`.
- `@talvy/client` (`packages/client`): Framework-agnostic zero-inference RPC client, canonical wire schemas (`@talvy/client/protocol`), external telemetry store, card controller, MCP Apps iframe bridge, and SSR-safe `<talvy-card>` Web Component (`registerTalvyView`) for HTML, Astro, Angular (`CUSTOM_ELEMENTS_SCHEMA`), Vue/Nuxt, and MCP Apps iframes.
- `@talvy/react` (`packages/react`): Thin React 19 wrapper over `@talvy/client` (`TalvyProvider`, `useTalvy`, `TalvyCard`, `defineEntityView`).
- `@talvy/next` (`packages/next`): Thin Next.js App Router handler (`createTalvyHandler`) and client helper (`@talvy/next/client`) with server-only `getContext` authentication and Origin validation.
- `@talvy/ai-sdk` (`packages/ai-sdk`): Vercel AI SDK bridge (`talvyToAiTools`, `buildPromptMessages`, `commitAssistantTurn`, `verifyAiSdkResult`, and `@talvy/ai-sdk/client` card rendering helpers).
- `@talvy/mcp` (`packages/mcp`): MCP server for Streamable HTTP (`createTalvyMcpHttpHandler`) and stdio (`startTalvyMcpStdio`), plus `ui://talvy/entity/{name}` visual resources for MCP Apps.
- `@talvy/next-store` (`examples/next-store`): Full-stack Next.js App Router storefront example backed by Drizzle + SQLite with `<ProductGridCard />`, `<CartCard />`, `<talvy-card>` Web Component tab, `/api/mcp`, and Playwright E2E tests.

Native `@talvy/vue` bindings are scheduled for v0.2; Vue and Nuxt already work in v0.1 through `<talvy-card>` in `@talvy/client`.

## Commands

```bash
pnpm install
pnpm verify
pnpm --filter @talvy/next-store build
pnpm --filter @talvy/next-store test:e2e
```
