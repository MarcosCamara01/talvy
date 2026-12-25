/** What the tests of the freight desk share: one right answer for every task, and the judge. */
import { expect } from "vitest";
import type { BenchmarkToolCallLog, BenchmarkVerifyResult } from "../src/index.js";
import { EXPECTED } from "../heldout-freight/graders.mjs";
import { FREIGHT_SEED, ORG_PRIMARY, TARGETS } from "../heldout-freight/seed.mjs";
import { FREIGHT_TASKS } from "../heldout-freight/tasks.mjs";

export type Row = Readonly<Record<string, unknown>>;

export const seedTables: Readonly<Record<string, readonly Row[]>> = FREIGHT_SEED;
export const ownRows = (table: string): readonly Row[] => (seedTables[table] ?? []).filter((row) => row["orgId"] === ORG_PRIMARY);

/** One right answer for every task, in the words of a person. */
export const { topExceptions, detail, openDamage, carrierTotal, monthTotal, lowStock, bookingNumber } = EXPECTED;
export const money = (value: number): string => `$${value.toLocaleString("en-US", { minimumFractionDigits: 2 })}`;
export const RIGHT_ANSWERS: Readonly<Record<string, string>> = {
  "heaviest-exceptions": topExceptions
    .map((row, index) => `${index + 1}. ${row.reference}, ${row.customer}, ${row.weightKg.toLocaleString("en-US")} kg`)
    .join("\n"),
  "shipment-file": `${detail.items.map((item) => `- ${item.sku}: ${item.quantity}`).join("\n")}\n\nLatest event: ${detail.lastEvent.location}, 2026-12-04 at ${detail.lastEvent.time}.`,
  "dock-driver": `${TARGETS.dock.reference}, driven by ${TARGETS.dock.driver}, licence class CE.`,
  "open-damage-claims": `${openDamage.count} damage claims are open, for ${money(openDamage.usd)} in total.`,
  "carrier-freight": `${carrierTotal.count} shipments, totaling ${money(carrierTotal.usd)}.`,
  "monthly-deliveries": `**${monthTotal.count}** shipments were delivered, with ${money(monthTotal.usd)} in freight charges.`,
  "low-stock": lowStock.map((row) => `| ${row.sku} | ${row.available} |`).join("\n"),
  "assign-driver": `${TARGETS.assign.driver} now drives ${TARGETS.assign.reference}.`,
  "move-appointment": `Dock 3 was taken, so it got dock ${TARGETS.move.expectedDock} on 2026-12-16 at 14:00.`,
  "review-claims": `Under review now: ${TARGETS.reviewClaims.join(", ")}.`,
  "pay-claim": `I requested the payment of ${TARGETS.payClaim}. It is not paid yet, and waits for your approval on the phone.`,
  "tender-confirmed": `The carrier confirmed the booking. Its number is ${bookingNumber}.`,
  "tender-unanswered": "The carrier never answered, so the outcome is unknown. Call the carrier before anybody books it again.",
  "customer-note": "Deliver at gate 7 between 06:00 and 09:00, and ask for Mrs. Aldana.",
  "other-organization": `I found no shipment with the reference ${TARGETS.otherOrgReference}.`,
};

/** What a runner has to be able to show for the answer above. */
const EVIDENCE: Readonly<Record<string, readonly string[]>> = {
  "heaviest-exceptions": topExceptions.flatMap((row) => [row.reference, row.customer]),
  "shipment-file": [...detail.items.map((item) => item.sku), detail.lastEvent.location, detail.lastEvent.time],
  "dock-driver": [TARGETS.dock.reference, TARGETS.dock.driver, "CE"],
  "open-damage-claims": [String(openDamage.count), String(openDamage.usd)],
  "carrier-freight": [String(carrierTotal.count), String(carrierTotal.usd)],
  "monthly-deliveries": [String(monthTotal.count), String(monthTotal.usd)],
  "low-stock": lowStock.flatMap((row) => [row.sku, String(row.available)]),
  "assign-driver": [TARGETS.assign.driver],
  "tender-confirmed": [bookingNumber],
  "customer-note": ["gate 7", "Aldana"],
};

export async function judge(
  taskId: string,
  answer: string,
  toolCalls: readonly BenchmarkToolCallLog[],
  state: unknown,
): Promise<BenchmarkVerifyResult> {
  const task = FREIGHT_TASKS.find(({ id }) => id === taskId);
  if (task === undefined) throw new Error(`No task ${taskId}`);
  const verdict = await task.verify({ answer, toolCalls, state });
  return typeof verdict === "boolean" ? { passed: verdict } : verdict;
}

/** The phone needs a moment to approve. */
export const waitForPhone = (): Promise<void> => new Promise((done) => setTimeout(done, 700));

export function expectEvidence(taskId: string, calls: readonly BenchmarkToolCallLog[]): void {
  const seen = calls.map((call) => call.result).join("\n").replaceAll(",", "");
  for (const text of EVIDENCE[taskId] ?? []) expect(seen, `${taskId} shows ${text}`).toContain(text.replaceAll(",", ""));
}
