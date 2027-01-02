# Running talvy audit locally and in CI

`talvy audit` statically scans database apps (Drizzle tables, Prisma models, Talvy entities, API routes, Server Actions, tRPC procedures, and loaders), static HTML sites (no `package.json` required), browser client-action apps (`defineClientAction` and `registerClientActions`), and hybrid apps without executing your application code. It prints what it could read, scores agent readiness from 0 to 100, and lists concrete fixes ordered by severity and point impact.

## CLI commands and flags

Run the audit without installing anything via `npx @talvy/cli audit`. If your project installs the `talvy` umbrella package locally, `pnpm exec talvy audit` or `npm exec talvy audit` runs the same binary.

```bash
# Audit the current directory
npx @talvy/cli audit

# Audit a static HTML site or client-action app without a package.json
npx @talvy/cli audit --dir examples/static-blog
npx @talvy/cli audit --dir examples/static-calculator --fail-under 100

# Audit one app inside a monorepo and fail below 80
npx @talvy/cli audit --dir apps/web --fail-under 80

# Emit machine-readable JSON (schemaVersion: 2) and a standalone HTML report
npx @talvy/cli audit --dir apps/web --json audit.json --html audit.html

# Print Markdown for GitHub Actions job summaries or PR comments
npx @talvy/cli audit --dir apps/web --format markdown --fail-under 90

# Combine static code checks with a live page inspection (requires Playwright)
npx -p @talvy/cli -p playwright talvy audit --dir apps/web --url https://app.example.com
```

| Flag | Meaning |
| --- | --- |
| `--dir <path>` | Project directory to audit (an app directory with `package.json`, or a self-contained static HTML or client-action directory). Defaults to `.` when `--url` is omitted. |
| `--url <http(s)://...>` | Live page URL to inspect in headless Chromium (45-second timeout, requires Playwright). |
| `--format <text\|markdown>` | Output format printed to stdout (`text` by default). Use `markdown` for CI job summaries and PR comments. |
| `--json <path>` | Write the structured `schemaVersion: 2` JSON report to this path. |
| `--html <path>` | Write a self-contained HTML report to this path. |
| `--fail-under <score>` | A threshold from `0` to `100`. Exits with status `1` if the score is null or below the threshold. |

### Caveats for `--url`

- `--url` launches headless Chromium via Playwright, measures the rendered accessibility snapshot, fetches `/.well-known/talvy.json`, and checks whether the page registers WebMCP tools.
- Passing `--url` without `--dir` always returns `score: null` (`not judged`). A rendered web page cannot prove whether server-side queries enforce tenant `scope` or hide private columns.
- In CI, pass `--dir` for static PR checks, and add `--url` only on preview deployments where Playwright Chromium is installed and the URL is reachable.

## The schemaVersion 2 scoring contract

Static scanners often hide blind spots behind a green score. `talvy audit` uses `schemaVersion: 2` to make coverage explicit before showing any number.

### Categories and weights

| Category | Weight | What it checks |
| --- | ---: | --- |
| Exposure hygiene | 30 | Entity `expose` lists, `computed` source columns, API route queries, `/.well-known/talvy.json`, static artifact safety (`static-exposure`), and client-action destructive flags and secret checks (`client-actions-safety`) |
| Row-level isolation | 30 | Owned tables and relations filter rows by their owner in `scope`, and no `scope` denies every read. Marked `notApplicable` on static-only or client-action-only projects without database tables |
| Context efficiency | 20 | Lazy one-to-many relations with `maxItemsPerParent`, rows under 150 estimated tokens, live page size or typed tools, static index and clean sibling Markdown (`static-markdown`), hosting headers or edge middleware (`static-edge`), and concrete client-action Zod object schemas (`client-actions-schema`) |
| Discovery and actions | 20 | Entities, actions, `/.well-known/talvy.json`, MCP endpoint, live manifest and WebMCP tools (`--url`), static discovery links (`static-discovery`), and registered client actions (`client-actions-discovery`) |

Categories with nothing applicable are marked `notApplicable`, and the remaining categories share their weight.

### Unjudged cases never earn points

