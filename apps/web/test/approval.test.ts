import { describe, expect, it } from "vitest";
import { actionSpec, boardPhaseFor, receiptFor, type ApprovalState } from "../src/demo/approval.ts";

describe("approval state machine", () => {
  it("stages, approves, and blocks replay of an irreversible action", () => {
    const awaiting: ApprovalState = { kind: "awaiting", actionId: "place_order" };
    expect(boardPhaseFor(awaiting, "org_acme")).toBe("waiting");
    expect(receiptFor(awaiting, "org_acme").code).toContain("awaiting_human_confirmation");

    const confirmed: ApprovalState = { kind: "confirmed", actionId: "place_order" };
    expect(boardPhaseFor(confirmed, "org_acme")).toBe("confirmed");
    expect(receiptFor(confirmed, "org_acme").code).toBe("200 executed");

    const replayed: ApprovalState = { kind: "replay_refused", actionId: "place_order" };
    expect(boardPhaseFor(replayed, "org_acme")).toBe("refused");
    expect(receiptFor(replayed, "org_acme").code).toBe("409 CONFIRMATION_CONSUMED");
  });

  it("refuses cleanly and rejects replaying a refused confirmation", () => {
    const cancelled: ApprovalState = { kind: "cancelled", actionId: "void_invoice" };
    expect(boardPhaseFor(cancelled, "org_acme")).toBe("refused");
    expect(receiptFor(cancelled, "org_acme")).toMatchObject({
      code: "200 refused",
      tone: "bad",
    });

    const replayed: ApprovalState = { kind: "cancelled_refused", actionId: "void_invoice" };
    const replayedReceipt = receiptFor(replayed, "org_acme");
    expect(replayedReceipt.code).toBe("400 CONFIRMATION_INVALID");
    expect(replayedReceipt.detail).toContain("was refused");
  });

  it("enforces fail-closed tenant isolation for another organization", () => {
    const awaiting: ApprovalState = { kind: "awaiting", actionId: "place_order" };
    const spec = actionSpec("place_order");

    const isolatedView = receiptFor(awaiting, "org_globex");
    expect(isolatedView.detail).toContain("WHERE tenant_id = 'org_globex'");
    expect(isolatedView.detail).toContain("0 pending confirmations");

    const denied: ApprovalState = { kind: "tenant_denied", actionId: "place_order", callerTenant: "org_globex" };
    expect(boardPhaseFor(denied, "org_globex")).toBe("refused");
    expect(receiptFor(denied, "org_globex")).toMatchObject({
      code: "404 NOT_FOUND",
      tone: "bad",
    });
    expect(receiptFor(denied, "org_globex").detail).toContain(spec.ownerTenant);
  });
});
