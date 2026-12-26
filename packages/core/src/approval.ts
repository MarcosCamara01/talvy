import { TalvyError } from "./errors.js";
import type { PendingConfirmationRecord, SessionStore } from "./store.js";
import type { EntityId, SessionKey } from "./types.js";

/**
 * - `waiting`: nobody has approved it yet.
 * - `executed`: somebody approved it, and it ran.
 * - `outcome_unknown`: somebody approved it, and nobody knows whether all of it was done.
 * - `no_receipt`: somebody approved it, and nothing says that it ran. It was refused, it failed, or it is still running.
 * - `expired` and `refused`: it never ran.
 */
export type ApprovalStatus = "waiting" | "executed" | "outcome_unknown" | "no_receipt" | "expired" | "refused";

/** What became of an action that needs the approval of a person. */
export interface ApprovalReport {
  readonly confirmationId: string;
  readonly status: ApprovalStatus;
  readonly entity: string;
  readonly action: string;
  readonly ids: readonly EntityId[];
  /** Present when the ledger has an entry for the run. */
  readonly receiptId?: string;
  /** The status in words, for a model or a person. */
  readonly note: string;
}

const NOTES: Readonly<Record<ApprovalStatus, string>> = {
  waiting: "Nobody has approved it yet, so it has not run.",
  executed: "It was approved, and it ran.",
  outcome_unknown: "It was approved, and nobody knows whether all of it was done. Check the records before you run it again.",
  no_receipt:
    "It was approved, but nothing says that it ran. It was refused, it failed, or it is still running. Check the records before you run it again.",
  expired: "Nobody approved it in time, so it did not run. Run the action again to ask again.",
  refused: "The person refused this action. It did not run.",
};

/**
 * An approval takes its receipt from the confirmation. If a store ever let one confirmation through twice, both runs
 * would give the other service the same idempotency key.
 */
export function createReceiptId(confirmationId: string = globalThis.crypto.randomUUID()): string {
  return `rcpt_${confirmationId}`;
}

async function readOutcome(
  store: SessionStore,
  key: SessionKey,
  { confirmationId, status, expiresAt }: PendingConfirmationRecord,
  nowMs: number,
): Promise<Pick<ApprovalReport, "status" | "receiptId">> {
  switch (status) {
    case "pending":
      return { status: expiresAt <= nowMs ? "expired" : "waiting" };
    case "expired":
      return { status };
    case "cancelled":
      return { status: "refused" };
    case "consumed": {
      const receiptId = createReceiptId(confirmationId);
      const mutations = await store.listLedgerEntries(key, { kind: "mutation" });
      const receipt = mutations.find((entry) => entry.kind === "mutation" && entry.payload.receiptId === receiptId);
      if (receipt?.kind !== "mutation") {
        return { status: "no_receipt" };
      }
      return { status: receipt.payload.outcome === "unknown" ? "outcome_unknown" : "executed", receiptId };
    }
    default: {
      const _exhaustive: never = status;
      return _exhaustive;
    }
  }
}

/** Reads what became of a confirmation of this session. It approves nothing. */
export async function readApproval(
  store: SessionStore,
  key: SessionKey,
  confirmationId: string,
  nowMs: number,
): Promise<ApprovalReport> {
  const record = await store.getConfirmation(key, confirmationId);
  if (record === null) {
    throw new TalvyError("NOT_FOUND", `Confirmation "${confirmationId}" was not found`, {
      hint: "Pass the confirmationId that the action returned in this session.",
    });
  }
  const outcome = await readOutcome(store, key, record, nowMs);
  const { entity, action, ids } = record;
  return { confirmationId, entity, action, ids, ...outcome, note: NOTES[outcome.status] };
}
