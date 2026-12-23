import { AUDIT_CATEGORIES, AUDIT_CHECKS, CRITICAL_SCORE_CAP } from "./rubric.js";
import type { AuditCategoryReport, AuditReport, AuditStep, CheckResult } from "./types.js";

/** Rounds down, so 100 means that every check passed. The margin absorbs floating point noise. */
function toScore(share: number): number {
  return Math.floor(share * 100 + 1e-9);
}

function sum<T>(items: readonly T[], read: (item: T) => number): number {
  return items.reduce((total, item) => total + read(item), 0);
}

const weightOf = (result: CheckResult): number => AUDIT_CHECKS[result.id].weight;
const shareOf = (result: CheckResult): number => result.passed / result.total;

/** Categories and checks with nothing to judge are left out, and the others share their points. */
export function scoreAudit(
  results: readonly CheckResult[],
): Pick<AuditReport, "score" | "uncappedScore" | "categories" | "steps" | "notes"> {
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

  const steps = judged
    .flatMap((category) =>
      category.checks
        .filter((result) => result.passed < result.total)
        .map((result): AuditStep => {
          const findings = result.findings.filter((finding) => finding.severity !== "info");
          const critical = findings.filter((finding) => finding.severity === "critical");
          const gain =
            (category.weight / totalWeight) *
            (weightOf(result) / category.checkWeight) *
            (1 - shareOf(result));
          return {
            check: result.id,
            severity: critical.length > 0 ? "critical" : "warning",
            title: AUDIT_CHECKS[result.id].fix,
            points: Math.round(gain * 1_000) / 10,
            findings: [...critical, ...findings.filter((finding) => finding.severity !== "critical")],
            ...(result.example !== undefined ? { example: result.example } : {}),
          };
        }),
    )
    .sort((a, b) => rankStep(a) - rankStep(b) || b.points - a.points);

  const uncappedScore = toScore(
    sum(judged, (category) => (category.share ?? 0) * category.weight) / totalWeight,
  );
  return {
    score: steps.some((step) => step.severity === "critical")
      ? Math.min(uncappedScore, CRITICAL_SCORE_CAP)
      : uncappedScore,
    uncappedScore,
    categories: judged.map(
      ({ id, title, weight, share, checks }): AuditCategoryReport => ({
        id,
        title,
        weight,
        score: share === null ? null : toScore(share),
        checks: checks.map((result) => ({
          id: result.id,
          title: AUDIT_CHECKS[result.id].title,
          passed: result.passed,
          total: result.total,
        })),
      }),
    ),
    steps,
    notes: results.flatMap((result) => result.findings.filter((finding) => finding.severity === "info")),
  };
}

/** Leaks come first. Without entities, defining them is what makes every other step possible. */
function rankStep(step: AuditStep): number {
  if (step.severity === "critical") return 0;
  return step.check === "discovery-entities" ? 1 : 2;
}
