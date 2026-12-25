import { describe, expect, it } from "vitest";
import { z } from "zod";
import {
  STANDALONE_ENTITY,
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
});
