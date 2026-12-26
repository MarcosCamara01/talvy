import { AUDIT_CATEGORIES, AUDIT_CHECKS, CRITICAL_SCORE_CAP, MIN_JUDGED_SHARE, type AuditCheckId } from "./rubric.js";
import type { AuditCategoryReport, AuditCount, AuditCoverage, AuditReport, AuditStep, CheckResult } from "./types.js";

/** Rounds down, so 100 means that every check passed. The margin absorbs floating point noise. */
function toScore(share: number): number {
  return Math.floor(share * 100 + 1e-9);
}

function sum<T>(items: readonly T[], read: (item: T) => number): number {
  return items.reduce((total, item) => total + read(item), 0);
}

const weightOf = (result: CheckResult): number => AUDIT_CHECKS[result.id].weight;
/** A case that nobody could judge counts as one that did not pass. */
const shareOf = (result: CheckResult): number => result.passed / result.total;

const isEnough = ({ found, judged }: AuditCount): boolean => judged >= found * MIN_JUDGED_SHARE - 1e-9;

export interface ScoreContext {
  readonly coverage: AuditCoverage;
  /** Null when only a page was audited. */
  readonly project: {
    /** People sign in to the app, so some of its rows belong to someone. */
    readonly hasSignIn: boolean;
  } | null;
}

/**
 * The checks that decide what an agent can read of whom. Without them a total would describe the parts that happen to
 * be readable.
 */
const REQUIRED_CHECKS: ReadonlyArray<readonly [id: AuditCheckId, subject: string]> = [
  ["exposure-allowlists", "lists of fields that agents can read"],
  ["isolation-scope", "places with rows that belong to someone"],
];

/** The reasons why this audit can't give a total. */
function explainMissingTotal(results: readonly CheckResult[], { coverage, project }: ScoreContext): readonly string[] {
  const reasons = coverage.gaps.filter((gap) => gap.blocksTotal).map((gap) => gap.message);
  if (!isEnough(coverage.tables)) {
    reasons.push(`The audit could read all columns of only ${coverage.tables.judged} of ${coverage.tables.found} tables.`);
  }
  if (!isEnough(coverage.routes)) {
    reasons.push(`The audit could judge only ${coverage.routes.judged} of ${coverage.routes.found} routes.`);
  }
  for (const [id, subject] of REQUIRED_CHECKS) {
    const result = results.find((item) => item.id === id);
    if (result !== undefined && !isEnough({ found: result.total, judged: result.total - result.notJudged })) {
      reasons.push(`The audit could judge only ${result.total - result.notJudged} of ${result.total} ${subject}.`);
    }
  }
  const isolation = results.find((item) => item.id === "isolation-scope");
  if (isolation?.total === 0 && project?.hasSignIn === true) {
    reasons.push("People sign in to this app, and the audit found no table that says whose its rows are.");
  }
  return [...new Set(reasons)];
}

/** Categories and checks with nothing to judge are left out, and the others share their points. */
export function scoreAudit(
  results: readonly CheckResult[],
  context: ScoreContext,
): Pick<AuditReport, "score" | "uncappedScore" | "notJudged" | "categories" | "steps" | "notes"> {
  const judged = AUDIT_CATEGORIES.map((category) => {
    const checks = results.filter(
      (result) => AUDIT_CHECKS[result.id].category === category.id && result.total > 0,
    );
    const checkWeight = sum(checks, weightOf);
    return {
      ...category,
      checks,
      checkWeight,
      share: checkWeight === 0 ? null : sum(checks, (item) => weightOf(item) * shareOf(item)) / checkWeight,
    };
  });
  const totalWeight = sum(judged, (category) => (category.share === null ? 0 : category.weight));
  const notJudged = explainMissingTotal(results, context);
  const hasTotal = notJudged.length === 0 && totalWeight > 0;

  const steps = judged
    .flatMap((category) =>
      category.checks
        .filter((result) => result.passed + result.notJudged < result.total)
        .map((result) => {
          const findings = result.findings.filter((finding) => finding.severity !== "info");
          const critical = findings.filter((finding) => finding.severity === "critical");
          // Rounded, so noise in the last digits doesn't decide the order of two steps with the same gain.
          const gain =
            Math.round(
              (category.weight / totalWeight) *
                (weightOf(result) / category.checkWeight) *
                ((result.total - result.notJudged - result.passed) / result.total) *
                1e9,
            ) / 1e9;
          const step: AuditStep = {
            check: result.id,
            severity: critical.length > 0 ? "critical" : "warning",
            title: AUDIT_CHECKS[result.id].fix,
            points: hasTotal ? Math.round(gain * 1_000) / 10 : null,
            findings: [...critical, ...findings.filter((finding) => finding.severity !== "critical")],
            ...(result.example !== undefined ? { example: result.example } : {}),
          };
          return { step, gain };
        }),
    )
    .sort((a, b) => rankStep(a.step) - rankStep(b.step) || b.gain - a.gain)
    .map(({ step }) => step);

  const uncappedScore = hasTotal
    ? toScore(sum(judged, (category) => (category.share ?? 0) * category.weight) / totalWeight)
    : null;
  const hasCritical = steps.some((step) => step.severity === "critical");
  return {
    score: uncappedScore !== null && hasCritical ? Math.min(uncappedScore, CRITICAL_SCORE_CAP) : uncappedScore,
    uncappedScore,
    notJudged,
    categories: judged.map(({ id, title, weight, share, checks }): AuditCategoryReport => {
      // A number for a category follows the same rule as the total: enough of it was judged.
      const isScored = share !== null && isCategoryJudged(checks) && !(id === "isolation" && context.project === null);
      return {
        id,
        title,
        weight,
        verdict: isScored ? "scored" : share !== null || isUnseen(id, context, notJudged) ? "notJudged" : "notApplicable",
        score: isScored ? toScore(share) : null,
        checks: checks.map((result) => ({
          id: result.id,
          title: AUDIT_CHECKS[result.id].title,
          passed: result.passed,
          total: result.total,
          notJudged: result.notJudged,
        })),
      };
    }),
    steps,
    notes: results.flatMap((result) => result.findings.filter((finding) => finding.severity === "info")),
  };
}

function isCategoryJudged(checks: readonly CheckResult[]): boolean {
  const weight = sum(checks, weightOf);
  const judged = sum(checks, (item) => (weightOf(item) * (item.total - item.notJudged)) / item.total);
  return isEnough({ found: weight, judged }) || checks.every((item) => item.notJudged === 0);
}

/** Whether "nothing to check" only means that the audit didn't see it. */
function isUnseen(id: AuditCategoryReport["id"], { project }: ScoreContext, notJudged: readonly string[]): boolean {
  return project === null || ((id === "exposure" || id === "isolation") && notJudged.length > 0);
}

/** Leaks come first. Without entities, defining them is what makes every other step possible. */
function rankStep(step: AuditStep): number {
  if (step.severity === "critical") return 0;
  return step.check === "discovery-entities" ? 1 : 2;
}
