import { TalvyError, TalvyPostCommitError, type CardDescriptor } from "@talvy/core/client";
import { describe, expect, it } from "vitest";
import { createCardController, createTalvyClient, type TalvyClientTransport } from "../src/index.js";

const startingCard = {
  kind: "talvy_card" as const,
  entity: "invoices",
  query: {},
  rows: [{ id: "i1", vendor: "Acme", credits: 0 }],
  ids: ["i1"],
  total: null,
  aggregate: { kind: "count" as const },
  count: 1,
} satisfies CardDescriptor;

describe("requests of one card that overlap", () => {
  const pending = {
    confirmationId: "conf_1",
    entity: "invoices",
    action: "refund",
    summary: "Refund Acme",
    ids: ["i1"],
    total: null,
    expiresAt: "2099-01-01T00:00:00.000Z",
  };

  function openController(transport: Partial<TalvyClientTransport>) {
    const unused = async (): Promise<never> => {
      throw new Error("Not used");
    };
    return createCardController(
      createTalvyClient({
        transport: { query: unused, act: unused, confirm: unused, getState: unused, ...transport },
      }),
      { ...startingCard, pendingConfirmation: pending },
    );
  }

  const unknown = {
    result: {
      status: "outcome_unknown" as const,
      done: false as const,
      receiptId: "rcpt_conf_1",
      entity: "invoices",
      action: "refund",
      ids: ["i1"],
      reason: "Nobody knows whether the refund ran. Check the record.",
    },
  };

  it("drops reserved keys when merging query filters", async () => {
    const controller = openController({
      query: async ({ params }) => ({ card: { ...startingCard, query: params ?? {} }, sqlQueries: 1 }),
    });
    const result = await controller.patchQuery(JSON.parse('{"__proto__":{"bad":1},"constructor":1,"prototype":2,"vendor":"Acme"}'));
    expect(result.query).toEqual({ vendor: "Acme" });
    expect(result.query["bad"]).toBeUndefined();
  });

  it("removes the confirmation and keeps the receipt when bookkeeping fails after commit", async () => {
    const controller = openController({
      confirm: async () => { throw new TalvyPostCommitError("rcpt_conf_1"); },
    });
    await expect(controller.confirmAction("conf_1")).rejects.toMatchObject({ committed: true });
    expect(controller.getSnapshot().card.pendingConfirmation).toBeUndefined();
    expect(controller.getSnapshot().error).toContain("rcpt_conf_1");
  });

  it("ignores an old confirmation after the host replaces the card", async () => {
    const controller = openController({ confirm: async () => unknown });
    const confirming = controller.confirmAction("conf_1");
    controller.setCard({ ...startingCard, entity: "receipts" });
    await confirming;
    expect(controller.getSnapshot()).toMatchObject({ busy: false, error: null, card: { entity: "receipts" } });
  });

  it("keeps an explicit replacement card when a previous request completes", async () => {
    const controller = openController({ query: async () => ({ card: startingCard, sqlQueries: 1 }) });
    const load = controller.patchQuery({});
    controller.setCard({ ...startingCard, entity: "receipts" });
    await load;
    expect(controller.getSnapshot().card.entity).toBe("receipts");
  });

  it("does not publish an older query error after a successful refresh", async () => {
    let fail = () => {};
    const controller = openController({
      query: ({ params }) => params?.["old"]
        ? new Promise((_, reject) => { fail = () => reject(new Error("old")); })
        : Promise.resolve({ card: startingCard, sqlQueries: 1 }),
    });
    const old = controller.patchQuery({ old: true });
    await controller.patchQuery({});
    fail();
    await expect(old).rejects.toThrow("old");
    expect(controller.getSnapshot().error).toBeNull();
  });

  it("keep the warning that nobody knows what happened when a filter answers later", async () => {
    let answerQuery = (): void => undefined;
    const controller = openController({
      query: () =>
        new Promise((resolve) => {
          answerQuery = () => resolve({ card: startingCard, sqlQueries: 1 });
        }),
      confirm: async () => unknown,
    });
    const filter = controller.patchQuery({ vendor: "Acme" });
    await controller.confirmAction("conf_1");
    expect(controller.getSnapshot().error).toContain("Nobody knows");
    answerQuery();
    await filter;

    expect(controller.getSnapshot().error).toContain("Nobody knows");
  });

  it("keep the warning that nobody knows what happened after a double click on Confirm", async () => {
    let calls = 0;
    const controller = openController({
      confirm: async () => {
        calls += 1;
        if (calls > 1) {
          await new Promise((done) => setTimeout(done, 5));
          throw new TalvyError("CONFIRMATION_CONSUMED", 'Confirmation "conf_1" has already been consumed');
        }
        return unknown;
      },
    });
    await Promise.allSettled([controller.confirmAction("conf_1"), controller.confirmAction("conf_1")]);
    expect(calls).toBe(1);

    expect(controller.getSnapshot().error).toContain("Nobody knows");
  });

  it("do not show rows from before an approval as the current ones", async () => {
    let answerQuery = (): void => undefined;
    const controller = openController({
      query: () =>
        new Promise((resolve) => {
          answerQuery = () => resolve({ card: startingCard, sqlQueries: 1 });
        }),
      confirm: async () => ({
        result: { status: "executed", done: true, receiptId: "r", entity: "invoices", action: "refund", ids: ["i1"] },
        card: { ...startingCard, rows: [{ id: "i1", vendor: "Acme", credits: 10 }] },
      }),
    });
    const filter = controller.patchQuery({});
    await controller.confirmAction("conf_1");
    answerQuery();
    await filter;

    expect(controller.getSnapshot().card.rows).toEqual([{ id: "i1", vendor: "Acme", credits: 10 }]);
  });

  it("show the answer to the last filter when an older one comes later", async () => {
    const answers: Array<() => void> = [];
    const controller = openController({
      query: ({ params }) =>
        new Promise((resolve) => {
          answers.push(() => resolve({ card: { ...startingCard, query: params ?? {} }, sqlQueries: 1 }));
        }),
    });
    const older = controller.patchQuery({ vendor: "Acme" });
    const newer = controller.patchQuery({ vendor: "Globex" });
    answers[1]?.();
    await newer;
    expect(controller.getSnapshot().busy).toBe(true);
    answers[0]?.();

    expect((await older).query).toEqual({ vendor: "Acme" });
    expect(controller.getSnapshot()).toMatchObject({ busy: false, card: { query: { vendor: "Globex" } } });
  });

  it("drop the warning when the person starts something new", async () => {
    const controller = openController({
      query: async () => ({ card: startingCard, sqlQueries: 1 }),
      confirm: async () => unknown,
    });
    await controller.confirmAction("conf_1");
    await controller.patchQuery({});

    expect(controller.getSnapshot().error).toBeNull();
  });
});
