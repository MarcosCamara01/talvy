import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from "vitest";
import { createTalvyFetchHandler } from "../src/http.js";
import { createMemorySessionStore, TalvyPostCommitError, type SessionStore } from "../src/index.js";
import { ana, openShop, post } from "./helpers/shop.js";

describe("an action that ran is reported as run", () => {
  let logged: MockInstance<typeof console.error>;
  beforeEach(() => {
    logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
  });
  afterEach(() => logged.mockRestore());

  it("when the card to show afterwards may not be read", async () => {
    let canRead = true;
    const { runtime, refunds } = openShop({ risk: "reversible", authorizeRead: () => canRead });
    const handler = createTalvyFetchHandler({
      runtime,
      getContext: () => ana,
      afterActionCard: async (ctx, entity) => {
        canRead = false;
        return (await runtime.query(ctx, entity, {}, { recordUiEvent: false })).card;
      },
    });
    const response = await handler(post("action", { entity: "orders", action: "refund", ids: ["o1"], params: { cents: 500 } }));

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

    await expect(runtime.executeAction(ana, "orders", "refund", { ids: ["o1"], params: { cents: 5 } }))
      .rejects.toMatchObject({ committed: true, receiptId: expect.stringMatching(/^rcpt_/), message: expect.stringContaining("Do not retry") });
    expect(refunds).toEqual([5]);
  });
});

it("marks a committed failure in HTTP without exposing the cause", async () => {
  const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
  try {
    const store = createMemorySessionStore();
    vi.spyOn(store, "invalidateRefs").mockRejectedValue(new Error("private diagnostic"));
    const { runtime, refunds } = openShop({ risk: "reversible", store });
    const handler = createTalvyFetchHandler({ runtime, getContext: () => ana });
    const response = await handler(post("action", { entity: "orders", action: "refund", ids: ["o1"], params: { cents: 5 } }));
    const body: unknown = await response.json();
    expect(body).toMatchObject({ error: { committed: true, receiptId: expect.stringMatching(/^rcpt_/) } });
    expect(JSON.stringify(body)).not.toContain("private diagnostic");
    expect(refunds).toEqual([5]);
  } finally {
    logged.mockRestore();
  }
});

it("serializes the committed receipt without diagnostics in both JSON formats", () => {
  const error = new TalvyPostCommitError("rcpt_test", new Error("private diagnostic"));
  for (const payload of [error, error.toPublicJson().error]) {
    const json = JSON.stringify(payload);
    expect(JSON.parse(json)).toMatchObject({ committed: true, receiptId: "rcpt_test" });
    expect(json).not.toMatch(/private diagnostic|stack|cause/);
  }
});