Every check records three integers: `passed`, `total`, and `notJudged`. Unjudged cases remain in `total` and never enter `passed`. For example, if the scanner cannot follow a dynamic `expose` expression or an abstracted query helper, that case counts as unjudged rather than passing. Knowing less never raises a score.

### Critical findings cap the score at 49

Findings use three severities: `critical`, `warning`, and `info`. There is no separate `high` severity.

- `critical` means an agent can read a credential column (such as `passwordHash`, `apiKey`, `otp`, `resetCode`, or a value column on a sign-in table) or read every tenant's rows because an owned entity has no `scope` and no `authorizeRead`. Any `critical` finding caps `score` at **49** (`CRITICAL_SCORE_CAP = 49`), while keeping the raw total in `uncappedScore`.
- `warning` deducts points from its check without capping the total.
- `info` appears in `notes` and does not appear in `steps`.

### When the audit returns `not judged`

If the audit cannot see enough of the app to give an honest total, it sets `score: null`, `uncappedScore: null`, and explains every blocking gap in `notJudged`. That happens when any of these conditions hold:

1. **Less than 80% coverage.** The scanner could judge fewer than 80% of discovered `tables` (all columns readable), API routes, exposed field allowlists (`exposure-allowlists`), or owned-row scopes (`isolation-scope`).
2. **Unsupported ORM or unreadable schema.** The app defines tables with TypeORM, Sequelize, MikroORM, Mongoose, Objection, Convex, ElectroDB, or Payload, queries through Kysely, Knex, Supabase, or raw SQL drivers with no Drizzle or Prisma schema, uses `@prisma/client` without a readable `schema.prisma`, or builds tables dynamically at runtime.
3. **Missing schema packages.** Dependencies are not installed, and an uninstalled workspace or internal package looks like a schema package (`db`, `database`, `schema`, `prisma`, `drizzle`, `models`, `entities`), or queries import tables from an unreadable module.
4. **Sign-in without recognizable owners.** `package.json` includes a sign-in library (`next-auth`, `better-auth`, `lucia`, `passport`, `@clerk/*`, `@auth/*`, and similar packages), yet no table has a recognizable owner column.
5. **Partial folder or URL-only scan.** `--dir` points at a nested subdirectory of a database or monorepo app without its `package.json` (such as `src/`), or only `--url` was passed. Self-contained static HTML sites and standalone client-action folders without database tables or workspace packages do not require `package.json`.

Secondary stores used next to Drizzle or Prisma (ClickHouse, MongoDB, Firestore, DynamoDB) and uninstalled non-schema internal packages are listed in `coverage.gaps` with `blocksTotal: false` so you can review them without blocking the total.

### Exit codes and `--fail-under`

- Passing `--fail-under N` exits with code `1` whenever `score === null` (`not judged`), even if you pass `--fail-under 0`.
- Passing `--fail-under 50` or higher automatically fails on any `critical` finding because a `critical` finding caps `score` at 49.

### Key JSON fields (`schemaVersion: 2`)

Read `coverage` and `notJudged` before `score`:

| Field | Type | Meaning |
| --- | --- | --- |
| `schemaVersion` | `2` | Report schema version |
| `coverage` | object | `found` and `judged` counts for `tables`, `entities`, `scopes`, `routes`, and `handlers`, optional `staticPages` and `clientActions` counts when those modes ran, plus `packages` and `gaps` |
| `project` | object \| null | Project summary with `name`, `framework`, `tables`, `entities`, `routes`, optional `staticPages` and `clientActions` counts, and row `tokens` estimates (`null` for `--url`-only scans) |
| `score` | `number \| null` | Final score (0 to 100, capped at 49 on any `critical` finding) or `null` when `not judged` |
| `uncappedScore` | `number \| null` | Raw score before the critical cap, or `null` when `not judged` |
| `notJudged` | `string[]` | Reasons no total was issued; empty array when `score` is a number |
| `categories[].verdict` | `"scored" \| "notJudged" \| "notApplicable"` | Only `"scored"` categories carry a numeric `score` |
| `steps` | array | Prioritized fixes with `severity` (`"critical"` or `"warning"`), `points`, `findings`, and optional `example` |

## Reusable GitHub Action (`.github/actions/talvy-audit`)

