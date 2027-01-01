# AGENTS.md

Instructions for coding agents working in this repository.

## Workspace layout

- `packages/`: Core runtime (`@talvy/core`), ORM adapters (`@talvy/drizzle`, `@talvy/prisma`), client and UI (`@talvy/client`, `@talvy/react`, `@talvy/next`), agent transports (`@talvy/mcp`, `@talvy/ai-sdk`), CLI (`@talvy/cli`), benchmarks (`@talvy/benchmark`), and the umbrella package (`talvy`).
- `apps/web/`: Product site, 3D board demo, audit simulator, and Playwright E2E tests.
- `examples/`: Runnable end-to-end apps (`next-store`, `hono-prisma`, `express-drizzle`, `static-blog`, `static-calculator`).
- `docs/`: User guides in Markdown.
- `skills/talvy/`: Official coding-agent skill bundled with `@talvy/cli`.
- `benchmarks/`: Committed benchmark JSON, HTML, and CSV artifacts.

## Commands

```bash
pnpm install
pnpm build
pnpm typecheck
pnpm test
pnpm verify
pnpm verify --e2e
pnpm verify:pack
node scripts/compare-freight.mjs --check
```

## Non-negotiable rules

1. **English only.** All code, tests, comments, docs, skills, and commit messages must be in English (`scripts/verify-all.mjs` enforces repo hygiene).
2. **Docs and exports stay synchronized.** Every file in `docs/` must be linked from `README.md`, and every documented export or CLI command must exist (`packages/cli/test/publish.test.ts` checks this).
3. **Never edit frozen benchmark fixtures.** Do not modify `packages/benchmark/heldout-freight/{tasks,baseline-mcp,graders,servers,seed}.mjs` or committed trace files under `benchmarks/`.
4. **Fail-closed security boundaries.** Keep `expose` allowlists mandatory, enforce `scope` on every read/relation/action, keep irreversible approvals server-bound and single-use (never exposed to browser automation or WebMCP `confirm`), and keep discovery routes fail-closed when unauthenticated.
5. **Test observable behavior.** Write tests against public APIs, wire schemas, and security boundaries rather than private helpers.
6. **Never publish to npm** without explicit maintainer approval.
