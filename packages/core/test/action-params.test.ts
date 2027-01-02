import { describe, expect, it } from "vitest";
import { z } from "zod";
import {
  STANDALONE_ENTITY,
  canonicalizeJson,
  createMemorySessionStore,
  createSourceEntity,
  createTalvyRuntime,
  defineAction,
  defineStandaloneAction,
  type ActionRisk,
} from "../src/index.js";
import { ana } from "./helpers/shop.js";

const euros = { cents: z.preprocess((value) => Number(value) * 100, z.number().int()) };

function openBank(risk: ActionRisk) {
  const paid: number[] = [];
  const pay = { risk, authorize: () => true, summarize: ({ params }: { params: { cents: number } }) => `Pay ${params.cents} cents` };
  const execute = async ({ params }: { params: { cents: number } }) => void paid.push(params.cents);
  const accounts = createSourceEntity({
    name: "accounts",
    schema: z.object({ id: z.string() }),
    expose: ["id"],
    source: { list: async () => [{ id: "a1" }] },
    actions: { pay: defineAction({ ...pay, params: euros, execute }) },
  });
  const runtime = createTalvyRuntime({
    entities: [accounts],
    actions: { donate: defineStandaloneAction({ ...pay, params: euros, execute }) },
    store: createMemorySessionStore(),
  });
  return { runtime, paid };
}

describe("a parameter that its schema converts", () => {
  it.each([
    ["reversible", "accounts", "pay"],
    ["irreversible", "accounts", "pay"],
    ["reversible", STANDALONE_ENTITY, "donate"],
    ["irreversible", STANDALONE_ENTITY, "donate"],
  ] as const)("reaches a %s action of %s converted once", async (risk, entity, action) => {
    const { runtime, paid } = openBank(risk);
    const target = entity === STANDALONE_ENTITY ? {} : { entity, ids: ["a1"] };

    const result = await runtime.callTool(ana, "talvy_act", { ...target, action, params: { cents: 5 } });
    if ("status" in result && result.status === "awaiting_human_confirmation") {
      expect(result.confirmation.summary).toBe("Pay 500 cents");
      await runtime.confirmAction(ana, result.confirmation.confirmationId);
    }

    expect(paid).toEqual([500]);
  });

  it("is still checked when an action hands its parameters on to another", async () => {
    const { runtime } = openBank("reversible");
    const outer = createTalvyRuntime({
      entities: [],
      actions: {
        relay: defineStandaloneAction({
          risk: "reversible",
          params: { cents: z.string() },
          authorize: () => true,
          execute: async ({ params }) => runtime.executeAction(ana, STANDALONE_ENTITY, "donate", { params }),
        }),
      },
      store: createMemorySessionStore(),
    });

    await expect(
      outer.executeAction(ana, STANDALONE_ENTITY, "relay", { params: { cents: "many" } }),
    ).rejects.toMatchObject({ code: "INVALID_INPUT" });
  });

  it("canonicalizes Date instances via toISOString matching JSON.stringify", () => {
    const valid = new Date("2026-05-01T12:34:56.789Z");
    expect(canonicalizeJson({ at: valid })).toBe(JSON.stringify({ at: valid }));
    expect(canonicalizeJson({ at: new Date(Number.NaN) })).toBe('{"at":null}');
  });

  it("confirms irreversible entity and standalone actions with Zod string-to-number and string-to-Date transforms", async () => {
    const seen: { stage: string; amount: unknown; dueAt: unknown; isDate: boolean }[] = [];
    const params = {
      amount: z.string().transform((v) => Number(v)),
      dueAt: z.string().transform((s) => new Date(s)),
    };

    const invoices = createSourceEntity({
      name: "invoices",
      schema: z.object({ id: z.string(), code: z.string() }),
      expose: ["id", "code"],
      source: { list: async () => [{ id: "inv1", code: "INV-1" }] },
      actions: {
        schedule: defineAction({
          risk: "irreversible",
          params,
          authorize: ({ params: p }) => {
            seen.push({ stage: "authorize", amount: p.amount, dueAt: p.dueAt, isDate: p.dueAt instanceof Date });
            return typeof p.amount === "number" && p.dueAt instanceof Date;
          },
          guard: ({ params: p }) => {
            seen.push({ stage: "guard", amount: p.amount, dueAt: p.dueAt, isDate: p.dueAt instanceof Date });
            return p.dueAt instanceof Date && p.amount === 42
              ? { ok: true }
              : { ok: false, reason: "Wrong transformed types" };
          },
          execute: async ({ params: p }) => {
            seen.push({ stage: "execute", amount: p.amount, dueAt: p.dueAt, isDate: p.dueAt instanceof Date });
            return { amount: p.amount, iso: p.dueAt.toISOString() };
          },
        }),
      },
    });

    const standaloneSeen: { amount: unknown; isDate: boolean }[] = [];
    const runtime = createTalvyRuntime({
      entities: [invoices],
      actions: {
        scheduleGlobal: defineStandaloneAction({
          risk: "irreversible",
          params,
          authorize: ({ params: p }) => typeof p.amount === "number" && p.dueAt instanceof Date,
          guard: ({ params: p }) => (p.dueAt instanceof Date ? { ok: true } : { ok: false, reason: "Not Date" }),
          execute: async ({ params: p }) => {
            standaloneSeen.push({ amount: p.amount, isDate: p.dueAt instanceof Date });
            return { ok: true };
          },
        }),
      },
      store: createMemorySessionStore(),
    });

    // Entity action via where + expect:"unique"
    const stagedEntity = await runtime.executeAction(ana, "invoices", "schedule", {
      where: { code: "INV-1" },
      expect: "unique",
      params: { amount: "42", dueAt: "2026-05-01T00:00:00.000Z" },
    });
    expect(stagedEntity.status).toBe("awaiting_human_confirmation");
    if (stagedEntity.status !== "awaiting_human_confirmation") throw new Error("Expected confirmation");

    seen.length = 0;
    const confirmedEntity = await runtime.confirmAction(ana, stagedEntity.confirmation.confirmationId);
    expect(confirmedEntity).toMatchObject({
      status: "executed",
      data: { amount: 42, iso: "2026-05-01T00:00:00.000Z" },
    });
    expect(seen.every((entry) => entry.amount === 42 && entry.isDate)).toBe(true);
    expect(seen.map((entry) => entry.stage)).toContain("execute");

    // Standalone action
    const stagedStandalone = await runtime.executeAction(ana, STANDALONE_ENTITY, "scheduleGlobal", {
      params: { amount: "42", dueAt: "2026-05-01T00:00:00.000Z" },
    });
    expect(stagedStandalone.status).toBe("awaiting_human_confirmation");
    if (stagedStandalone.status !== "awaiting_human_confirmation") throw new Error("Expected confirmation");

    const confirmedStandalone = await runtime.confirmAction(ana, stagedStandalone.confirmation.confirmationId);
    expect(confirmedStandalone).toMatchObject({ status: "executed", done: true });
    expect(standaloneSeen).toEqual([{ amount: 42, isDate: true }]);
  });
});
