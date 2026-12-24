import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import {
  STANDALONE_ENTITY,
  confirmedAction,
  createDiscoveryManifest,
  createSourceEntity,
  createTalvyRuntime,
  defineAction,
  defineStandaloneAction,
  isTalvyError,
  type TalvyContext,
  type TalvyRuntimeConfig,
  type TalvyToolMode,
} from "../src/index.js";
import { createInMemoryTestStore } from "./helpers/in-memory-store.js";

const admin: TalvyContext = { tenantId: "acme", userId: "u1", sessionId: "s1", roles: ["admin"] };
const guest: TalvyContext = { ...admin, userId: "u2", sessionId: "s2", roles: [] };

function openApp(overrides: Partial<TalvyRuntimeConfig> = {}) {
  const ran: unknown[] = [];
  const state = { mailIsUp: true };
  const store = createInMemoryTestStore();

  const invoices = createSourceEntity({
    name: "invoices",
    schema: z.object({ id: z.string(), status: z.string() }),
    expose: ["id", "status"],
    source: { list: async () => [{ id: "a1", status: "open" }] },
    actions: {
      markPaid: defineAction({ risk: "reversible", params: {}, authorize: () => true, execute: async () => undefined }),
    },
  });

  const runtime = createTalvyRuntime({
    entities: [invoices],
    actions: {
      sendDigest: defineStandaloneAction({
        risk: "reversible",
        description: "Emails the monthly digest",
        params: { month: z.string().regex(/^\d{4}-\d{2}$/) },
        authorize: ({ ctx }) => ctx.roles.includes("admin"),
        guard: () => (state.mailIsUp ? { ok: true } : { ok: false, reason: "The mail service is down" }),
        execute: async ({ ctx, params }) => {
          ran.push({ digest: params.month, by: ctx.userId });
          return { recipients: 12 };
        },
      }),
      closeYear: defineStandaloneAction({
        risk: "irreversible",
        params: { year: z.number().int() },
        authorize: async ({ ctx }) => ctx.roles.includes("admin"),
        guard: () => (state.mailIsUp ? { ok: true } : { ok: false, reason: "The mail service is down" }),
        summarize: ({ params }) => `Close the books of ${params.year}`,
        execute: async ({ params }) => {
          ran.push({ closed: params.year });
        },
      }),
    },
    store,
    ...overrides,
  });
  return { runtime, store, ran, state };
}

async function errorOf(run: Promise<unknown>) {
  const error: unknown = await run.then(
    () => undefined,
    (cause: unknown) => cause,
  );
  if (!isTalvyError(error)) {
    throw new Error("Expected a TalvyError", { cause: error });
  }
  return error;
}

async function stageCloseYear(app: ReturnType<typeof openApp>) {
  const staged = await app.runtime.callTool(admin, "talvy_act", { action: "closeYear", params: { year: 2025 } });
  if (!("status" in staged) || staged.status !== "awaiting_human_confirmation") {
    throw new Error("Expected a confirmation");
  }
  return staged.confirmation;
}

