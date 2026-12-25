import { afterEach, beforeEach, describe, expect, expectTypeOf, it, vi, type MockInstance } from "vitest";
import { z } from "zod";
import {
  STANDALONE_ENTITY,
  TalvyError,
  confirmedAction,
  createMemorySessionStore,
  createSourceEntity,
  createTalvyRuntime,
  defineAction,
  defineStandaloneAction,
  isTalvyError,
  type ActionRisk,
  type SessionStore,
  type TalvyContext,
} from "../src/index.js";

const ana: TalvyContext = { tenantId: "acme", userId: "ana", sessionId: "s1", roles: [] };

let logged: MockInstance<typeof console.error>;

beforeEach(() => {
  logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
});

afterEach(() => {
  logged.mockRestore();
});

/** An office whose cases live in another service, which `answer` stands for. */
function openOffice(risk: ActionRisk, store: SessionStore = createMemorySessionStore()) {
  const answer = vi.fn(async (_key: string): Promise<unknown> => ({ closed: true }));
  const openTransaction = vi.fn();
  const cases = createSourceEntity({
    name: "cases",
    schema: z.object({ id: z.string(), title: z.string() }),
    expose: ["id", "title"],
    source: {
      list: async () => [{ id: "c1", title: "Rent" }, { id: "c2", title: "Fine" }],
      runInTransaction: (run) => {
        openTransaction();
        return run(undefined);
      },
    },
    actions: {
      close: defineAction({
        execution: "external",
        risk,
        params: { note: z.string().optional() },
        authorize: () => true,
        execute: ({ idempotencyKey }) => answer(idempotencyKey),
      }),
    },
  });
  const runtime = createTalvyRuntime({
    entities: [cases],
    actions: {
      sendDigest: defineStandaloneAction({
        risk,
        params: {},
        authorize: () => true,
        execute: ({ idempotencyKey }) => answer(idempotencyKey),
      }),
    },
    store,
  });
  return { runtime, store, answer, openTransaction };
}

const TARGETS = [
  { label: "an entity action", entity: "cases", action: "close", input: { ids: ["c1"] }, ids: ["c1"] },
  { label: "a standalone action", entity: STANDALONE_ENTITY, action: "sendDigest", input: {}, ids: [] },
] as const;
type Target = (typeof TARGETS)[number];

async function stage({ runtime }: ReturnType<typeof openOffice>, { entity, action, input }: Target): Promise<string> {
  const staged = await runtime.executeAction(ana, entity, action, input);
  if (staged.status !== "awaiting_human_confirmation") {
    throw new Error(`Expected a confirmation but got ${staged.status}`);
  }
  return staged.confirmation.confirmationId;
}

const timeOut = async (): Promise<never> => {
  throw new Error("connect ETIMEDOUT cases.internal:443");
};

