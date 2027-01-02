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
    command: "npx @talvy/cli audit --dir apps/billing --fail-under 80",
    projectSummary: "Express app with 2 Prisma models and 2 Talvy entities",
    coveragePercent: 100,
    coverageRows: [
      { label: "Tables", found: 2, judged: 2 },
      { label: "Talvy entities", found: 2, judged: 2 },
      { label: "API routes", found: 0, judged: 0 },
    ],
    verdict: {
      kind: "scored",
      score: 40,
      uncappedScore: 40,
      capReason: "Critical findings cap the score at 49. This app earned 40 before the cap.",
    },
    exitCode: 1,
    findings: [
      {
        severity: "critical",
        category: "Row-level isolation",
        title: "2 tenant tables lack row-level scope",
        detail: "Neither invoices nor tickets filters rows by tenantId.",
        location: "entities.ts:2",
      },
      {
        severity: "critical",
        category: "Exposure hygiene",
        title: "The invoice allowlist exposes apiKey",
        detail: "Remove apiKey from the fields agents can read.",
        location: "entities.ts:2",
      },
      {
        severity: "warn",
        category: "Discovery and actions",
        title: "No MCP endpoint found",
        detail: "MCP clients cannot connect to this app.",
        location: "billing",
      },
    ],
    terminalOutput: `Talvy audit: billing
====================
Express app with 2 tables, 2 Talvy entities and 0 API routes

What the audit saw
                Found  Judged
Tables              2       2
Talvy entities      2       2
Row filters         0       -
API routes          0       -
Other handlers      0       -

Agent Readiness Score: 40 of 100

Category               Score  Weight
Exposure hygiene          50      30
Row-level isolation        0      30
Context efficiency       100      20
Discovery and actions     25      20
[  ] Allowlists keep sensitive columns out: 1 of 2
[  ] Rows with an owner are filtered by that owner: 0 of 2
[ok] Rows stay under 150 tokens: 2 of 2

Exit code 1`,
  },
  {
    id: "partial-coverage",
    tabLabel: "Coverage below 80%",
    command: "npx @talvy/cli audit --dir apps/portal --fail-under 80",
    projectSummary: "Express app with 1 Prisma model and 2 API routes",
    coveragePercent: 100,
    coverageRows: [
      { label: "Tables", found: 1, judged: 1 },
      { label: "Talvy entities", found: 0, judged: 0 },
      { label: "API routes", found: 2, judged: 1 },
    ],
    verdict: {
      kind: "not_judged",
      reasons: ["The audit could judge only 1 of 2 routes."],
      note: "The audit could judge only 1 of 2 routes.",
    },
    exitCode: 1,
    findings: [
      {
        severity: "warn",
        category: "Coverage gap",
        title: "The handler for /tasks is unavailable",
        detail: "The audit cannot follow the imported list function.",
        location: "routes.ts:5",
      },
      {
        severity: "warn",
        category: "Route coverage",
        title: "50% of routes judged",
        detail: "The 80% minimum applies to routes even when every table is readable.",
        location: "routes.ts",
      },
      {
        severity: "ok",
        category: "CI policy",
        title: "--fail-under 80 exits with code 1",
        detail: "Any numeric threshold fails when the audit cannot give a score.",
        location: "CLI",
      },
    ],
    terminalOutput: `Talvy audit: portal
===================
Express app with 1 table, 0 Talvy entities and 2 API routes

What the audit saw
                Found  Judged
Tables              1       1
Talvy entities      0       -
Row filters         0       -
API routes          2       1
Other handlers      0       -

Agent Readiness Score: not judged
- The audit could judge only 1 of 2 routes.

Exit code 1`,
  },
  {
    id: "missing-orm",
    tabLabel: "Unread ORM",
    command: "npx @talvy/cli audit --dir apps/legacy-api --fail-under 80",
    projectSummary: "Express app with a TypeORM model and no readable tables",
    coveragePercent: null,
    coverageRows: [
      { label: "Tables", found: 0, judged: 0 },
      { label: "Talvy entities", found: 0, judged: 0 },
      { label: "API routes", found: 0, judged: 0 },
    ],
    verdict: {
      kind: "not_judged",
      reasons: ["The audit cannot read TypeORM models."],
      note: "This audit supports Drizzle and Prisma. It cannot read TypeORM models.",
    },
    exitCode: 1,
    findings: [
      {
        severity: "warn",
        category: "Unsupported ORM",
        title: "TypeORM entity detected",
        detail: "Review the Account fields and ownership checks manually.",
        location: "models.ts",
      },
      {
        severity: "warn",
        category: "Schema coverage",
        title: "No readable schema",
        detail: "The scanner found a model declaration but could not inspect its columns.",
        location: "models.ts",
      },
      {
        severity: "ok",
        category: "CI policy",
        title: "The JSON report returns a null score",
        detail: "The notJudged array explains why the audit could not score the app.",
        location: "CLI",
      },
    ],
    terminalOutput: `Talvy audit: legacy-api
=======================
Express app with 0 tables, 0 Talvy entities and 0 API routes

What the audit saw
                Found  Judged
Tables              0       -
Talvy entities      0       -
Row filters         0       -
API routes          0       -
Other handlers      0       -
Not seen:
- The app defines about 1 table with TypeORM, which this audit can't read. (models.ts)

Agent Readiness Score: not judged
- The app defines about 1 table with TypeORM, which this audit can't read.

Exit code 1`,
  },
  {
    id: "hardened-talvy",
    tabLabel: "After Talvy",
    command: "npx @talvy/cli audit --dir examples/next-store --fail-under 80",
    projectSummary: "Next.js app with 8 tables, 3 Talvy entities, and 6 API routes",
    coveragePercent: 100,
    coverageRows: [
      { label: "Tables", found: 8, judged: 8 },
      { label: "Row filters", found: 2, judged: 2 },
      { label: "API routes", found: 6, judged: 6 },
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
        title: "All 5 allowlist checks passed",
        detail: "The scanned allowlists exclude sensitive columns.",
        location: "Allowlist checks",
      },
      {
        severity: "ok",
        category: "Row-level isolation",
        title: "Both ownership checks passed",
        detail: "The scanner found owner filters in both cases.",
        location: "Scope checks",
      },
      {
        severity: "ok",
        category: "Discovery and actions",
        title: "Manifest, MCP endpoint and actions found",
        detail: "Run separate integration tests for permission checks and approval replay.",
        location: "Discovery checks",
      },
    ],
    terminalOutput: `Talvy audit: @talvy/next-store
==============================
Next.js app with 8 tables, 3 Talvy entities and 6 API routes

What the audit saw
                Found  Judged
Tables              8       8
Talvy entities      3       3
Row filters         2       2
API routes          6       6
Other handlers      3       3

Agent Readiness Score: 100 of 100

Category               Score  Weight
Exposure hygiene         100      30
Row-level isolation      100      30
Context efficiency       100      20
Discovery and actions    100      20
[ok] Allowlists keep sensitive columns out: 5 of 5
[ok] Routes name the columns they read: 7 of 7
[ok] Rows with an owner are filtered by that owner: 2 of 2
[ok] One-to-many relations are lazy and limited: 1 of 1
[ok] Rows stay under 150 tokens: 3 of 3
[ok] Talvy entities are defined: 1 of 1
[ok] The app serves /.well-known/talvy.json: 1 of 1

Exit code 0`,
  },
] as const;
