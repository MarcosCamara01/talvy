import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import {
  TalvyError,
  createTalvyRuntime,
  defineAction,
  defineEntity,
  isTalvyError,
  verifyTurnReceipts,
  type EntityAdapter,
  type TalvyContext,
} from "../src/index.js";
import { createInMemoryTestStore } from "./helpers/in-memory-store.js";

const productSchema = z.object({
  id: z.number().int(),
  name: z.string(),
  category: z.enum(["hardware", "accessories"]),
  price: z.number(),
  stock: z.number().int(),
  costPrice: z.number(),
  internalNotes: z.string(),
});

interface StoredProduct {
  id: number;
  name: string;
  category: "hardware" | "accessories";
  price: number;
  stock: number;
  costPrice: number;
  internalNotes: string;
}

const buyerCtx: TalvyContext = {
  tenantId: "tenant_acme",
  userId: "user_buyer",
  sessionId: "sess_1",
  roles: ["buyer"],
};

const guestCtx: TalvyContext = {
  tenantId: "tenant_acme",
  userId: "user_guest",
  sessionId: "sess_2",
  roles: ["guest"],
};

function toRowRecord(product: StoredProduct): Record<string, unknown> {
  return {
    id: product.id,
    name: product.name,
    category: product.category,
    price: product.price,
    stock: product.stock,
    costPrice: product.costPrice,
    internalNotes: product.internalNotes,
  };
}

function createFixture(options?: {
  now?: () => number;
  refTtlMs?: number;
  confirmationTtlMs?: number;
}) {
  const rows: StoredProduct[] = [
    {
      id: 1,
      name: "Mechanical Keyboard",
      category: "hardware",
      price: 120,
      stock: 5,
      costPrice: 55,
      internalNotes: "Secret supplier margin 54%",
    },
    {
      id: 2,
      name: "USB-C Cable",
      category: "accessories",
      price: 15,
      stock: 0,
      costPrice: 3,
      internalNotes: "Backordered from Shenzhen",
    },
    {
      id: 3,
      name: "Ergonomic Mouse",
      category: "hardware",
      price: 85,
      stock: 10,
      costPrice: 30,
      internalNotes: "High margin SKU",
    },
  ];

  const cartItems: { productId: number; quantity: number }[] = [];
  const orders: { orderId: string; ids: readonly (string | number)[]; note: string }[] = [];
  const checkoutExecuteSpy = vi.fn(
    async ({
      ids,
      params,
    }: {
      readonly ids: readonly (string | number)[];
      readonly params: { readonly note?: string };
    }) => {
      const order = {
        orderId: `ord_${orders.length + 1}`,
        ids: [...ids],
        note: params.note ?? "",
      };
      orders.push(order);
      return order;
    },
  );

  const productAdapter: EntityAdapter<Record<string, unknown>, { txId: string }> = {
    async select({ filters, limit }) {
      let matched = rows.map(toRowRecord);
      const category = filters["category"];
      if (typeof category === "string") {
        matched = matched.filter((row) => row["category"] === category);
      }
      const priceLte = filters["price_lte"];
      if (typeof priceLte === "number") {
        matched = matched.filter(
          (row) => typeof row["price"] === "number" && row["price"] <= priceLte,
        );
      }
      const sliced = matched.slice(0, limit);
      const ids = sliced
        .map((row) => row["id"])
        .filter((id): id is number => typeof id === "number");
      return {
        rows: sliced,
        ids,
        total: sliced.length,
        sqlQueries: 1,
      };
    },
    async loadByIds({ ids }) {
      const idSet = new Set(ids);
      return rows.filter((row) => idSet.has(row.id)).map(toRowRecord);
    },
    async transaction(fn) {
      return fn({ txId: "tx_mock" });
    },
  };

  const products = defineEntity({
    name: "products",
    description: "Catalog products",
    schema: productSchema,
    expose: ["id", "name", "category", "price", "stock"],
    adapter: productAdapter,
    authorizeRead: (ctx) => ctx.roles.includes("buyer") || ctx.roles.includes("admin"),
    compactPreview: (row) => ({ id: row["id"], name: row["name"], price: row["price"] }),
    actions: {
      add_to_cart: defineAction({
        risk: "reversible",
        description: "Add products to cart",
        params: {
          quantity: z.number().int().min(1).default(1),
        },
        authorize: ({ ctx }) => ctx.roles.includes("buyer"),
        guard: ({ rows: targetRows, params }) => {
          for (const row of targetRows) {
            const stock = row["stock"];
            if (typeof stock !== "number" || stock < params.quantity) {
              return { ok: false, reason: `Insufficient stock for ${String(row["name"])}` };
            }
          }
          return { ok: true };
        },
        execute: async ({ ids, params }) => {
          for (const id of ids) {
            if (typeof id === "number") {
              cartItems.push({ productId: id, quantity: params.quantity });
            }
          }
          return { added: ids.length, quantity: params.quantity };
        },
      }),
      checkout: defineAction({
        risk: "irreversible",
        description: "Place a binding purchase order",
        params: {
          note: z.string().max(100).exactOptional(),
        },
        authorize: ({ ctx }) => ctx.roles.includes("buyer"),
        guard: ({ rows: targetRows }) => {
          for (const row of targetRows) {
            if (typeof row["stock"] !== "number" || row["stock"] <= 0) {
              return { ok: false, reason: `Product ${String(row["name"])} is out of stock` };
            }
          }
          return { ok: true };
        },
        summarize: ({ rows: targetRows }) =>
          `Place order for ${targetRows.length} product(s): ${targetRows
            .map((row) => String(row["name"]))
            .join(", ")}`,
        execute: async ({ ids, params }) => checkoutExecuteSpy({ ids, params }),
      }),
    },
  });

  const secondaryEntity = defineEntity({
    name: "warehouses",
    schema: z.object({ id: z.number().int(), label: z.string() }),
    expose: ["id", "label"],
    adapter: {
      async select() {
        return {
          rows: [{ id: 99, label: "Main Hub" }],
          ids: [99],
          total: 1,
          sqlQueries: 1,
        };
      },
      async loadByIds({ ids }) {
        return ids.includes(99) ? [{ id: 99, label: "Main Hub" }] : [];
      },
      async transaction(fn) {
        return fn({ txId: "tx_wh" });
      },
    },
    actions: {
      ping: {
        risk: "reversible",
        authorize: () => true,
        execute: async () => ({ pong: true }),
      },
    },
  });

  const store = createInMemoryTestStore(
    options?.now !== undefined ? { now: options.now } : undefined,
  );
  const runtime = createTalvyRuntime({
    entities: [products, secondaryEntity],
    store,
    ...(options?.refTtlMs !== undefined ? { refTtlMs: options.refTtlMs } : {}),
    ...(options?.confirmationTtlMs !== undefined
      ? { confirmationTtlMs: options.confirmationTtlMs }
      : {}),
    ...(options?.now !== undefined ? { now: options.now } : {}),
  });

  return { runtime, store, rows, cartItems, orders, checkoutExecuteSpy };
}