describe("standalone actions", () => {
  it.each<TalvyToolMode>(["compact", "entity"])("run through talvy_act in %s mode", async (toolMode) => {
    const { runtime, ran } = openApp({ toolMode });

    const result = await runtime.callTool(admin, "talvy_act", { action: "sendDigest", params: { month: "2026-03" } });

    expect(result).toEqual({
      status: "executed",
      done: true,
      receiptId: expect.stringMatching(/^rcpt_/),
      entity: STANDALONE_ENTITY,
      action: "sendDigest",
      ids: [],
      data: { recipients: 12 },
    });
    expect(ran).toEqual([{ digest: "2026-03", by: "u1" }]);
  });

  it("describe themselves to the model next to the actions of entities", () => {
    const { runtime } = openApp();
    const act = runtime.getToolDescriptors().find(({ name }) => name === "talvy_act");

    expect(act?.description).toContain("- invoices: markPaid");
    expect(act?.description).toContain("- sendDigest(month:str): Emails the monthly digest");
    expect(act?.description).toContain("- closeYear(year:int");
    expect(act?.description).toContain("[confirm]");
    expect(act?.jsonSchema["required"]).toEqual(["action"]);
  });

  it("accept the entity that their own results name", async () => {
    const { runtime, ran } = openApp();

    await runtime.callTool(admin, "talvy_act", { entity: STANDALONE_ENTITY, action: "sendDigest", params: { month: "2026-03" } });

    expect(ran).toHaveLength(1);
  });

  it("need no entity in the runtime", async () => {
    const { runtime, ran } = openApp({ entities: [] });

    expect(runtime.getToolDescriptors().map(({ name }) => name)).toEqual(["talvy_act"]);
    await runtime.callTool(admin, "talvy_act", { action: "sendDigest", params: { month: "2026-03" } });
    expect(ran).toHaveLength(1);
  });

  it("stay out of a tool set that lists only entities", () => {
    const { runtime } = openApp();
    const describeAct = (entities: readonly string[]) =>
      runtime.getToolDescriptors({ entities }).find(({ name }) => name === "talvy_act")?.description ?? "";

    expect(describeAct(["invoices"])).not.toContain("sendDigest");
    expect(describeAct(["invoices", STANDALONE_ENTITY])).toContain("sendDigest");
    expect(describeAct([STANDALONE_ENTITY])).not.toContain("markPaid");
  });

  it.each([
    ["an unknown name", { action: "sendDigset" }, "Actions without an entity: sendDigest, closeYear."],
    ["the action of an entity", { action: "markPaid", ids: ["a1"] }, "Set entity to run it: invoices."],
  ])("explain %s", async (_case, args, hint) => {
    const error = await errorOf(openApp().runtime.callTool(admin, "talvy_act", args));

    expect(error.code).toBe("INVALID_INPUT");
    expect(error.hint).toBe(hint);
  });

  it.each([
    ["ids", { ids: ["a1"] }],
    ["ref", { ref: "r1" }],
    ["where", { where: { id: "a1" }, expect: "unique" }],
  ])("refuse %s, because they act on no records", async (_case, target) => {
    const { runtime, ran } = openApp();

    const error = await errorOf(runtime.callTool(admin, "talvy_act", { action: "sendDigest", params: { month: "2026-03" }, ...target }));

    expect(error.message).toContain('takes only "params"');
    expect(ran).toEqual([]);
  });

  it("validate params, authorize and guard before they run", async () => {
    const { runtime, ran, state } = openApp();
    const run = (ctx: TalvyContext, month: string) =>
      runtime.executeAction(ctx, STANDALONE_ENTITY, "sendDigest", { params: { month } });

    expect((await errorOf(run(admin, "March"))).code).toBe("INVALID_INPUT");
    expect((await errorOf(run(guest, "2026-03"))).code).toBe("FORBIDDEN");
    state.mailIsUp = false;
    expect(await run(admin, "2026-03")).toMatchObject({ status: "guard_rejected", reason: "The mail service is down" });
    expect(ran).toEqual([]);
  });

  it("record who ran them, and outdate every earlier selection", async () => {
    const { runtime, store } = openApp();
    const { ref } = await runtime.query(admin, "invoices");

    await runtime.executeAction(admin, STANDALONE_ENTITY, "sendDigest", { params: { month: "2026-03" } }, { actor: "human" });

    const [mutation] = await store.listLedgerEntries(admin, { kind: "mutation" });
    expect(mutation?.payload).toMatchObject({ entity: STANDALONE_ENTITY, action: "sendDigest", ids: [], actor: "human" });
    const [event] = await store.listRecentUiEvents(admin, 1);
    expect(event).toMatchObject({ entity: STANDALONE_ENTITY, eventType: "action" });
    expect((await errorOf(runtime.executeAction(admin, "invoices", "markPaid", { ref: ref ?? "" }))).code).toBe("STALE_REF");
  });

  it("give confirmedAction a receipt to verify", async () => {
    const { runtime } = openApp();
    const args = { action: "sendDigest", params: { month: "2026-03" } };

    const { outcome } = await confirmedAction({
      expectedTools: ["talvy_act"],
      shouldRetryWhenZeroCalls: () => false,
      runTurn: async () => ({
        text: "Sent",
        calls: [{ toolName: "talvy_act", args, result: await runtime.callTool(admin, "talvy_act", args) }],
      }),
    });

    expect(outcome).toMatchObject({ kind: "confirmed", receipt: { entity: STANDALONE_ENTITY, action: "sendDigest" } });
  });

  it("reject names that a tool could not carry", () => {
    const action = defineStandaloneAction({ risk: "reversible", params: {}, authorize: () => true, execute: vi.fn() });

    expect(() => createTalvyRuntime({ entities: [], actions: { "send digest": action }, store: createInMemoryTestStore() })).toThrow(
      "send digest",
    );
  });
});