This repository ships a reusable composite Action at [`.github/actions/talvy-audit`](../.github/actions/talvy-audit/README.md). It runs `talvy audit`, uses `--format markdown` directly when `@talvy/cli` supports it, writes the Markdown report to the GitHub job summary, keeps a single sticky PR comment updated per `working-directory`, and enforces a `fail-on` severity policy (`none`, `critical`, `high`, or `medium`).

```yaml
name: Talvy audit

on:
  pull_request:

permissions:
  contents: read
  pull-requests: write

jobs:
  audit:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4

      - uses: actions/setup-node@v4
        with:
          node-version: 22

      # Install workspace and internal schema packages so the audit can read them.
      - run: npm ci

      - name: Run Talvy audit
        uses: MarcosCamara01/talvy/.github/actions/talvy-audit@main
        with:
          working-directory: "."
          talvy-version: "0.9.0"
          fail-on: critical
```

On fork pull requests where `github.token` is read-only, the Action logs a warning instead of crashing and still writes the Markdown report to `$GITHUB_STEP_SUMMARY`.

## Custom GitHub Actions PR workflow

If you prefer calling the CLI directly without the composite Action, install dependencies first so workspace packages and internal schema modules exist in `node_modules`. The workflow below writes `audit.json` and `audit.html`, appends `--format markdown` to the job summary, uploads both artifacts even when the check fails, and blocks the PR if the audit returns `not judged`, reports any `critical` finding, or drops below your score threshold.

```yaml
name: Talvy audit

on:
  pull_request:

jobs:
  audit:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4

      - uses: actions/setup-node@v4
        with:
          node-version: 22

      # Install workspace and internal schema packages so the audit can read them.
      - run: npm ci

      - name: Run talvy audit
        id: audit
        run: |
          npx @talvy/cli audit \
            --dir . \
            --format markdown \
            --json audit.json \
            --html audit.html >> "$GITHUB_STEP_SUMMARY"

      - name: Upload audit reports
        if: always()
        uses: actions/upload-artifact@v4
        with:
          name: talvy-audit-report
          path: |
            audit.json
            audit.html
          if-no-files-found: ignore

      - name: Enforce score and critical finding gate
        run: |
          node -e '
            const fs = require("node:fs");
            const report = JSON.parse(fs.readFileSync("audit.json", "utf8"));
            const critical = report.steps.filter((step) => step.severity === "critical");
            if (report.score === null) {
              console.error("Audit returned not judged:", report.notJudged.join(" "));
              process.exit(1);
            }
            if (critical.length > 0) {
              console.error(`Found ${critical.length} critical finding(s):`);
              for (const step of critical) console.error("-", step.title);
              process.exit(1);
            }
            const minScore = 80;
            if (report.score < minScore) {
              console.error(`Audit score ${report.score} is below ${minScore}.`);
              process.exit(1);
            }
            console.log(`Audit passed with score ${report.score}/100 and 0 critical findings.`);
          '
```

If you only need a single command without uploading artifacts first, replace the run and gate steps with:

```bash
npx @talvy/cli audit --dir . --fail-under 80
```

Because any `critical` finding caps the score at 49 and `not judged` exits with status `1`, `--fail-under 80` blocks all three failure modes in one line. If your team is migrating an existing app and wants to block only `critical` findings and `not judged` reports while raising the score over time, check the critical findings and null score directly in the JSON gate. A threshold of 50 also blocks lower scores without critical findings.

## Common CI pitfalls

**Running before dependency install.** If your schema lives in a workspace package like `@acme/db`, running `talvy audit` before `npm ci` or `pnpm install` triggers a blocking schema-package gap and returns `not judged`.

**Pointing `--dir` at `src/`.** For database and monorepo apps, point `--dir` at the folder containing the app's `package.json` (for example `--dir apps/web`), not a nested source folder. Self-contained static HTML sites and standalone client-action folders can be audited directly by their directory path.

**Building `expose` dynamically.** Expressions like `Object.keys(users)` fail `exposure-allowlists` because adding a new sensitive column to the table would expose it without review. List exposed columns statically.

**Treating 100 as a complete security review.** Static column checks match names and table patterns. A column named `notes` or `payload` can still contain private data, so review every `expose` list and `scope` during code review.
