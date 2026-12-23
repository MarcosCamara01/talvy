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
  /** Zero when the project has nothing this check applies to. */
  readonly total: number;
  readonly findings: readonly AuditFinding[];
  /** Code or a command that would fix the first failure. */
  readonly example?: string;
}

export interface AuditCheckReport {
  readonly id: AuditCheckId;
  readonly title: string;
  readonly passed: number;
  readonly total: number;
}

export interface AuditCategoryReport {
  readonly id: AuditCategoryId;
  readonly title: string;
  readonly weight: number;
  /** From 0 to 100, or null when there was nothing to check. */
  readonly score: number | null;
  readonly checks: readonly AuditCheckReport[];
}

export interface AuditStep {
  readonly check: AuditCheckId;
  readonly severity: Exclude<AuditSeverity, "info">;
  readonly title: string;
  /** Points of the total that this step recovers. */
  readonly points: number;
  readonly findings: readonly AuditFinding[];
  readonly example?: string;
}

export interface AuditedProject {
  readonly name: string;
  readonly framework: string;
  readonly tables: number;
  readonly entities: number;
  readonly routes: number;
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
  readonly schemaVersion: 1;
  readonly generatedAt: string;
  /** From 0 to 100. */
  readonly score: number;
  /** The score without the cap that a critical finding sets. */
  readonly uncappedScore: number;
  readonly project: AuditedProject | null;
  readonly page: AuditedPage | null;
  readonly categories: readonly AuditCategoryReport[];
  readonly steps: readonly AuditStep[];
  readonly notes: readonly AuditFinding[];
}
