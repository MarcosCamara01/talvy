import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from "vitest";
import { createTalvyFetchHandler } from "../src/http.js";
import { createMemorySessionStore, type SessionStore } from "../src/index.js";
import { ana, openShop, post, stage } from "./helpers/shop.js";

describe("an action that ran is reported as run", () => {
  let logged: MockInstance<typeof console.error>;
  beforeEach(() => {
    logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
  });
  afterEach(() => logged.mockRestore());

  it("when the card to show afterwards may not be read", async () => {
    const { runtime, refunds } = openShop({ authorizeRead: (ctx) => ctx.roles.includes("admin") });
    const handler = createTalvyFetchHandler({
      runtime,
      getContext: () => ana,
      afterActionCard: async (ctx, entity) => (await runtime.query(ctx, entity, {}, { recordUiEvent: false })).card,
    });
    const { confirmation } = await stage(runtime);

    const response = await handler(post("confirm", { confirmationId: confirmation.confirmationId }));

    expect(refunds).toEqual([500]);
    expect({ http: response.status, body: await response.json() }).toMatchObject({
      http: 200,
      body: { result: { status: "executed" } },
    });
    expect(logged).toHaveBeenCalled();
  });

  it("when its result holds a bigint", async () => {
    const { runtime, refunds } = openShop({ risk: "reversible", result: { id: 1n } });
    const handler = createTalvyFetchHandler({ runtime, getContext: () => ana });

    const response = await handler(post("action", { entity: "orders", action: "refund", ids: ["o1"], params: { cents: 5 } }));

    expect(refunds).toEqual([5]);
    expect({ http: response.status, body: await response.json() }).toMatchObject({
      http: 200,
      body: { result: { status: "executed", data: { id: "1" } } },
    });
  });

  it("when the live state fails and the result is not JSON", async () => {
    const cycle: Record<string, unknown> = {};
    cycle["self"] = cycle;
    const { runtime } = openShop({ risk: "reversible", result: cycle });
    const handler = createTalvyFetchHandler({
      runtime,
      getContext: () => ana,
      getLiveState: () => {
        throw new Error("The cart service is down");
      },
    });

    const response = await handler(post("action", { entity: "orders", action: "refund", ids: ["o1"], params: { cents: 5 } }));

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ result: expect.objectContaining({ status: "executed" }) });
    expect(logged).toHaveBeenCalledTimes(2);
  });

  it("when the ledger can't be written", async () => {
    const memory = createMemorySessionStore();
    const store: SessionStore = {
      ...memory,
      appendLedgerEntry: async (key, entry) => {
        if (entry.kind === "mutation") throw new Error("database is locked");
        return memory.appendLedgerEntry(key, entry);
      },
    };
    const { runtime, refunds } = openShop({ risk: "reversible", store });

    const outcome = await runtime
      .executeAction(ana, "orders", "refund", { ids: ["o1"], params: { cents: 5 } })
      .then(({ status }) => status, (error: unknown) => `threw ${String(error)}`);

    expect(refunds).toEqual([5]);
    expect(outcome).toBe("executed");
    expect(logged).toHaveBeenCalledOnce();
  });
});
