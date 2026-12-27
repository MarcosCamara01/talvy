# Launch notes

Draft public launch materials for Talvy v0.7, ready for review before posting. Every number below matches `README.md`, `docs/freight-v0.7.md`, and the committed JSON and CSV traces in `benchmarks/`.

## Show HN: Talvy v0.7

**Title:** Show HN: Talvy v0.7, a fail-closed TypeScript runtime and audit CLI for agent-facing databases

**Body:**

Hi HN,

When you expose a multi-tenant Drizzle or Prisma database to an LLM agent, most teams either write 30 to 40 bespoke MCP tools by hand or let an agent drive the UI through Playwright. Both break in predictable ways. Hand-written MCP servers drift out of sync with your schema, duplicate tenant filters across every handler, and burn thousands of input tokens on tool definitions. Browser agents cost 5 to 8 times more per task.

I built Talvy (TypeScript, MIT) around two pieces: a static audit CLI you can run today without installing anything, and a fail-closed runtime that turns one entity definition into compact MCP tools, interactive UI cards, and server-bound human approvals.

Start with the audit CLI on any Drizzle or Prisma repo:

```bash
npx @talvy/cli audit --format markdown --fail-under 80
```

It reads your schema, entities, and routes statically without executing app code. It checks for private columns (`passwordHash`, `apiKey`, `otp`, `resetCode`, sign-in tables), missing tenant or owner scopes, unbounded one-to-many relations, and estimated row token size. By design, `schemaVersion: 2` refuses to print a fake green score. If it can judge fewer than 80% of your tables, routes, allowlists, or owned-row scopes, or sees an unsupported ORM or uninstalled schema package, it prints `not judged` and exits non-zero under `--fail-under`. Critical findings (an exposed credential column or an unscoped owned entity) cap the score at 49. There is also a reusable GitHub Action at `.github/actions/talvy-audit` that posts a single sticky PR comment per app.

For the runtime itself, you define an entity once with a mandatory `expose` allowlist (no blocklist, so new columns stay hidden by default) and a fail-closed `scope` callback. Returning `undefined`, returning `null`, throwing, or returning `{ tenantId: undefined }` in Prisma throws `FORBIDDEN` before touching the database. Up to 12 entities appear inline in two tools (`talvy_query`, `talvy_act`), with `talvy_describe` kicking in above 12 entities and a read-only `talvy_check` whenever any action uses `risk: "irreversible"`. Irreversible actions stage a single-use confirmation hashed with SHA-256 over the exact approved rows, consume it with an atomic conditional `UPDATE`, and re-verify row state and `guard` inside a row-locked or serializable transaction.

What is new in v0.7:

- **SQL `groupBy` before paging**, text range filters, and nested relation predicates within field permissions.
- **Scoped many-to-many relations** across Drizzle (SQLite, PostgreSQL, MySQL), Prisma, and API sources (`docs/many-to-many.md`), with join-table and target-table scopes applied together.
- **Refusals, retention, and post-commit safety:** `runtime.cancelConfirmation` lets approvers explicitly refuse pending requests (`talvy_check` returns `refused`), `runtime.store.pruneExpired` cleans up old confirmations and refs, and `TalvyPostCommitError` reports `committed: true` with a `receiptId` if session bookkeeping fails after a DB commit.
- **CLI inspection and CI output:** `npx @talvy/cli call` calls any MCP tool from the terminal with bearer or cookie auth, and `talvy audit --format markdown` writes job summaries and PR comments directly.

Here are the benchmark numbers from the repo, including what v0.7 fixed and where gaps remain:

