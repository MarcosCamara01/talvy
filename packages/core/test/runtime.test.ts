import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import {
  TalvyError,
  createTalvyRuntime,
  decodeColumnarRows,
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
  it("tells the caller which arguments are wrong and which ones exist", async () => {
    const { runtime } = createFixture();
    const hintOf = async (call: Promise<unknown>) => (await expectTalvyErrorCode(call, "INVALID_INPUT")).hint;

    expect(
      await hintOf(runtime.callTool(buyerCtx, "talvy_query", { entity: "products", categry: "hardware", limit: "ten" })),
    ).toMatch(/^limit: .*expected number.*\. Unknown: categry\. Allowed: .*\bwhere\b.*\borderBy, limit, offset, aggregate\b/);
    expect(
      await hintOf(
        runtime.callTool(buyerCtx, "talvy_act", {
          entity: "products",
          ids: [1],
          action: "add_to_cart",
          parms: {},
        }),
      ),
    ).toBe("Unknown: parms. Allowed: entity, action, where, expect, ids, ref, params.");
    expect(
      await hintOf(runtime.executeAction(buyerCtx, "products", "add_to_cart", { ids: [1], params: { qty: 2 } })),
    ).toBe("Unknown: qty. Allowed: quantity.");
    expect(
      await hintOf(runtime.executeAction(buyerCtx, "products", "add_to_cart", { ids: [1], params: { quantity: 0 } })),
    ).toMatch(/^quantity: .*>=1\.$/);
    expect(
      await hintOf(runtime.executeAction(buyerCtx, "warehouses", "ping", { ids: [99], params: { loud: true } })),
    ).toBe("Unknown: loud. Allowed: none.");
  });

  it("exposes deterministic compact tool descriptors and dispatches query and act as agent", async () => {
    const { runtime, checkoutExecuteSpy } = createFixture();

    const descriptorsA = runtime.getToolDescriptors();
    const descriptorsB = runtime.getToolDescriptors();
    expect(descriptorsA).toBe(descriptorsB);
    expect(descriptorsA.map((d) => d.name)).toEqual(["talvy_query", "talvy_act"]);

    const selectOut = await runtime.callTool(buyerCtx, "talvy_query", {
      entity: "products",
      where: { category: "hardware" },
    });
    expect("_talvyCard" in selectOut).toBe(true);
    if (!("ref" in selectOut) || selectOut.ref === undefined) {
      throw new Error("Expected select tool result with ref");
    }
    expect(selectOut.ref).toBe("r1");

    const applyOut = await runtime.callTool(buyerCtx, "talvy_act", {
      entity: "products",
      ref: selectOut.ref,
      action: "add_to_cart",
      params: { quantity: 1 },
    });

    const verifiedAdd = verifyTurnReceipts({
      calls: [
        {
          toolName: "talvy_act",
          args: { entity: "products", ref: selectOut.ref, action: "add_to_cart", params: { quantity: 1 } },
          result: applyOut,
        },
      ],
      expectedTools: ["talvy_act"],
    });
    expect(verifiedAdd.kind).toBe("confirmed");

    const commitOut = await runtime.callTool(buyerCtx, "talvy_act", {
      entity: "products",
      ids: [1],
      action: "checkout",
    });
    expect(checkoutExecuteSpy).not.toHaveBeenCalled();
    expect("_talvyCard" in commitOut).toBe(true);

    const verifiedStage = verifyTurnReceipts({
      calls: [
        {
          toolName: "talvy_act",
          args: { entity: "products", ids: [1], action: "checkout" },
          result: commitOut,
        },
      ],
      expectedTools: ["talvy_act"],
    });
    expect(verifiedStage.kind).toBe("awaiting_human_confirmation");
  });
});