async function expectTalvyErrorCode(
  promise: Promise<unknown>,
  expectedCode: TalvyError["code"],
): Promise<TalvyError> {
  try {
    await promise;
  } catch (err) {
    expect(isTalvyError(err)).toBe(true);
    if (isTalvyError(err)) {
      expect(err.code).toBe(expectedCode);
      return err;
    }
  }
  throw new Error(`Expected TalvyError(${expectedCode}) but promise resolved`);
}

describe("createTalvyRuntime query and exposure whitelist", () => {
  it("strips unexposed columns via parseRow and enforces authorizeRead", async () => {
    const { runtime, store } = createFixture();

    await expectTalvyErrorCode(runtime.query(guestCtx, "products", {}), "FORBIDDEN");

    const result = await runtime.query(
      buyerCtx,
      "products",
      { category: "hardware" },
      { actor: "human" },
    );

    expect(result.sqlQueries).toBe(1);
    expect(result.ref).toBeDefined();
    expect(result.card.count).toBe(2);
    expect(result.card.ids).toEqual([1, 3]);
    expect(result.preview).toEqual([
      { id: 1, name: "Mechanical Keyboard", price: 120 },
      { id: 3, name: "Ergonomic Mouse", price: 85 },
    ]);

    for (const row of result.card.rows) {
      expect(row).not.toHaveProperty("costPrice");
      expect(row).not.toHaveProperty("internalNotes");
    }

    const uiEvents = await store.listRecentUiEvents(buyerCtx, 10);
    expect(uiEvents).toHaveLength(1);
    expect(uiEvents[0]?.eventType).toBe("query");

    const selections = await store.listLedgerEntries(buyerCtx, { kind: "selection" });
    expect(selections).toHaveLength(1);
  });
});

