# Contributing to Talvy

Thank you for contributing to Talvy.

## Prerequisites

- Node.js `>= 22.12.0`
- `pnpm` `10.33.0` (`corepack enable` picks up the pinned `packageManager`)

## Local setup

```bash
pnpm install
pnpm build
pnpm typecheck
pnpm test
```

Run the full verification suite before opening a pull request:

```bash
pnpm verify
pnpm verify:pack
```

To include Playwright end-to-end tests (`@talvy/next-store` and `@talvy/web`):

```bash
pnpm verify --e2e
```

## Repository layout

- `packages/`: Core runtime (`@talvy/core`), ORM adapters (`@talvy/drizzle`, `@talvy/prisma`), transports and UI (`@talvy/client`, `@talvy/react`, `@talvy/next`, `@talvy/mcp`, `@talvy/ai-sdk`), CLI (`@talvy/cli`), benchmarks (`@talvy/benchmark`), and the umbrella package (`talvy`).
- `examples/`: Runnable end-to-end apps (`next-store`, `hono-prisma`, `express-drizzle`, `static-blog`, `static-calculator`).
- `apps/web/`: Product site and interactive audit/benchmark demos.
- `docs/`: User guides (every file in `docs/` must be linked from `README.md`).
- `skills/talvy/`: Official coding-agent skill bundled with `@talvy/cli`.

## Pull request guidelines

1. Keep code, tests, comments, docs, and commit messages in English.
2. Write behavioral tests that assert observable outputs, wire contracts, or security boundaries rather than internal helper calls.
3. Keep public API changes documented and ensure all Markdown code examples reference real exports (`pnpm verify` checks this automatically).
4. Do not modify frozen held-out benchmark fixtures (`packages/benchmark/heldout-freight/`).
5. Report security issues privately per [SECURITY.md](SECURITY.md) instead of opening a public pull request.