describe("createTalvyRuntime lazy relations, expand(), and security", () => {
  const supplierSchema = z.object({
    id: z.number().int(),
    name: z.string(),
    country: z.string(),
    secretMargin: z.number(),
  });

  const reviewSchema = z.object({
    id: z.number().int(),
    rating: z.number().int(),
    comment: z.string(),
    authorEmail: z.string(),
  });

  const catalogSchema = z.object({
    id: z.number().int(),
    name: z.string(),
    price: z.number(),
    tenantId: z.string(),
    supplier: supplierSchema.nullable(),
    reviews: z.array(reviewSchema),
  });

  function createLazyFixture(options?: {
    now?: () => number;
    refTtlMs?: number;
    maxResponseTokens?: number;
  }) {
    const dbProducts = [
      { id: 1, name: "Keyboard", price: 120, tenantId: "tenant_acme" },
      { id: 2, name: "Mouse", price: 85, tenantId: "tenant_acme" },
      { id: 99, name: "Other Tenant Laptop", price: 1999, tenantId: "tenant_other" },
    ];

    const expandSpy = vi.fn(
      async ({
        parentIds,
      }: {
        readonly ctx: TalvyContext;
        readonly parentIds: readonly (string | number)[];
        readonly relations: readonly string[];
        readonly limitPerParent?: number;
      }) => {
        const expandedByParentId: Record<string, Record<string, unknown>> = {};
        for (const id of parentIds) {
          if (id === 1) {
            expandedByParentId["1"] = {
              supplier: {
                id: 10,
                name: "KeyCorp",
                country: "DE",
                secretMargin: 0.72,
              },
              reviews: [
                {
                  id: 101,
                  rating: 5,
                  comment: "Excellent tactile feel",
                  authorEmail: "alice@secret.internal",
                },
                {
                  id: 102,
                  rating: 4,
                  comment: "Very sturdy build",
                  authorEmail: "bob@secret.internal",
                },
                {
                  id: 103,
                  rating: 3,
                  comment: "A bit loud",
                  authorEmail: "carol@secret.internal",
                },
              ],
            };
          } else if (id === 2) {
            expandedByParentId["2"] = {
              supplier: null,
              reviews: [
                {
                  id: 201,
                  rating: 5,
                  comment: "Super comfortable",
                  authorEmail: "dan@secret.internal",
                },
              ],
            };
          }
        }
        return { expandedByParentId, sqlQueries: 2 };
      },
    );

    const catalogEntity = defineEntity({
      name: "catalog",
      schema: catalogSchema,
      expose: ["id", "name", "price"],
      relations: {
        supplier: {
          expose: ["name", "country"],
          lazy: true,
          cardinality: "one",
        },
        reviews: {
          expose: ["id", "rating", "comment"],
          lazy: true,
          cardinality: "many",
          maxItemsPerParent: 2,
        },
      },
      authorizeRead: (ctx) => ctx.roles.includes("buyer"),
      adapter: {
        async select({ ctx, limit }) {
          const scoped = dbProducts
            .filter((row) => row.tenantId === ctx.tenantId)
            .slice(0, limit);
          return {
            rows: scoped,
            ids: scoped.map((row) => row.id),
            total: scoped.length,
            sqlQueries: 1,
          };
        },
        async loadByIds({ ctx, ids }) {
          const idSet = new Set(ids);
          return dbProducts.filter(
            (row) => row.tenantId === ctx.tenantId && idSet.has(row.id),
          );
        },
        async transaction(fn) {
          return fn({ txId: "tx_cat" });
        },
        expand: expandSpy,
      },
      actions: {
        touch: {
          risk: "reversible",
          authorize: ({ ctx }) => ctx.roles.includes("buyer"),
          execute: async () => ({ touched: true }),
        },
      },
    });

    const store = createInMemoryTestStore(
      options?.now !== undefined ? { now: options.now } : undefined,
    );
    const runtime = createTalvyRuntime({
      entities: [catalogEntity],
      store,
      ...(options?.now !== undefined ? { now: options.now } : {}),
      ...(options?.refTtlMs !== undefined ? { refTtlMs: options.refTtlMs } : {}),
      ...(options?.maxResponseTokens !== undefined
        ? { optimization: { maxResponseTokens: options.maxResponseTokens } }
        : {}),
    });

    return { runtime, store, expandSpy };
  }

  it("advertises lazy relations in catalog and expands via ref and ids with strict child stripping", async () => {
    const { runtime, expandSpy } = createLazyFixture();

    expect(runtime.getToolDescriptors().map((d) => d.name)).toEqual([
      "talvy_query",
      "talvy_act",
    ]);
    expect(runtime.getToolDescriptors()[0]?.description).toContain("include: supplier, reviews");

    const selectOut = await runtime.callTool(buyerCtx, "talvy_query", { entity: "catalog" });
    if (!("ref" in selectOut) || selectOut.ref === undefined) {
      throw new Error("Expected ref on select output");
    }

    const expandOut = await runtime.callTool(buyerCtx, "talvy_query", {
      entity: "catalog",
      ref: selectOut.ref,
      include: ["supplier", "reviews"],
    });
    expect("items" in expandOut).toBe(true);
    if (!("items" in expandOut)) {
      throw new Error("Expected ExpandToolResult");
    }

    expect(expandOut.entity).toBe("catalog");
    expect(expandOut.relations).toEqual(["supplier", "reviews"]);
    expect(expandOut.sqlQueries).toBe(2);
    expect(expandOut.items).toEqual([
      {
        id: 1,
        data: {
          supplier: { name: "KeyCorp", country: "DE" },
          // Capped to maxItemsPerParent: 2 and authorEmail stripped.
          reviews: [
            { id: 101, rating: 5, comment: "Excellent tactile feel" },
            { id: 102, rating: 4, comment: "Very sturdy build" },
          ],
        },
      },
      {
        id: 2,
        data: {
          supplier: null,
          reviews: [{ id: 201, rating: 5, comment: "Super comfortable" }],
        },
      },
    ]);
    expect(expandSpy).toHaveBeenCalledTimes(1);

    // Explicit ids + limitPerParent works as well.
    const byIds = await runtime.expand(buyerCtx, "catalog", {
      ids: [1],
      relations: ["reviews"],
      limitPerParent: 1,
    });
    expect(byIds.items).toEqual([
      {
        id: 1,
        data: {
          reviews: [{ id: 101, rating: 5, comment: "Excellent tactile feel" }],
        },
      },
    ]);
  });

  it("enforces authorizeRead, parent scope re-verification via loadByIds, ref validity, and stale ref rejection", async () => {
    let clock = 1_700_000_000_000;
    const { runtime, expandSpy } = createLazyFixture({
      now: () => clock,
      refTtlMs: 10_000,
    });

    // Unauthorized caller
    await expectTalvyErrorCode(
      runtime.expand(guestCtx, "catalog", { ids: [1], relations: ["reviews"] }),
      "FORBIDDEN",
    );

    // Cross-tenant parent ID 99 fails loadByIds scope re-verification before adapter.expand runs.
    await expectTalvyErrorCode(
      runtime.expand(buyerCtx, "catalog", { ids: [99], relations: ["reviews"] }),
      "NOT_FOUND",
    );
    expect(expandSpy).not.toHaveBeenCalled();

    // Both ref and ids or neither must fail.
    await expectTalvyErrorCode(
      runtime.expand(buyerCtx, "catalog", { ref: "ref_1", ids: [1], relations: ["reviews"] }),
      "INVALID_INPUT",
    );
    await expectTalvyErrorCode(
      runtime.expand(buyerCtx, "catalog", { relations: ["reviews"] }),
      "INVALID_INPUT",
    );

    // Unknown ref fails.
    await expectTalvyErrorCode(
      runtime.expand(buyerCtx, "catalog", { ref: "ref_missing", relations: ["reviews"] }),
      "UNKNOWN_REF",
    );

    // Stale ref after mutation fails with STALE_REF.
    const query1 = await runtime.query(buyerCtx, "catalog", {});
    const ref1 = query1.ref ?? "";
    await runtime.executeAction(buyerCtx, "catalog", "touch", { ref: ref1 });
    await expectTalvyErrorCode(
      runtime.expand(buyerCtx, "catalog", { ref: ref1, relations: ["reviews"] }),
      "STALE_REF",
    );

    // Expired ref fails with STALE_REF.
    const query2 = await runtime.query(buyerCtx, "catalog", {});
    const ref2 = query2.ref ?? "";
    clock += 11_000;
    await expectTalvyErrorCode(
      runtime.expand(buyerCtx, "catalog", { ref: ref2, relations: ["reviews"] }),
      "STALE_REF",
    );
    expect(expandSpy).not.toHaveBeenCalled();
  });

  it("applies maxResponseTokens budgeting to expand results", async () => {
    const { runtime } = createLazyFixture({ maxResponseTokens: 45 });

    const expanded = await runtime.expand(buyerCtx, "catalog", {
      ids: [1, 2],
      relations: ["supplier", "reviews"],
    });

    expect(expanded.items.length).toBeLessThan(2);
    expect(expanded.truncated).toBeDefined();
    expect(expanded.truncated?.totalIds).toBe(2);
  });
});