describe("createTalvyRuntime reversible actions, refs, guards, and auth", () => {
  it("resolves selection refs, executes reversible actions, and invalidates stale refs afterwards", async () => {
    const { runtime, cartItems } = createFixture();

    const queryResult = await runtime.query(buyerCtx, "products", { category: "hardware" });
    expect(queryResult.ref).toBeDefined();
    const ref = queryResult.ref ?? "";

    const actionResult = await runtime.executeAction(
      buyerCtx,
      "products",
      "add_to_cart",
      { ref, params: { quantity: 2 } },
      { actor: "agent" },
    );

    expect(actionResult.status).toBe("executed");
    if (actionResult.status === "executed") {
      expect(actionResult.done).toBe(true);
      expect(actionResult.ids).toEqual([1, 3]);
      expect(actionResult.receiptId).toMatch(/^rcpt_/);
    }
    expect(cartItems).toEqual([
      { productId: 1, quantity: 2 },
      { productId: 3, quantity: 2 },
    ]);

    // Ref was invalidated by the mutation; reusing it must fail with STALE_REF.
    await expectTalvyErrorCode(
      runtime.executeAction(buyerCtx, "products", "add_to_cart", { ref }),
      "STALE_REF",
    );
  });

  it("rejects unknown refs, wrong-entity refs, expired refs, duplicate IDs, guard failures, and unauthorized callers", async () => {
    let clock = 1_700_000_000_000;
    const { runtime } = createFixture({
      now: () => clock,
      refTtlMs: 5_000,
    });

    await expectTalvyErrorCode(
      runtime.executeAction(buyerCtx, "products", "add_to_cart", { ref: "ref_missing" }),
      "UNKNOWN_REF",
    );

    const warehouseQuery = await runtime.query(buyerCtx, "warehouses", {});
    await expectTalvyErrorCode(
      runtime.executeAction(buyerCtx, "products", "add_to_cart", {
        ref: warehouseQuery.ref ?? "",
      }),
      "UNKNOWN_REF",
    );

    const productQuery = await runtime.query(buyerCtx, "products", { category: "hardware" });
    clock += 6_000;
    await expectTalvyErrorCode(
      runtime.executeAction(buyerCtx, "products", "add_to_cart", {
        ref: productQuery.ref ?? "",
      }),
      "STALE_REF",
    );

    await expectTalvyErrorCode(
      runtime.executeAction(buyerCtx, "products", "add_to_cart", { ids: [1, 1] }),
      "INVALID_INPUT",
    );

    await expectTalvyErrorCode(
      runtime.executeAction(guestCtx, "products", "add_to_cart", { ids: [1] }),
      "FORBIDDEN",
    );

    const guardRejected = await runtime.executeAction(buyerCtx, "products", "add_to_cart", {
      ids: [2],
      params: { quantity: 1 },
    });
    expect(guardRejected).toEqual({
      status: "guard_rejected",
      done: false,
      reason: "Insufficient stock for USB-C Cable",
      total: null,
    });
  });
});