describe.each(TARGETS)("$label that another service executes", (target) => {
  const { entity, action, input, ids } = target;

  it("runs outside of a transaction, with its receipt as the idempotency key", async () => {
    const { runtime, store, answer, openTransaction } = openOffice("reversible");

    const first = await runtime.executeAction(ana, entity, action, input);
    const second = await runtime.executeAction(ana, entity, action, input);

    expect(first).toMatchObject({ status: "executed", ids, data: { closed: true } });
    const receipts = [first, second].map((result) => ("receiptId" in result ? result.receiptId : null));
    expect(answer.mock.calls).toEqual(receipts.map((receipt) => [receipt]));
    expect(new Set(receipts).size).toBe(2);
    const entries = await store.listLedgerEntries(ana, { kind: "mutation" });
    expect(entries.map(({ payload }) => payload)).toEqual([
      expect.objectContaining({ receiptId: receipts[0] }),
      expect.not.objectContaining({ outcome: expect.anything() }),
    ]);
    expect(openTransaction).not.toHaveBeenCalled();
  });

  it("reports an approved run whose outcome nobody knows, and never repeats it", async () => {
    const office = openOffice("irreversible");
    const { runtime, store, answer, openTransaction } = office;
    answer.mockImplementation(timeOut);
    const confirmationId = await stage(office, target);
    const { ref = "" } = await runtime.query(ana, "cases");

    const result = await runtime.confirmAction(ana, confirmationId);

    const [receiptId] = answer.mock.calls[0] ?? [];
    expect(result).toEqual({
      status: "outcome_unknown",
      done: false,
      receiptId,
      entity,
      action,
      ids,
      reason: expect.stringContaining(`Nobody knows whether "${action}" ran`),
    });
    expect(JSON.stringify(result)).not.toContain("cases.internal");
    expect(logged).toHaveBeenCalledWith(expect.objectContaining({ message: expect.stringContaining("ETIMEDOUT") }));

    const { recentMutations } = await runtime.ledger.getSnapshot(ana);
    expect(recentMutations).toEqual([
      { turn: 0, receiptId, entity, action, ids, total: null, actor: "human", outcome: "unknown" },
    ]);
    expect((await store.listRecentUiEvents(ana, 1))[0]).toMatchObject({
      eventType: "confirm",
      summary: { action, receiptId, confirmationId, outcome: "unknown" },
    });
    // The rows may have changed, so nobody should act on what was read before.
    expect(await store.getRef(ana, ref)).toMatchObject({ stale: true });

    await expect(runtime.confirmAction(ana, confirmationId)).rejects.toMatchObject({ code: "CONFIRMATION_CONSUMED" });
    expect(answer).toHaveBeenCalledTimes(1);
    expect(openTransaction).not.toHaveBeenCalled();
  });

  it("reports an unknown outcome to an agent that needed no approval", async () => {
    const { runtime, store, answer } = openOffice("reversible");
    answer.mockImplementation(timeOut);

    const result = await runtime.callTool(ana, "talvy_act", { entity, action, ...input });

    expect(result).toMatchObject({ status: "outcome_unknown", done: false });
    expect(await store.listLedgerEntries(ana, { kind: "mutation" })).toMatchObject([
      { payload: { actor: "agent", outcome: "unknown" } },
    ]);
    expect(await store.listRecentUiEvents(ana, 1)).toEqual([]);
  });

  it("passes on a refusal, which leaves nothing in the ledger", async () => {
    const office = openOffice("irreversible");
    const { runtime, store, answer } = office;
    const refusal = new TalvyError("CONFLICT", "The case is already closed");
    answer.mockRejectedValue(refusal);
    const confirmationId = await stage(office, target);

    await expect(runtime.confirmAction(ana, confirmationId)).rejects.toBe(refusal);

    expect(await store.listLedgerEntries(ana, { kind: "mutation" })).toEqual([]);
    await expect(runtime.confirmAction(ana, confirmationId)).rejects.toMatchObject({ code: "CONFIRMATION_CONSUMED" });
    expect(answer).toHaveBeenCalledTimes(1);
  });

  it("gives one confirmation one key, even if a store spends it twice", async () => {
    const strict = createMemorySessionStore();
    const careless: SessionStore = {
      ...strict,
      consumeConfirmation: async (key, confirmationId) => {
        const record = await strict.getConfirmation(key, confirmationId);
        return record === null ? { ok: false, reason: "not_found" } : { ok: true, record };
      },
    };
    const office = openOffice("irreversible", careless);
    const [one, other] = [await stage(office, target), await stage(office, target)];

    for (const confirmationId of [one, one, other]) {
      await office.runtime.confirmAction(ana, confirmationId);
    }

    const keys = office.answer.mock.calls.map(([key]) => key);
    expect(keys[0]).toBe(keys[1]);
    expect(keys[2]).not.toBe(keys[0]);
  });

  it("tells confirmedAction not to try again", async () => {
    const { runtime, answer } = openOffice("reversible");
    answer.mockImplementation(timeOut);
    const args = { entity, action, ...input };
    const runTurn = vi.fn(async () => ({
      text: "Done!",
      calls: [
        { toolName: "talvy_act", args, result: await runtime.callTool(ana, "talvy_act", args) },
        { toolName: "talvy_act", args, result: "Tool failed", isError: true },
      ],
    }));

    const { outcome } = await confirmedAction({
      expectedTools: ["talvy_act"],
      shouldRetryWhenZeroCalls: () => true,
      runTurn,
    });

    expect(outcome).toMatchObject({ kind: "outcome_unknown", receiptId: expect.stringMatching(/^rcpt_/) });
    expect(runTurn).toHaveBeenCalledTimes(1);
  });
});