describe("createTalvyRuntime epoch-scoped deduplication and response budgeting", () => {
  it("deduplicates unchanged preview rows in the same epoch and resets after entity mutation or compaction", async () => {
    const dbRows = [
      { id: 1, name: "Mechanical Keyboard", category: "hardware", price: 120, stock: 5 },
      { id: 2, name: "Ergonomic Mouse", category: "hardware", price: 85, stock: 10 },
    ];

    const createProductsEntity = () =>
      defineEntity({
        name: "products",
        schema: z.object({
          id: z.number().int(),
          name: z.string(),
          category: z.string(),
          price: z.number(),
          stock: z.number().int(),
        }),
        expose: ["id", "name", "category", "price", "stock"],
        adapter: {
          async select() {
            const copy = dbRows.map((row) => ({ ...row }));
            return {
              rows: copy,
              ids: copy.map((row) => row.id),
              total: copy.length,
              sqlQueries: 1,
            };
          },
          async loadByIds({ ids }) {
            const idSet = new Set(ids);
            return dbRows.filter((row) => idSet.has(row.id)).map((row) => ({ ...row }));
          },
          async transaction(fn) {
            return fn({ txId: "tx_1" });
          },
        },
        actions: {
          restock: {
            risk: "reversible",
            authorize: () => true,
            execute: async () => ({ ok: true }),
          },
        },
      });

    const createNotesEntity = () =>
      defineEntity({
        name: "notes",
        schema: z.object({ id: z.number().int(), text: z.string() }),
        expose: ["id", "text"],
        adapter: {
          async select() {
            return {
              rows: [{ id: 1, text: "hello" }],
              ids: [1],
              total: 1,
              sqlQueries: 1,
            };
          },
          async loadByIds() {
            return [{ id: 1, text: "hello" }];
          },
          async transaction(fn) {
            return fn({ txId: "tx_2" });
          },
        },
        actions: {
          bump: {
            risk: "reversible",
            authorize: () => true,
            execute: async () => ({ ok: true }),
          },
        },
      });

    const store = createInMemoryTestStore();
    const runtimeA = createTalvyRuntime({
      entities: [createProductsEntity(), createNotesEntity()],
      store,
      ledger: { compactionTurnInterval: 1 },
      optimization: { deduplicate: true },
    });

    // First select: full columnar rows returned.
    const first = await runtimeA.callTool(buyerCtx, "talvy_query", { entity: "products" });
    expect("cols" in first && decodeColumnarRows({ cols: first.cols, rows: first.rows })).toEqual(dbRows);

    // Second select on a brand-new runtime instance backed by the same SessionStore (proves zero in-RAM state).
    const runtimeB = createTalvyRuntime({
      entities: [createProductsEntity(), createNotesEntity()],
      store,
      ledger: { compactionTurnInterval: 1 },
      optimization: { deduplicate: true },
    });

    // Change row 2 price in DB without a Talvy mutation: row 1 should dedup into seenIds, row 2 should send full updated row.
    const secondRow = dbRows[1];
    if (secondRow !== undefined) {
      secondRow.price = 99;
    }

    const second = await runtimeB.callTool(buyerCtx, "talvy_query", { entity: "products" });
    expect("seenIds" in second && second.seenIds).toEqual([1]);
    expect("cols" in second && decodeColumnarRows({ cols: second.cols, rows: second.rows })).toEqual([
      { id: 2, name: "Ergonomic Mouse", category: "hardware", price: 99, stock: 10 },
    ]);
    if ("_talvyCard" in second && second._talvyCard !== undefined) {
      expect(second._talvyCard.rows).toHaveLength(2);
      expect(second._talvyCard.rows[0]?.["name"]).toBe("Mechanical Keyboard");
    }

    // Mutating a different entity ("notes") must NOT clear "products" seen rows.
    await runtimeB.executeAction(buyerCtx, "notes", "bump", { ids: [1] });
    const afterOtherMutation = await runtimeB.callTool(buyerCtx, "talvy_query", { entity: "products" });
    expect("seenIds" in afterOtherMutation && afterOtherMutation.seenIds).toEqual([1, 2]);
    expect("rows" in afterOtherMutation && afterOtherMutation.rows).toEqual([]);

    // Mutating "products" MUST reset deduplication for "products".
    await runtimeB.executeAction(buyerCtx, "products", "restock", { ids: [1] });
    const afterOwnMutation = await runtimeB.callTool(buyerCtx, "talvy_query", { entity: "products" });
    expect("seenIds" in afterOwnMutation ? afterOwnMutation.seenIds : undefined).toBeUndefined();
    expect(
      "cols" in afterOwnMutation &&
        decodeColumnarRows({ cols: afterOwnMutation.cols, rows: afterOwnMutation.rows }),
    ).toEqual(dbRows);

    // Record a turn and compact into a new epoch; deduplication MUST reset across epochs.
    await runtimeB.ledger.recordTurn({
      key: buyerCtx,
      userMessage: "list products",
      assistantText: "Listed products.",
    });
    const built = await runtimeB.ledger.buildPrompt({
      key: buyerCtx,
      systemPrompt: "sys",
      userMessage: "show again",
    });
    expect(built.compacted).toBe(true);
    expect(built.epoch).toBe(1);

    const afterCompaction = await runtimeB.callTool(buyerCtx, "talvy_query", { entity: "products" });
    expect(
      "cols" in afterCompaction &&
        decodeColumnarRows({ cols: afterCompaction.cols, rows: afterCompaction.rows }),
    ).toEqual(dbRows);
  });

  it("handles LEFT JOIN null group keys safely and converts invalid grouped row values into TalvyError INVALID_INPUT", async () => {
    let groupedRows: Record<string, unknown>[] = [
      { "customer.name": null, count: 2 },
      { "customer.name": "Acme", count: 1 },
    ];
    const entity = defineEntity({
      name: "orders",
      schema: z.object({
        id: z.number().int(),
        customer: z.object({ name: z.string() }),
      }),
      expose: ["id"],
      relations: {
        customer: { expose: ["name"], cardinality: "one" },
      },
      adapter: {
        async select() {
          return { grouped: true, rows: groupedRows, ids: [], total: null, sqlQueries: 1, offset: 0 };
        },
        async loadByIds() {
          return [];
        },
        async transaction(fn) {
          return fn({});
        },
      },
    });
    const runtime = createTalvyRuntime({
      entities: [entity],
      store: createInMemoryTestStore(),
    });

    const leftJoinGrouped = await runtime.query(buyerCtx, "orders", { groupBy: ["customer.name"] });
    expect(leftJoinGrouped.card.rows).toEqual([
      { "customer.name": null, count: 2 },
      { "customer.name": "Acme", count: 1 },
    ]);

    groupedRows = [{ "customer.name": 12345, count: 1 }];
    await expect(
      runtime.query(buyerCtx, "orders", { groupBy: ["customer.name"] }),
    ).rejects.toSatisfy((err: unknown) => isTalvyError(err) && err.code === "INVALID_INPUT");

    groupedRows = [{ "customer.name": "Acme", count: -1 }];
    await expect(
      runtime.query(buyerCtx, "orders", { groupBy: ["customer.name"] }),
    ).rejects.toSatisfy((err: unknown) => isTalvyError(err) && err.code === "INVALID_INPUT");
  });
});