describe("createTalvyRuntime two-tier irreversible confirmation and security", () => {
  it("stages irreversible actions for agent and executes only when human calls confirmAction", async () => {
    let clock = 1_700_000_000_000;
    const { runtime, store, orders, checkoutExecuteSpy } = createFixture({
      now: () => clock,
      confirmationTtlMs: 60_000,
    });

    const staged = await runtime.executeAction(
      buyerCtx,
      "products",
      "checkout",
      { ids: [1, 3], params: { note: "Leave at reception" } },
      { actor: "agent" },
    );

    expect(staged.status).toBe("awaiting_human_confirmation");
    expect(checkoutExecuteSpy).not.toHaveBeenCalled();
    expect(orders).toHaveLength(0);

    if (staged.status !== "awaiting_human_confirmation") {
      throw new Error("Expected awaiting_human_confirmation");
    }
    expect(staged.confirmation.summary).toContain("Mechanical Keyboard");
    expect(staged.card?.pendingConfirmation?.confirmationId).toBe(
      staged.confirmation.confirmationId,
    );

    const confirmed = await runtime.confirmAction(buyerCtx, staged.confirmation.confirmationId);
    expect(confirmed.status).toBe("executed");
    if (confirmed.status === "executed") {
      expect(confirmed.done).toBe(true);
      expect(confirmed.ids).toEqual([1, 3]);
    }
    expect(checkoutExecuteSpy).toHaveBeenCalledTimes(1);
    expect(orders).toHaveLength(1);

    const mutations = await store.listLedgerEntries(buyerCtx, { kind: "mutation" });
    expect(mutations).toHaveLength(1);
    expect(mutations[0]?.kind === "mutation" && mutations[0].payload.actor).toBe("human");

    const uiEvents = await store.listRecentUiEvents(buyerCtx, 10);
    expect(uiEvents.some((event) => event.eventType === "confirm")).toBe(true);

    // Replay attack must fail with CONFIRMATION_CONSUMED.
    await expectTalvyErrorCode(
      runtime.confirmAction(buyerCtx, staged.confirmation.confirmationId),
      "CONFIRMATION_CONSUMED",
    );
    expect(checkoutExecuteSpy).toHaveBeenCalledTimes(1);
  });

  it("rejects expired confirmations, tampered payload hashes, and cross-session confirmations", async () => {
    let clock = 1_700_000_000_000;
    const { runtime, store, checkoutExecuteSpy } = createFixture({
      now: () => clock,
      confirmationTtlMs: 30_000,
    });

    // Expiry check
    const expiring = await runtime.executeAction(
      buyerCtx,
      "products",
      "checkout",
      { ids: [1] },
      { actor: "agent" },
    );
    if (expiring.status !== "awaiting_human_confirmation") {
      throw new Error("Expected staged confirmation");
    }
    clock += 31_000;
    await expectTalvyErrorCode(
      runtime.confirmAction(buyerCtx, expiring.confirmation.confirmationId),
      "CONFIRMATION_EXPIRED",
    );

    // Cross-session isolation checks (tenantId, userId, sessionId)
    const isolated = await runtime.executeAction(
      buyerCtx,
      "products",
      "checkout",
      { ids: [1] },
      { actor: "agent" },
    );
    if (isolated.status !== "awaiting_human_confirmation") {
      throw new Error("Expected staged confirmation");
    }
    const confId = isolated.confirmation.confirmationId;

    await expectTalvyErrorCode(
      runtime.confirmAction({ ...buyerCtx, tenantId: "tenant_other" }, confId),
      "NOT_FOUND",
    );
    await expectTalvyErrorCode(
      runtime.confirmAction({ ...buyerCtx, userId: "user_other" }, confId),
      "NOT_FOUND",
    );
    await expectTalvyErrorCode(
      runtime.confirmAction({ ...buyerCtx, sessionId: "sess_other" }, confId),
      "NOT_FOUND",
    );

    // Payload hash tamper detection
    store.tamperConfirmationHash(buyerCtx, confId, "0".repeat(64));
    await expectTalvyErrorCode(
      runtime.confirmAction(buyerCtx, confId),
      "CONFIRMATION_INVALID",
    );

    expect(checkoutExecuteSpy).not.toHaveBeenCalled();
  });

  it("rejects confirmation when approved row state changes after staging and stages even for human actor", async () => {
    const { runtime, rows, checkoutExecuteSpy } = createFixture();

    const stagedByHuman = await runtime.executeAction(
      buyerCtx,
      "products",
      "checkout",
      { ids: [1] },
      { actor: "human" },
    );
    expect(stagedByHuman.status).toBe("awaiting_human_confirmation");
    if (stagedByHuman.status !== "awaiting_human_confirmation") {
      throw new Error("Expected staged confirmation");
    }
    expect(stagedByHuman.card?.query).toEqual({});

    const row1 = rows[0];
    if (row1 !== undefined) {
      row1.price = 999;
    }

    await expectTalvyErrorCode(
      runtime.confirmAction(buyerCtx, stagedByHuman.confirmation.confirmationId),
      "CONFIRMATION_INVALID",
    );
    expect(checkoutExecuteSpy).not.toHaveBeenCalled();
  });
});

describe("createTalvyRuntime tool dispatch and deterministic descriptors", () => {
  it("exposes deterministic tool descriptors and dispatches select, apply_selection, and commit as agent", async () => {
    const { runtime, checkoutExecuteSpy } = createFixture();

    const descriptorsA = runtime.getToolDescriptors();
    const descriptorsB = runtime.getToolDescriptors();
    expect(descriptorsA).toBe(descriptorsB);
    expect(descriptorsA.map((d) => d.name)).toEqual([
      "products_select",
      "products_apply_selection",
      "products_commit",
      "warehouses_select",
      "warehouses_apply_selection",
      "warehouses_commit",
    ]);

    const selectOut = await runtime.callTool(buyerCtx, "products_select", {
      category: "hardware",
    });
    expect("_talvyCard" in selectOut).toBe(true);
    if (!("ref" in selectOut) || selectOut.ref === undefined) {
      throw new Error("Expected select tool result with ref");
    }

    const applyOut = await runtime.callTool(buyerCtx, "products_apply_selection", {
      ref: selectOut.ref,
      action: "add_to_cart",
      params: { quantity: 1 },
    });

    const verifiedAdd = verifyTurnReceipts({
      calls: [
        {
          toolName: "products_apply_selection",
          args: { ref: selectOut.ref, action: "add_to_cart", params: { quantity: 1 } },
          result: applyOut,
        },
      ],
      expectedTools: ["products_apply_selection", "products_commit"],
    });
    expect(verifiedAdd.kind).toBe("confirmed");

    const commitOut = await runtime.callTool(buyerCtx, "products_commit", {
      ids: [1],
      action: "checkout",
    });
    expect(checkoutExecuteSpy).not.toHaveBeenCalled();
    expect("_talvyCard" in commitOut).toBe(true);

    const verifiedStage = verifyTurnReceipts({
      calls: [
        {
          toolName: "products_commit",
          args: { ids: [1], action: "checkout" },
          result: commitOut,
        },
      ],
      expectedTools: ["products_commit"],
    });
    expect(verifiedStage.kind).toBe("awaiting_human_confirmation");
  });
});
