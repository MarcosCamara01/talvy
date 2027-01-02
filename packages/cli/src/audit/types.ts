import type { AuditCategoryId, AuditCheckId } from "./rubric.js";
import type { TokenEstimate } from "./tokens.js";

/** `critical` can be read by an agent today. `warning` costs points. `info` is only worth knowing. */
export type AuditSeverity = "critical" | "warning" | "info";

export interface AuditLocation {
  /** Relative to the audited folder, with forward slashes. */
  readonly file: string;
  readonly line?: number;
}

export interface AuditFinding {
  readonly check: AuditCheckId;
  readonly severity: AuditSeverity;
  readonly message: string;
  readonly location?: AuditLocation;
}

/** What one check found, before the score. */
export interface CheckResult {
  readonly id: AuditCheckId;
  readonly passed: number;
  /** Every case, judged or not. Zero when the project has nothing this check applies to. */
  readonly total: number;
  /** Cases that this scan knows of and can't judge. They are part of `total` and never of `passed`. */
  readonly notJudged: number;
  readonly findings: readonly AuditFinding[];
  /** Code or a command that would fix the first failure. */
  readonly example?: string;
}

export interface AuditCheckReport {
  readonly id: AuditCheckId;
  readonly title: string;
  readonly passed: number;
  /** Every case, with the ones in `notJudged`. */
  readonly total: number;
  /** Cases that the audit found and could not judge. They count as not passed. */
  readonly notJudged: number;
}

export interface AuditCategoryReport {
  readonly id: AuditCategoryId;
  readonly title: string;
  readonly weight: number;
  /** `notJudged` when the audit knows too little for a number, and `notApplicable` when there is nothing to check. */
  readonly verdict: "scored" | "notJudged" | "notApplicable";
  /** From 0 to 100, or null without a verdict of `scored`. */
  readonly score: number | null;
  readonly checks: readonly AuditCheckReport[];
}

export interface AuditStep {
  readonly check: AuditCheckId;
  readonly severity: Exclude<AuditSeverity, "info">;
  readonly title: string;
  /** Points of the total that this step recovers, or null when there is no total. */
  readonly points: number | null;
  readonly findings: readonly AuditFinding[];
  readonly example?: string;
}

export interface AuditCount {
  readonly found: number;
  /** How many of them the audit could judge. */
  readonly judged: number;
}

/** Something that the audit knows it didn't read. */
export interface AuditGap {
  readonly area: "tables" | "entities" | "routes" | "code" | "page";
  /** Whether the report can't have a total because of it. */
  readonly blocksTotal: boolean;
  readonly message: string;
  readonly location?: AuditLocation;
}

/** What a report is about. Read it before the score. */
export interface AuditCoverage {
  /** Judged when the audit can read all their columns. */
  readonly tables: AuditCount;
  /** Judged when the audit knows their table and the fields that they expose. */
  readonly entities: AuditCount;
  /** Judged when the audit can follow them to the function that handles a request, and to its queries. */
  readonly routes: AuditCount;
  /** Other code that answers requests, such as Server Actions, tRPC procedures and loaders. Judged as routes are. */
  readonly handlers: AuditCount;
  /** The row filters of entities and relations. Judged when the audit can follow them to a condition. */
  readonly scopes: AuditCount;
  /** Static HTML pages found in the folder. Present when static pages were audited. */
  readonly staticPages?: AuditCount;
  /** Client actions defined with @talvy/client. Present when client actions were audited. */
  readonly clientActions?: AuditCount;
  /** Packages of the same team that were read together with the folder. */
  readonly packages: readonly string[];
  readonly gaps: readonly AuditGap[];
}

export interface AuditedProject {
  readonly name: string;
  readonly framework: string;
  readonly tables: number;
  readonly entities: number;
  readonly routes: number;
  readonly staticPages?: number;
  readonly clientActions?: number;
  readonly tokens: readonly TokenEstimate[];
}

export interface AuditedPage {
  readonly url: string;
  readonly title: string;
  readonly htmlBytes: number;
  readonly snapshotTokens: number;
  readonly interactiveControls: number;
  /** Null when the installed browser has no WebMCP to ask. */
  readonly webMcpTools: readonly string[] | null;
  readonly manifest: { readonly name: string; readonly entities: number; readonly mcpEndpoint: string | null } | null;
  /** What one Talvy answer costs instead of reading the page. */
  readonly talvyTokens: number;
}

export interface AuditReport {
  readonly schemaVersion: 2;
  readonly generatedAt: string;
  readonly coverage: AuditCoverage;
  /** From 0 to 100, or null when the audit saw too little to judge the app. `notJudged` says why. */
  readonly score: number | null;
  /** The score without the cap that a critical finding sets, or null when there is no score. */
  readonly uncappedScore: number | null;
  /** Why there is no score. Empty when there is one. */
  readonly notJudged: readonly string[];
  readonly project: AuditedProject | null;
  readonly page: AuditedPage | null;
  readonly categories: readonly AuditCategoryReport[];
  readonly steps: readonly AuditStep[];
  readonly notes: readonly AuditFinding[];
}
