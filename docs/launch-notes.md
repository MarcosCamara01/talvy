# Launch notes

Draft public launch materials for review before posting. Every number below matches `README.md` and the committed JSON and CSV traces in `benchmarks/`.

## Show HN: Talvy

**Title:** Show HN: Talvy, a fail-closed TypeScript runtime and audit CLI for agent-facing databases

**Body:**

Hi HN,

When you expose a multi-tenant Drizzle or Prisma database to an LLM agent, most teams either write 30 to 40 bespoke MCP tools by hand or let an agent drive the UI through Playwright. Both break in predictable ways. Hand-written MCP servers drift out of sync with your schema, duplicate tenant filters across every handler, and burn thousands of input tokens on tool definitions. Browser agents cost 4 to 5 times more per task.

I built Talvy (TypeScript, MIT) around two pieces: a static audit CLI you can run today without installing anything, and a fail-closed runtime that turns one entity definition into compact MCP tools, interactive UI cards, and server-bound human approvals.

Start with the audit CLI on any Drizzle or Prisma repo:

```bash
npx @talvy/cli audit
```

It reads your schema, entities, and routes statically without executing app code. It checks for private columns (`passwordHash`, `apiKey`, `otp`, `resetCode`, sign-in tables), missing tenant or owner scopes, unbounded one-to-many relations, and estimated row token size. By design, `schemaVersion: 2` refuses to print a fake green score. If it can judge fewer than 80% of your tables, allowlists, or owned-row scopes, or sees an unsupported ORM or uninstalled schema package, it prints `not judged` and exits non-zero under `--fail-under`. Critical findings (an exposed credential column or an unscoped owned entity) cap the score at 49.

For the runtime itself, you define an entity once with a mandatory `expose` allowlist (no blocklist, so new columns stay hidden by default) and a fail-closed `scope` callback. Returning `undefined`, returning `null`, throwing, or returning `{ tenantId: undefined }` in Prisma throws `FORBIDDEN` before touching the database. Above 8 entities, compact mode exposes 3 tools (`talvy_query`, `talvy_act`, `talvy_describe`) plus a read-only `talvy_check` when any action uses `risk: "irreversible"`. Irreversible actions stage a single-use confirmation hashed with SHA-256 over the exact approved rows, consume it with an atomic conditional `UPDATE`, and re-verify row state and `guard` inside a row-locked or serializable transaction.

Here are the benchmark numbers from the repo, including where v0.6 lost:

1. **15-entity SaaS scale test (`benchmarks/scale-15-*.json`, 16 runs per model).** Hand-written MCP exposed 40 tools in 15,040 definition chars. Talvy compact mode exposed 3 tools in 4,449 chars (-70.4%), cutting median total tokens by 31.5% on Sonnet 5.6 (10,269 vs 14,987) and 32.1% on Haiku 5.5 (12,826 vs 18,902), with 100% pass rate and 0 wrong writes.
2. **Blind held-out freight desk (`benchmarks/heldout-freight-*.json`, 405 live runs across Opus 5.6, Sonnet 5.6, and Haiku 5.5).** An isolated agent wrote a 13-tool hand-written MCP server (~1,700 LOC) from only the product spec and schema; everything was frozen in commit `db4b877` before the first model call. Across all 405 runs, Talvy had 0 cross-tenant leaks, 0 private column leaks, and 0 wrong writes, and cut cost by 75.1% to 79.9% vs a Playwright browser in ~300 LOC.
3. **Where v0.6 lost to the hand-written MCP server.** On that 11-table held-out desk, Talvy v0.6 cost 65.0% more on Opus ($1.5487 vs $0.9387), 68.8% more on Sonnet ($0.7601 vs $0.4504), and 89.5% more on Haiku ($0.0533 vs $0.0281), and needed median 3 tool calls instead of 1 (without prompt caching, the cost gap drops to 0.4%, 13.7%, and 29.9%). Three things caused the loss: `aggregate` only aggregates one page and returns the rows (~7,000 chars for 116 shipments), we set `describeThreshold: 1` which forced `talvy_describe` in 100 of 135 runs, and rejected queries forced retries (5 on Opus, 11 on Sonnet, 41 on Haiku vs 3/3/3 on the rival). Fixing full-query aggregates and filter friction is the focus of v0.7.

Every raw JSON run, HTML report, and per-request CSV trace is checked into `benchmarks/`. I would appreciate scrutiny on three things: run `npx @talvy/cli audit` on a messy real-world Drizzle or Prisma codebase and tell me where coverage or static analysis breaks, try to bypass the fail-closed `scope` or confirmation flow, and tear apart the benchmark methodology.

## X thread draft

**Post 1**
Prompts will not protect a multi-tenant DB from an LLM agent. Missing tenant filters, `{ tenantId: undefined }` in Prisma, leaked `resetCode` columns, and double-clicked approvals happen fast.

Scan any Drizzle or Prisma repo without running code:
`npx @talvy/cli audit`

**Post 2**
Static scanners often print a green score while missing half the app.

`talvy audit` (`schemaVersion: 2`) outputs `not judged` when it sees under 80% of tables, allowlists, or owned scopes, an unsupported ORM, or missing schema packages. Critical leaks cap the score at 49.

**Post 3**
Talvy's runtime fails closed at every check:
- Mandatory `expose` allowlist (no blocklist, new columns stay hidden)
- `scope` on entities and relations (`undefined`, `null`, or `{ tenantId: undefined }` throws `FORBIDDEN`)
- Single-use approvals with row hashes and locks

**Post 4**
One MCP tool per endpoint bloats prompts fast.

15-table SaaS test (`benchmarks/scale-15-*.json`):
- Hand-written MCP: 40 tools, 15,040 chars
- Talvy: 3 tools (`talvy_query`, `talvy_act`, `talvy_describe`), 4,449 chars (-70.4%)
- Median tokens: -31.5% Sonnet, -32.1% Haiku

**Post 5**
Blind held-out freight desk (405 live runs, Opus/Sonnet/Haiku):
- 0 tenant leaks, 0 wrong writes
- 75% to 80% cheaper than Playwright browser (~300 vs ~1,700 LOC)
- Honest loss: v0.6 cost 65% to 90% more than hand-written MCP (3 calls vs 1) on page-only totals and query retries

**Post 6**
Run `npx @talvy/cli audit --fail-under 80` in CI, try the runtime without a migration via `npx @talvy/cli init --memory`, or read all 405 raw JSON runs and per-request CSVs in `benchmarks/`.

MIT licensed TypeScript for Drizzle, Prisma, Next.js, MCP, and WebMCP.