describe("external actions of an entity", () => {
  it("check the row before they run, and find it with where", async () => {
    const { runtime, answer } = openOffice("reversible");
    const close = (input: Parameters<typeof runtime.executeAction>[3]) => runtime.executeAction(ana, "cases", "close", input);

    expect(await close({ where: { title: "Fine" }, expect: "unique" })).toMatchObject({ status: "executed", ids: ["c2"] });
    expect(await close({ where: { title: "Loan" }, expect: "unique" })).toMatchObject({ status: "no_match" });
    const missing: unknown = await close({ ids: ["c9"] }).catch((error: unknown) => error);
    expect(isTalvyError(missing) && missing.code).toBe("NOT_FOUND");
    const invalid: unknown = await close({ ids: ["c1"], params: { note: 1 } }).catch((error: unknown) => error);
    expect(isTalvyError(invalid) && invalid.code).toBe("INVALID_INPUT");
    expect(answer).toHaveBeenCalledTimes(1);
  });

  describe("over several rows", () => {
    /** Two cases that close with one request each. The service closes the first and refuses the second. */
    function openHalfway(allOrNothing?: boolean) {
      const closed: unknown[] = [];
      const store = createMemorySessionStore();
      const cases = createSourceEntity({
        name: "cases",
        schema: z.object({ id: z.string() }),
        expose: ["id"],
        source: { list: async () => [{ id: "c1" }, { id: "c2" }] },
        actions: {
          close: defineAction({
            execution: "external",
            ...(allOrNothing !== undefined ? { allOrNothing } : {}),
            risk: "reversible",
            params: {},
            authorize: () => true,
            execute: async ({ ids }) => {
              for (const id of ids) {
                if (id === "c2") {
                  throw new TalvyError("CONFLICT", "Case c2 is locked");
                }
                closed.push(id);
              }
            },
          }),
        },
      });
      const runtime = createTalvyRuntime({ entities: [cases], store });
      const close = (ids: readonly string[]) => runtime.executeAction(ana, "cases", "close", { ids });
      return { close, closed, store };
    }

    it("never say that nothing happened after a refusal in the middle", async () => {
      const { close, closed, store } = openHalfway();

      const result = await close(["c1", "c2"]);

      expect(closed).toEqual(["c1"]);
      expect(result).toMatchObject({
        status: "outcome_unknown",
        done: false,
        ids: ["c1", "c2"],
        reason:
          '"close" stopped before it finished, with "Case c2 is locked". Some of the 2 records may have changed already. Check them before you run it again.',
      });
      expect(await store.listLedgerEntries(ana, { kind: "mutation" })).toMatchObject([
        { payload: { ids: ["c1", "c2"], outcome: "unknown" } },
      ]);
    });

    it.each([
      ["one row", undefined, ["c2"]],
      ["a service that changes all or none", true, ["c1", "c2"]],
    ])("pass on a refusal of %s", async (_name, allOrNothing, ids) => {
      const { close, store } = openHalfway(allOrNothing);

      await expect(close(ids)).rejects.toMatchObject({ code: "CONFLICT", message: "Case c2 is locked" });

      expect(await store.listLedgerEntries(ana, { kind: "mutation" })).toEqual([]);
    });

    it("do not know the outcome of a timeout, even if the service changes all or none", async () => {
      const { runtime, answer } = openOffice("reversible");
      answer.mockImplementation(timeOut);

      expect(await runtime.executeAction(ana, "cases", "close", { ids: ["c1", "c2"] })).toMatchObject({
        status: "outcome_unknown",
        reason: expect.stringContaining('Nobody knows whether "close" ran'),
      });
    });
  });

  it("have no tx, which every other action has next to the key", () => {
    defineAction<{ note: z.ZodString }, Record<string, unknown>, TalvyContext, { txId: string }>({
      execution: "external",
      risk: "reversible",
      params: { note: z.string() },
      authorize: () => true,
      execute: async (input) => {
        expectTypeOf(input.params).toEqualTypeOf<{ note: string }>();
        expectTypeOf(input.idempotencyKey).toEqualTypeOf<string>();
        expectTypeOf(input).not.toHaveProperty("tx");
      },
    });
    defineAction<{ note: z.ZodString }, Record<string, unknown>, TalvyContext, { txId: string }>({
      risk: "reversible",
      params: { note: z.string() },
      authorize: () => true,
      execute: async (input) => {
        expectTypeOf(input.params).toEqualTypeOf<{ note: string }>();
        expectTypeOf(input.idempotencyKey).toEqualTypeOf<string>();
        expectTypeOf(input.tx).toEqualTypeOf<{ txId: string }>();
      },
    });
    defineAction({
      execution: "external",
      risk: "reversible",
      params: { note: z.string() },
      authorize: ({ params }) => params.note !== "",
      execute: async ({ ids, params }) => {
        expectTypeOf(ids).toEqualTypeOf<readonly (string | number)[]>();
        expectTypeOf(params).toEqualTypeOf<{ note: string }>();
      },
    });
  });

  it("gives a transaction the same receipt as its key", async () => {
    const keys: string[] = [];
    const cases = createSourceEntity({
      name: "cases",
      schema: z.object({ id: z.string() }),
      expose: ["id"],
      source: { list: async () => [{ id: "c1" }], runInTransaction: (run) => run(undefined) },
      actions: {
        archive: defineAction({
          risk: "irreversible",
          params: {},
          authorize: () => true,
          execute: async ({ idempotencyKey }) => void keys.push(idempotencyKey),
        }),
      },
    });
    const runtime = createTalvyRuntime({ entities: [cases], store: createMemorySessionStore() });
    const staged = await runtime.executeAction(ana, "cases", "archive", { ids: ["c1"] });
    if (staged.status !== "awaiting_human_confirmation") {
      throw new Error(`Expected a confirmation but got ${staged.status}`);
    }

    const result = await runtime.confirmAction(ana, staged.confirmation.confirmationId);

    expect(result).toMatchObject({ status: "executed", receiptId: keys[0] });
  });
});
