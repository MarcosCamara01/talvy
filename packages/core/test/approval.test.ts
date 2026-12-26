import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from "vitest";
import {
  STANDALONE_ENTITY,
  TalvyError,
  createMemorySessionStore,
  createTalvyRuntime,
  defineStandaloneAction,
  type TalvyContext,
} from "../src/index.js";

const ana: TalvyContext = { tenantId: "acme", userId: "ana", sessionId: "s1", roles: [] };
const MINUTE = 60_000;

let logged: MockInstance<typeof console.error>;

beforeEach(() => {
  logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
});

afterEach(() => {
  logged.mockRestore();
});

/** An app that mails a report once somebody has approved it. `send` stands for the mail service. */
async function stageReport(send: () => Promise<unknown> = async () => undefined) {
  let time = 1_000;
  const now = () => time;
  const store = createMemorySessionStore({ now });
  const runtime = createTalvyRuntime({
    entities: [],
    actions: { sendReport: defineStandaloneAction({ risk: "irreversible", params: {}, authorize: () => true, execute: send }) },
    store,
    confirmationTtlMs: 5 * MINUTE,
    now,
  });
  const staged = await runtime.executeAction(ana, STANDALONE_ENTITY, "sendReport", {});
  if (staged.status !== "awaiting_human_confirmation") {
    throw new Error(`Expected a confirmation but got ${staged.status}`);
  }
  const { confirmationId } = staged.confirmation;
  return {
    runtime,
    store,
    confirmationId,
    check: (ctx: TalvyContext = ana) => runtime.checkApproval(ctx, confirmationId),
    approve: () => runtime.confirmAction(ana, confirmationId),
    wait: (ms: number) => {
      time += ms;
    },
  };
}

describe("checkApproval", () => {
  it("reports a refusal only after the staging user cancels", async () => {
    const { runtime, confirmationId, check, approve } = await stageReport();
    await expect(runtime.cancelConfirmation({ ...ana, userId: "eve" }, confirmationId)).rejects.toThrow();
    expect(await check()).toMatchObject({ status: "waiting" });
    await runtime.cancelConfirmation(ana, confirmationId, "No longer needed");
    expect(await check()).toMatchObject({ status: "refused" });
    await expect(approve()).rejects.toThrow();
  });

  it("approves nothing, however often an agent asks", async () => {
    const send = vi.fn(async () => undefined);
    const { check, approve, confirmationId } = await stageReport(send);

    const reports = [await check(), await check()];

    expect(reports[0]).toEqual({
      confirmationId,
      status: "waiting",
      entity: STANDALONE_ENTITY,
      action: "sendReport",
      ids: [],
      note: expect.stringContaining("has not run"),
    });
    expect(reports[1]).toEqual(reports[0]);
    expect(send).not.toHaveBeenCalled();
    expect(await approve()).toMatchObject({ status: "executed" });
  });

  it("gives the receipt of an approved run", async () => {
    const { check, approve } = await stageReport();

    const result = await approve();

    expect(await check()).toMatchObject({ status: "executed", receiptId: "receiptId" in result && result.receiptId });
  });

  it("says when nobody knows what an approved run did", async () => {
    const { check, approve, confirmationId } = await stageReport(async () => {
      throw new Error("connect ETIMEDOUT mail.internal:25");
    });

    await approve();

    const report = await check();
    expect(report).toMatchObject({ status: "outcome_unknown", receiptId: `rcpt_${confirmationId}` });
    expect(JSON.stringify(report)).not.toContain("mail.internal");
  });

  it("does not call an approved run done before it has a receipt", async () => {
    let finish = (): void => undefined;
    const { check, approve } = await stageReport(
      () =>
        new Promise<void>((resolve) => {
          finish = resolve;
        }),
    );

    const running = approve();
    await vi.waitFor(async () => expect(await check()).toMatchObject({ status: "no_receipt" }));
    finish();
    await running;

    expect(await check()).toMatchObject({ status: "executed" });
  });

  it("does not call a refused run done", async () => {
    const { check, approve } = await stageReport(async () => {
      throw new TalvyError("CONFLICT", "The mailbox is full");
    });

    await expect(approve()).rejects.toThrow("The mailbox is full");

    const report = await check();
    expect(report).toMatchObject({ status: "no_receipt", note: expect.stringContaining("refused") });
    expect(report).not.toHaveProperty("receiptId");
  });

  it("says that a request expired, before and after somebody tried to approve it", async () => {
    const { check, approve, wait } = await stageReport();
    wait(5 * MINUTE);

    expect(await check()).toMatchObject({ status: "expired" });
    await expect(approve()).rejects.toMatchObject({ code: "CONFIRMATION_EXPIRED" });
    expect(await check()).toMatchObject({ status: "expired" });
  });

  it.each([
    ["tenant", { tenantId: "globex" }],
    ["user", { userId: "bo" }],
    ["session", { sessionId: "s2" }],
  ])("hides a request from another %s", async (_name, other) => {
    const { check } = await stageReport();

    await expect(check({ ...ana, ...other })).rejects.toMatchObject({ code: "NOT_FOUND" });
  });
});

it("validates refusal length before deciding and strips control and bidi characters from the event", async () => {
  const { runtime, confirmationId, store, check } = await stageReport();
  await expect(runtime.cancelConfirmation(ana, confirmationId, "x".repeat(1001)))
    .rejects.toMatchObject({ code: "INVALID_INPUT" });
  expect(await check()).toMatchObject({ status: "waiting" });
  const reason = "No\u202e\u2066\u2069\u200f\u061c\n\u0000\u007f\u0085thanks";
  await runtime.cancelConfirmation(ana, confirmationId, reason.padEnd(1000, "."));
  expect(await store.listRecentUiEvents(ana, 1)).toMatchObject([
    { summary: { status: "refused", reason: "Nothanks" + ".".repeat(1000 - reason.length) } },
  ]);
});
