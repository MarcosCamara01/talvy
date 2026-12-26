export type AuditVerdict =
  | {
      readonly kind: "scored";
      readonly score: number;
      readonly uncappedScore: number;
      readonly capReason: string | null;
    }
  | {
      readonly kind: "not_judged";
      readonly reasons: readonly string[];
      readonly note: string;
    };

export type FindingSeverity = "critical" | "warn" | "ok";

export interface AuditFindingItem {
  readonly severity: FindingSeverity;
  readonly category: string;
  readonly title: string;
  readonly detail: string;
  readonly location: string;
}

export interface CoverageItem {
  readonly label: string;
  readonly found: number;
  readonly judged: number;
}

export interface AuditScenario {
  readonly id: "unscoped-saas" | "partial-coverage" | "missing-orm" | "hardened-talvy";
  readonly tabLabel: string;
  readonly command: string;
  readonly projectSummary: string;
  readonly coveragePercent: number | null;
  readonly coverageRows: readonly CoverageItem[];
  readonly verdict: AuditVerdict;
  readonly exitCode: 0 | 1;
  readonly findings: readonly AuditFindingItem[];
  readonly terminalOutput: string;
}

export const AUDIT_SCENARIOS: readonly AuditScenario[] = [
  {
    id: "unscoped-saas",
    tabLabel: "Unscoped SaaS app",
    command: "npx talvy audit --dir apps/billing --fail-under 80",
    projectSummary: "Next.js app with 6 Drizzle tables, 0 Talvy entities, and 5 API routes",
    coveragePercent: 100,
    coverageRows: [
      { label: "Tables", found: 6, judged: 6 },
      { label: "Row filters", found: 4, judged: 4 },
      { label: "API routes", found: 5, judged: 5 },
    ],
    verdict: {
      kind: "scored",
      score: 38,
      uncappedScore: 68,
      capReason: "A critical finding caps the score at 49. Without it the score would be 68.",
    },
    exitCode: 1,
    findings: [
      {
        severity: "critical",
        category: "Row-level isolation",
        title: "2 tenant tables lack row-level scope",
        detail: "invoices and tickets carry organizationId with no tenant filter in scope(ctx, table).",
        location: "src/db/schema.ts:42",
      },
      {
        severity: "critical",
        category: "Exposure hygiene",
        title: "3 private columns exposed in route queries",
        detail: "db.select() reads users.passwordHash, apiKeys.secretHash, and products.wholesaleCostCents.",
        location: "src/app/api/orders/route.ts:19",
      },
      {
        severity: "warn",
        category: "Discovery and actions",
        title: "Irreversible writes run without human confirmation",
        detail: "refundInvoice and deleteWorkspace mutate production rows without a single-use approval gate.",
        location: "src/app/api/billing/refund/route.ts:27",
      },
    ],
    terminalOutput: `Talvy audit: acme-billing
=========================
Next.js app with 6 tables, 0 Talvy entities and 5 API routes

What the audit saw
                Found  Judged
Tables              6       6
Talvy entities      0       -
Row filters         4       4
API routes          5       5

Agent Readiness Score: 38 of 100
A critical finding keeps the score at 49 or less. Without it the score would be 68.

Category               Score  Weight
Exposure hygiene          10      30
Row-level isolation       12      30
Context efficiency        14      20
Discovery and actions      2      20

What to do next
1. CRITICAL: Scope tenant tables by organizationId (+18 points)
   - invoices has no tenant filter (src/db/schema.ts:42)
   - tickets has no tenant filter (src/db/schema.ts:71)
2. CRITICAL: Exclude private columns with an expose allowlist (+20 points)
   - users.passwordHash, apiKeys.secretHash, products.wholesaleCostCents
3. Gate irreversible mutations behind confirmation (+10 points)
   - refundInvoice, deleteWorkspace (src/app/api/billing/refund/route.ts:27)

Exit code 1 (score 38 is below --fail-under 80)`,
  },
  {
    id: "partial-coverage",
    tabLabel: "Coverage below 80%",
    command: "npx talvy audit --dir apps/portal --fail-under 80",
    projectSummary: "Next.js app with 9 tables found, 5 judged (56% coverage)",
    coveragePercent: 56,
    coverageRows: [
      { label: "Tables", found: 9, judged: 5 },
      { label: "Row filters", found: 4, judged: 2 },
      { label: "API routes", found: 7, judged: 5 },
    ],
    verdict: {
      kind: "not_judged",
      reasons: [
        "@acme/db can hold tables and is not installed. Install dependencies and run the audit again.",
        "Judged 5 of 9 tables (56%), below the 80% coverage floor.",
      ],
      note: "This is not a low score. The audit did not see enough of the app to give one.",
    },
    exitCode: 1,
    findings: [
      {
        severity: "warn",
        category: "Coverage gap",
        title: "Missing workspace schema package @acme/db",
        detail: "API routes import tables from @acme/db, but that package is missing from node_modules.",
        location: "src/app/api/customers/route.ts:4",
      },
      {
        severity: "warn",
        category: "Coverage floor",
        title: "Only 56% of tables could be judged",
        detail: "Knowing less never raises a score. Below 80% coverage, Talvy outputs not judged instead of guessing.",
        location: "package.json",
      },
      {
        severity: "ok",
        category: "CI guardrail",
        title: "--fail-under 80 exits 1 on blind spots",
        detail: "CI blocks merges when schema coverage drops below 80%, even with --fail-under 0.",
        location: ".github/workflows/ci.yml",
      },
    ],
    terminalOutput: `Talvy audit: acme-portal
========================
Next.js app with 9 tables, 2 Talvy entities and 7 API routes

What the audit saw
                Found  Judged
Tables              9       5
Talvy entities      2       2
Row filters         4       2
API routes          7       5
Not seen:
- @acme/db can hold tables and is not installed.
- 4 of 9 tables live outside readable source paths.

Agent Readiness Score: not judged
- @acme/db can hold tables and is not installed. Install dependencies and run the audit again.
- Judged 5 of 9 tables (56%), below the 80% threshold.
This is not a low score. The audit did not see enough of the app to give one.

Exit code 1 (--fail-under exits 1 whenever score is not judged)`,
  },
  {
    id: "missing-orm",
    tabLabel: "Unread ORM",
    command: "npx talvy audit --dir apps/legacy-api --fail-under 80",
    projectSummary: "Express app with 14 TypeORM entities and 0 readable Drizzle or Prisma tables",
    coveragePercent: 0,
    coverageRows: [
      { label: "Tables", found: 14, judged: 0 },
      { label: "Row filters", found: 0, judged: 0 },
      { label: "API routes", found: 11, judged: 11 },
    ],
    verdict: {
      kind: "not_judged",
      reasons: [
        "The app defines about 14 tables with TypeORM, which this audit cannot read.",
        "Queries reference @legacy/models (accounts, ledgers, payouts), whose code was not readable.",
      ],
      note: "This is not a low score. The audit did not see enough of the app to give one.",
    },
    exitCode: 1,
    findings: [
      {
        severity: "warn",
        category: "Unsupported ORM",
        title: "14 TypeORM @Entity classes detected",
        detail: "Talvy audits Drizzle, Prisma, and Talvy entities statically. It refuses to fabricate a score for TypeORM.",
        location: "src/entities/account.entity.ts:8",
      },
      {
        severity: "warn",
        category: "Unread package",
        title: "Compiled package @legacy/models could not be read",
        detail: "Routes query accounts, ledgers, and payouts from an external package with no readable schema.",
        location: "src/routes/payouts.ts:14",
      },
      {
        severity: "ok",
        category: "Honest contract",
        title: "JSON report sets score: null with explicit notJudged reasons",
        detail: "Automated gates inspect coverage before trusting score. No false green builds.",
        location: "audit.json (schemaVersion: 2)",
      },
    ],
    terminalOutput: `Talvy audit: legacy-api
=======================
Express app with 0 readable tables, 0 Talvy entities and 11 API routes

What the audit saw
                Found  Judged
Tables             14       0
Talvy entities      0       -
Row filters         0       -
API routes         11      11
Not seen:
- The app defines about 14 tables with TypeORM, which this audit can't read.
- Queries use 3 tables from @legacy/models (accounts, ledgers, payouts).

Agent Readiness Score: not judged
- The app defines about 14 tables with TypeORM, which this audit can't read.
This is not a low score. The audit did not see enough of the app to give one.

Exit code 1 (score is null in --json report)`,
  },
  {
    id: "hardened-talvy",
    tabLabel: "After Talvy",
    command: "npx talvy audit --dir examples/next-store --fail-under 80",
    projectSummary: "Next.js app with 6 Drizzle tables, 6 Talvy entities, and 3 API routes",
    coveragePercent: 100,
    coverageRows: [
      { label: "Tables", found: 6, judged: 6 },
      { label: "Row filters", found: 4, judged: 4 },
      { label: "API routes", found: 3, judged: 3 },
    ],
    verdict: {
      kind: "scored",
      score: 100,
      uncappedScore: 100,
      capReason: null,
    },
    exitCode: 0,
    findings: [
      {
        severity: "ok",
        category: "Exposure hygiene",
        title: "30 of 30: explicit expose allowlists on every entity",
        detail: "wholesaleCostCents and internal credentials stay out of SQL projections and discovery manifests.",
        location: "src/talvy/entities.ts:12",
      },
      {
        severity: "ok",
        category: "Row-level isolation",
        title: "30 of 30: fail-closed tenant and user scopes verified",
        detail: "Every user-owned and tenant-owned table enforces scope(ctx, table) on reads and writes.",
        location: "src/talvy/entities.ts:48",
      },
      {
        severity: "ok",
        category: "Discovery and actions",
        title: "40 of 40: compact MCP, discovery manifest, and confirmation gates",
        detail: "/.well-known/talvy.json, /api/mcp, lazy 1:N relations, and single-use checkout approvals pass.",
        location: "src/app/api/mcp/route.ts:1",
      },
    ],
    terminalOutput: `Talvy audit: next-store
=======================
Next.js app with 6 tables, 6 Talvy entities and 3 API routes

What the audit saw
                Found  Judged
Tables              6       6
Talvy entities      6       6
Row filters         4       4
API routes          3       3

Agent Readiness Score: 100 of 100

Category               Score  Weight
Exposure hygiene          30      30
Row-level isolation       30      30
Context efficiency        20      20
Discovery and actions     20      20
[ok] Expose lists leave private columns out: 6 of 6
[ok] Owned tables enforce row-level scope: 4 of 4
[ok] One-to-many relations stay lazy and bounded: 2 of 2
[ok] Discovery manifest and MCP endpoint found: 2 of 2

Exit code 0`,
  },
] as const;
