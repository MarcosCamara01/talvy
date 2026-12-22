import { describe, expect, it } from "vitest";
import { z } from "zod";
import {
  TalvyError,
  createTalvyRuntime,
  defineAction,
  defineEntity,
  isTalvyError,
  type TalvyContext,
} from "../src/index.js";
import { createInMemoryTestStore } from "./helpers/in-memory-store.js";

const ctx: TalvyContext = {
  tenantId: "tenant_a",
  userId: "user_1",
  sessionId: "sess_1",
  roles: ["admin"],
};

describe("TalvyError actionable hints", () => {
  it("serializes optional hint in toPublicJson() and toJSON()", () => {
    const withHint = new TalvyError("INVALID_INPUT", "Unknown filter", {
      hint: "Valid filters: category, priceCents_lte.",
      details: { field: "bad" },
    });

    expect(withHint.hint).toBe("Valid filters: category, priceCents_lte.");
    expect(withHint.toPublicJson()).toEqual({
      error: {
        code: "INVALID_INPUT",
        message: "Unknown filter",
        hint: "Valid filters: category, priceCents_lte.",
      },
    });
    expect(withHint.toJSON()).toEqual({
      name: "TalvyError",
      code: "INVALID_INPUT",
      message: "Unknown filter",
      httpStatus: 400,
      hint: "Valid filters: category, priceCents_lte.",
      details: { field: "bad" },
    });

    const withoutHint = new TalvyError("NOT_FOUND", "Missing record");
    expect(withoutHint.toPublicJson()).toEqual({
      error: {
        code: "NOT_FOUND",
        message: "Missing record",
      },
    });
    expect("hint" in withoutHint.toPublicJson().error).toBe(false);
  });

  it("attaches recovery hints on unknown filter, stale ref, and consumed confirmation errors", async () => {
    let clock = 1_700_000_000_000;
    const store = createInMemoryTestStore({ now: () => clock });
    const items = defineEntity({
      name: "items",
      schema: z.object({
        id: z.number().int(),
        name: z.string(),
        price: z.number(),
      }),
      expose: ["id", "name", "price"],
      adapter: {
        async select() {
          return {
            rows: [{ id: 1, name: "Item A", price: 10 }],
            ids: [1],
            total: 1,
            sqlQueries: 1,
          };
        },
        async loadByIds() {
          return [{ id: 1, name: "Item A", price: 10 }];
        },
        async transaction(fn) {
          return fn({});
        },
      },
      actions: {
        remove: defineAction({
          risk: "irreversible",
          params: { reason: z.string().min(1) },
          authorize: () => true,
          execute: async () => ({ removed: true }),
        }),
      },
    });

    const runtime = createTalvyRuntime({
      entities: [items],
      store,
      now: () => clock,
    });

    try {
      await runtime.query(ctx, "items", { nonexistentFilter: "x" });
      expect.unreachable("Expected invalid filter error");
    } catch (error) {
      expect(isTalvyError(error)).toBe(true);
      if (isTalvyError(error)) {
        expect(error.code).toBe("INVALID_INPUT");
        expect(error.hint).toContain("Valid filters:");
        expect(error.toPublicJson().error.hint).toBeDefined();
      }
    }

    const q = await runtime.query(ctx, "items", {});
    const ref = q.card.ref;
    expect(ref).toBeDefined();

    // Advance past ref TTL
    clock += 1000 * 60 * 60 * 24;
    try {
      await runtime.executeAction(ctx, "items", "remove", {
        ref: ref ?? "",
        params: { reason: "old" },
      });
      expect.unreachable("Expected stale ref error");
    } catch (error) {
      expect(isTalvyError(error)).toBe(true);
      if (isTalvyError(error)) {
        expect(error.code).toBe("STALE_REF");
        expect(error.hint).toContain("items_select");
      }
    }

    const staged = await runtime.executeAction(ctx, "items", "remove", {
      ids: [1],
      params: { reason: "cleanup" },
    });
    expect(staged.status).toBe("awaiting_human_confirmation");
    if (staged.status !== "awaiting_human_confirmation") {
      throw new Error("Expected confirmation");
    }

    await runtime.confirmAction(ctx, staged.confirmation.confirmationId);

    try {
      await runtime.confirmAction(ctx, staged.confirmation.confirmationId);
      expect.unreachable("Expected confirmation consumed error");
    } catch (error) {
      expect(isTalvyError(error)).toBe(true);
      if (isTalvyError(error)) {
        expect(error.code).toBe("CONFIRMATION_CONSUMED");
        expect(error.hint).toContain("single-use");
      }
    }
  });
});
