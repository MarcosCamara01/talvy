import type { Phase } from "../board/gate";
import { race } from "../race/race";

export type TenantId = "org_acme" | "org_globex";
export type IrreversibleActionId = "place_order" | "void_invoice";

export interface IrreversibleActionSpec {
  readonly id: IrreversibleActionId;
  readonly label: string;
  readonly entity: string;
  readonly actionName: string;
  readonly summary: string;
  readonly targetLabel: string;
  readonly amountLabel: string;
  readonly stateLock: string;
  readonly tokenId: string;
  readonly ownerTenant: "org_acme";
  readonly executedMessage: string;
}

export const IRREVERSIBLE_ACTIONS: readonly IrreversibleActionSpec[] = [
  {
    id: "place_order",
    label: "Place order ($149.00)",
    entity: "orders",
    actionName: "orders.placeOrder",
    summary: race.gate.summary,
    targetLabel: "AU-MIC-06, USB Condenser Microphone (qty 1)",
    amountLabel: "$149.00",
    stateLock: "stock=19, priceCents=14900",
    tokenId: "cnf_9a4e1c",
    ownerTenant: "org_acme",
    executedMessage: "The order is placed and the confirmation is spent.",
  },
  {
    id: "void_invoice",
    label: "Void invoice ($4,800.00)",
    entity: "invoices",
    actionName: "invoices.voidInvoice",
    summary: "Void paid invoice INV-204 totaling $4,800.00",
    targetLabel: "INV-204, Acme Freight Q4 settlement",
    amountLabel: "$4,800.00",
    stateLock: "status=paid, amountCents=480000",
    tokenId: "cnf_7d2b8f",
    ownerTenant: "org_acme",
    executedMessage: "Invoice INV-204 is voided and the confirmation is spent.",
  },
] as const;

export type ApprovalState =
  | { readonly kind: "idle"; readonly actionId: IrreversibleActionId }
  | { readonly kind: "awaiting"; readonly actionId: IrreversibleActionId }
  | { readonly kind: "confirmed"; readonly actionId: IrreversibleActionId }
  | { readonly kind: "cancelled"; readonly actionId: IrreversibleActionId }
  | { readonly kind: "replay_refused"; readonly actionId: IrreversibleActionId }
  | { readonly kind: "cancelled_refused"; readonly actionId: IrreversibleActionId }
  | { readonly kind: "tenant_denied"; readonly actionId: IrreversibleActionId; readonly callerTenant: "org_globex" };

export function actionSpec(id: IrreversibleActionId): IrreversibleActionSpec {
  const found = IRREVERSIBLE_ACTIONS.find((item) => item.id === id);
  if (!found) throw new Error(`Unknown action id: ${id}`);
  return found;
}

export function boardPhaseFor(state: ApprovalState, tenant: TenantId): Phase {
  if (tenant === "org_globex" && state.kind === "tenant_denied") return "refused";
  switch (state.kind) {
    case "idle":
    case "awaiting":
      return "waiting";
    case "confirmed":
      return "confirmed";
    case "cancelled":
    case "replay_refused":
    case "cancelled_refused":
    case "tenant_denied":
      return "refused";
    default: {
      const _exhaustive: never = state;
      return _exhaustive;
    }
  }
}

export interface ReceiptLog {
  readonly code: string;
  readonly detail: string;
  readonly tone: "neutral" | "good" | "bad";
}

export function receiptFor(state: ApprovalState, tenant: TenantId): ReceiptLog {
  const spec = actionSpec(state.actionId);

  if (state.kind === "tenant_denied") {
    return {
      code: "403 FORBIDDEN",
      detail: `Confirmation ${spec.tokenId} belongs to ${spec.ownerTenant}, not ${state.callerTenant}. Fail-closed scope denied execution before any write ran.`,
      tone: "bad",
    };
  }

  if (tenant === "org_globex") {
    return {
      code: "200 empty_scope",
      detail: "WHERE tenant_id = 'org_globex' returned 0 pending confirmations. Cross-tenant records never leave the database.",
      tone: "neutral",
    };
  }

  switch (state.kind) {
    case "idle":
      return {
        code: `${race.gate.tool} ready`,
        detail: `Trigger ${spec.actionName} to stage a single-use server-bound confirmation.`,
        tone: "neutral",
      };
    case "awaiting":
      return {
        code: `${race.gate.tool} -> ${race.gate.status}`,
        detail: spec.summary,
        tone: "neutral",
      };
    case "confirmed":
      return {
        code: `200 ${race.gate.confirmed}`,
        detail: spec.executedMessage,
        tone: "good",
      };
    case "cancelled":
      return {
        code: "200 cancelled",
        detail: `Confirmation ${spec.tokenId} was cancelled. Zero rows were written.`,
        tone: "bad",
      };
    case "replay_refused":
      return {
        code: `${race.gate.replayStatus} ${race.gate.replayCode}`,
        detail: "The same confirmation cannot run twice.",
        tone: "bad",
      };
    case "cancelled_refused":
      return {
        code: "400 CONFIRMATION_INVALID",
        detail: `Confirmation ${spec.tokenId} was cancelled. Stage a fresh confirmation to run again.`,
        tone: "bad",
      };
    default: {
      const _exhaustive: never = state;
      return _exhaustive;
    }
  }
}

export const ALL_RECEIPT_STRINGS: readonly ReceiptLog[] = [
  ...IRREVERSIBLE_ACTIONS.flatMap((spec) => [
    receiptFor({ kind: "idle", actionId: spec.id }, "org_acme"),
    receiptFor({ kind: "awaiting", actionId: spec.id }, "org_acme"),
    receiptFor({ kind: "confirmed", actionId: spec.id }, "org_acme"),
    receiptFor({ kind: "cancelled", actionId: spec.id }, "org_acme"),
    receiptFor({ kind: "replay_refused", actionId: spec.id }, "org_acme"),
    receiptFor({ kind: "cancelled_refused", actionId: spec.id }, "org_acme"),
    receiptFor({ kind: "awaiting", actionId: spec.id }, "org_globex"),
    receiptFor({ kind: "tenant_denied", actionId: spec.id, callerTenant: "org_globex" }, "org_globex"),
  ]),
];