1. **15-entity SaaS scale test (`benchmarks/scale-15-*.json`, 16 runs per model).** Hand-written MCP exposed 40 tools in 15,040 definition chars. Talvy v0.5 compact mode exposed 3 tools in 4,449 chars (-70.4%), cutting median total tokens by 31.5% on Sonnet 5.6 (10,269 vs 14,987) and 32.1% on Haiku 5.5 (12,826 vs 18,902), with 100% pass rate and 0 wrong writes.
2. **Held-out freight desk, v0.6 blind baseline vs v0.7 rerun (`benchmarks/heldout-freight-*.json` and `benchmarks/v0.7/heldout-freight-*.json`, 405 live runs per sample across Opus 5.6, Sonnet 5.6, and Haiku 5.5).** An isolated agent wrote a 13-tool hand-written MCP server (~1,700 LOC) from only the product spec and schema; tasks, seed, graders, and rival stayed frozen at `db4b877`. Across all 810 runs, Talvy had 0 cross-tenant leaks, 0 private column leaks, and 0 wrong writes, and cut cost by 81.5% to 88.0% vs Playwright browser in v0.7 (~300 LOC).
3. **v0.6 -> v0.7 vs the hand-written MCP server, plus honest remaining gaps.** In v0.6, Talvy cost 65.0% more on Opus, 68.8% more on Sonnet, and 89.5% more on Haiku, with 5, 11, and 41 failed calls and median 3 tool calls vs 1. In the v0.7 rerun (`0102a9f`), all three models dropped to median 2 tool calls and Opus reached parity (-0.1% cost, +2.8% median time, 0 failed calls). Gaps remain on smaller models: Sonnet still costs +10.4% more and runs +19.9% slower (2 failed calls), and Haiku still costs +56.2% more and runs +40.3% slower with 5 failed calls (1 above our target of 4). Because we had seen the frozen tasks before building v0.7, treat the rerun as a regression check rather than a blind run.

Every raw JSON run, HTML report, and per-request CSV trace is checked into `benchmarks/`, and `node scripts/compare-freight.mjs --check` checks the freight comparison tables in the README and freight report against the raw JSON files. I would appreciate scrutiny on three things: run `npx @talvy/cli audit` on a messy real-world Drizzle or Prisma codebase and tell me where coverage or static analysis breaks, try to bypass the fail-closed `scope` or confirmation flow, and tear apart the benchmark methodology.

## X thread draft

**Post 1**
Prompts will not protect a multi-tenant DB from an LLM agent. Missing tenant filters, `{ tenantId: undefined }` in Prisma, leaked `resetCode` columns, and double-clicked approvals happen fast.

Scan any Drizzle or Prisma repo without running code:
`npx @talvy/cli audit`

**Post 2**
Static scanners often print a green score while missing half the app.

`talvy audit` (`schemaVersion: 2`) outputs `not judged` when it sees under 80% of tables, routes, allowlists, or owned scopes, an unsupported ORM, or missing schema packages. Critical leaks cap the score at 49.

Use `--format markdown` or `.github/actions/talvy-audit` for sticky PR comments.

**Post 3**
Talvy v0.7 fails closed at every boundary:
- Mandatory `expose` allowlist (no blocklist, new columns stay hidden)
- `scope` on entities, joins, and many-to-many relations (`undefined`, `null`, or `{ tenantId: undefined }` throws `FORBIDDEN`)
- Single-use approvals with row hashes, locks, and `cancelConfirmation` refusals

**Post 4**
One MCP tool per endpoint bloats prompts fast.

15-table SaaS test (`benchmarks/scale-15-*.json`):
- Hand-written MCP: 40 tools, 15,040 chars
- Talvy v0.5 compact: 3 tools (`talvy_query`, `talvy_act`, `talvy_describe`), 4,449 chars (-70.4%)
- Median tokens: -31.5% Sonnet, -32.1% Haiku

**Post 5**
Freight desk benchmark (810 live runs across v0.6 and v0.7, frozen tasks & blind rival):
- 0 tenant leaks and 0 wrong writes across both samples. In the v0.7 rerun, Talvy cost 81.5% to 88.0% less than the Playwright browser
- Opus vs hand-written MCP: +65.0% -> -0.1% cost, 5 -> 0 failed calls
- Honest gaps: Sonnet +10.4% cost (2 errors), Haiku +56.2% cost (5 errors)

**Post 6**
Run `npx @talvy/cli audit --fail-under 80` in CI, test live MCP tools with `npx @talvy/cli call`, try the runtime with `npx @talvy/cli init --memory`, or check all raw runs in `benchmarks/`.

MIT licensed TypeScript for Drizzle, Prisma, Hono, Express, Next.js, MCP, and WebMCP.