describe("irreversible standalone actions", () => {
  it("wait for a person, and run once", async () => {
    const app = openApp();
    const confirmation = await stageCloseYear(app);

    expect(confirmation).toMatchObject({ entity: STANDALONE_ENTITY, action: "closeYear", ids: [], summary: "Close the books of 2025" });
    expect(app.ran).toEqual([]);

    const answers = await Promise.allSettled([
      app.runtime.confirmAction(admin, confirmation.confirmationId),
      app.runtime.confirmAction(admin, confirmation.confirmationId),
    ]);

    expect(answers.map(({ status }) => status).sort()).toEqual(["fulfilled", "rejected"]);
    expect(app.ran).toEqual([{ closed: 2025 }]);
    expect((await errorOf(app.runtime.confirmAction(admin, confirmation.confirmationId))).code).toBe("CONFIRMATION_CONSUMED");
  });

  it("check authorize and guard again, and keep the confirmation when they say no", async () => {
    const app = openApp();
    const { confirmationId } = await stageCloseYear(app);

    expect((await errorOf(app.runtime.confirmAction({ ...admin, roles: [] }, confirmationId))).code).toBe("FORBIDDEN");
    app.state.mailIsUp = false;
    expect(await app.runtime.confirmAction(admin, confirmationId)).toMatchObject({ status: "guard_rejected" });
    expect(app.ran).toEqual([]);

    app.state.mailIsUp = true;
    expect(await app.runtime.confirmAction(admin, confirmationId)).toMatchObject({ status: "executed" });
  });

  it("reject a confirmation of another session or with altered content", async () => {
    const app = openApp();
    const { confirmationId } = await stageCloseYear(app);

    expect((await errorOf(app.runtime.confirmAction(guest, confirmationId))).code).toBe("NOT_FOUND");
    app.store.tamperConfirmationHash(admin, confirmationId, "forged");
    expect((await errorOf(app.runtime.confirmAction(admin, confirmationId))).code).toBe("CONFIRMATION_INVALID");
    expect(app.ran).toEqual([]);
  });
});

describe("standalone actions in the discovery manifest", () => {
  it("are listed apart from the entities", () => {
    const manifest = createDiscoveryManifest(openApp().runtime, { name: "Books" });

    expect(manifest.actions).toMatchObject([
      { name: "sendDigest", risk: "reversible", description: "Emails the monthly digest", paramsSchema: { required: ["month"] } },
      { name: "closeYear", risk: "irreversible" },
    ]);
    expect(manifest.capabilities.twoTierConfirmation).toBe(true);
  });

  it("can be left out, and leave no empty list behind", () => {
    const { runtime } = openApp();

    const manifest = createDiscoveryManifest(runtime, {
      name: "Books",
      includeAction: (entityName) => entityName !== STANDALONE_ENTITY,
    });

    expect(manifest).not.toHaveProperty("actions");
    expect(manifest.capabilities.twoTierConfirmation).toBe(false);
  });
});
