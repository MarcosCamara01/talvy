import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import {
  createTalvyRuntime,
  decodeColumnarRows,
  defineAction,
  defineEntity,
  isTalvyError,
  verifyTurnReceipts,
  type EntityAdapter,
  type TalvyContext,
  type TalvyToolMode,
} from "../src/index.js";
import { createInMemoryTestStore } from "./helpers/in-memory-store.js";

const buyerCtx: TalvyContext = {
  tenantId: "tenant_acme",
  userId: "user_alice",
  sessionId: "sess_compound_1",
  roles: ["buyer"],
};

const guestCtx: TalvyContext = {
  tenantId: "tenant_acme",
  userId: "user_guest",
  sessionId: "sess_compound_2",
  roles: ["guest"],
};

interface ProductRecord {
  id: number;
  tenantId: string;
  name: string;
  category: "audio" | "keyboards" | "monitors";
  price: number;
  stock: number;
  secretCost: number;
}

interface ReviewRecord {
  id: number;
  productId: number;
  tenantId: string;
  rating: number;
  body: string;
  authorEmail: string;
}

const reviewSchema = z.object({
  id: z.number().int(),
  rating: z.number().int(),
  body: z.string(),
  authorEmail: z.string(),
});

const productSchema = z.object({
  id: z.number().int(),
  tenantId: z.string(),
  name: z.string(),
  category: z.enum(["audio", "keyboards", "monitors"]),
  price: z.number(),
  stock: z.number().int(),
  secretCost: z.number(),
  reviews: z.array(reviewSchema),
});

async function expectErrorCode(promise: Promise<unknown>, code: string): Promise<void> {
  try {
    await promise;
    throw new Error(`Expected TalvyError(${code})`);
  } catch (err) {
    expect(isTalvyError(err)).toBe(true);
    if (isTalvyError(err)) {
      expect(err.code).toBe(code);
    }
  }
}

function createCompoundFixture(options?: {
  toolMode?: TalvyToolMode;
  maxResponseTokens?: number;
  onBeforeTxSelect?: (rows: ProductRecord[]) => void;
}) {
  const rows: ProductRecord[] = [
    { id: 1, tenantId: "tenant_acme", name: "Keychron Q1 Pro", category: "keyboards", price: 199, stock: 5, secretCost: 70 },
    { id: 2, tenantId: "tenant_acme", name: "Keychron K2", category: "keyboards", price: 89, stock: 0, secretCost: 30 },
    { id: 3, tenantId: "tenant_acme", name: "Sony WH-1000XM5", category: "audio", price: 349, stock: 8, secretCost: 140 },
    { id: 4, tenantId: "tenant_other", name: "Keychron Q1 Pro", category: "keyboards", price: 199, stock: 9, secretCost: 70 },
  ];

  const reviews: ReviewRecord[] = [
    { id: 101, productId: 1, tenantId: "tenant_acme", rating: 5, body: "Solid aluminum frame", authorEmail: "a@priv.test" },
    { id: 102, productId: 1, tenantId: "tenant_acme", rating: 4, body: "Great switches", authorEmail: "b@priv.test" },
    { id: 103, productId: 1, tenantId: "tenant_acme", rating: 5, body: "Best board", authorEmail: "c@priv.test" },
    { id: 104, productId: 1, tenantId: "tenant_other", rating: 1, body: "Other tenant leak", authorEmail: "x@priv.test" },
    { id: 201, productId: 3, tenantId: "tenant_acme", rating: 5, body: "Silent ANC", authorEmail: "d@priv.test" },
  ];

  const selectSpy = vi.fn();
  const expandSpy = vi.fn();
  const addToCartSpy = vi.fn();
  const archiveSpy = vi.fn();

  const matchesConditions = (
    row: ProductRecord,
    conditions: readonly { readonly column: string; readonly operator: string; readonly value: unknown }[] | undefined,
  ): boolean => {
    if (conditions === undefined) {
      return true;
    }
    for (const cond of conditions) {
      const val = (row as unknown as Record<string, unknown>)[cond.column];
      if (cond.operator === "eq" && val !== cond.value) return false;
      if (cond.operator === "contains" && (typeof val !== "string" || !val.toLowerCase().includes(String(cond.value).toLowerCase()))) return false;
      if (cond.operator === "gt" && (typeof val !== "number" || val <= Number(cond.value))) return false;
      if (cond.operator === "gte" && (typeof val !== "number" || val < Number(cond.value))) return false;
      if (cond.operator === "lt" && (typeof val !== "number" || val >= Number(cond.value))) return false;
      if (cond.operator === "lte" && (typeof val !== "number" || val > Number(cond.value))) return false;
      if (cond.operator === "in" && (!Array.isArray(cond.value) || !cond.value.includes(val))) return false;
    }
    return true;
  };

  const productAdapter: EntityAdapter<Record<string, unknown>, { inTx: boolean }> = {
    async select({ ctx, conditions, limit, offset = 0, tx }) {
      selectSpy({ inTx: tx?.inTx === true, conditions });
      if (tx?.inTx === true && options?.onBeforeTxSelect !== undefined) {
        options.onBeforeTxSelect(rows);
      }
      const matched = rows.filter(
        (r) => r.tenantId === ctx.tenantId && matchesConditions(r, conditions),
      );
      const page = matched.slice(offset, offset + limit).map((r) => ({ ...r }));
      return {
        rows: page,
        ids: page.map((r) => r.id),
        total: page.length,
        totalCount: matched.length,
        hasMore: offset + page.length < matched.length,
        offset,
        sqlQueries: 1,
      };
    },
    async loadByIds({ ctx, ids }) {
      const idSet = new Set(ids);
      return rows
        .filter((r) => r.tenantId === ctx.tenantId && idSet.has(r.id))
        .map((r) => ({ ...r }));
    },
    async expand({ ctx, parentIds, relations, limitPerParent }) {
      expandSpy({ parentIds, relations, limitPerParent });
      const expandedByParentId: Record<string, Record<string, unknown>> = {};
      for (const pid of parentIds) {
        const relData: Record<string, unknown> = {};
        if (relations.includes("reviews")) {
          const matched = reviews.filter(
            (rev) => rev.tenantId === ctx.tenantId && rev.productId === pid,
          );
          relData["reviews"] =
            limitPerParent !== undefined ? matched.slice(0, limitPerParent) : matched;
        }
        expandedByParentId[String(pid)] = relData;
      }
      return { expandedByParentId, sqlQueries: 1 };
    },
    async transaction(fn) {
      return fn({ inTx: true });
    },
  };

  const products = defineEntity({
    name: "products",
    description: "Store catalog",
    schema: productSchema,
    expose: ["id", "name", "category", "price", "stock"],
    relations: {
      reviews: {
        expose: ["id", "rating", "body"],
        lazy: true,
        cardinality: "many",
        maxItemsPerParent: 2,
      },
    },
    authorizeRead: (ctx) => ctx.roles.includes("buyer"),
    adapter: productAdapter,
    actions: {
      addToCart: defineAction({
        risk: "reversible",
        params: { quantity: z.number().int().min(1).max(10).default(1) },
        available: ({ row }) => Number(row["stock"]) > 0,
        authorize: ({ ctx }) => ctx.roles.includes("buyer"),
        guard: ({ rows: targetRows, params }) =>
          targetRows.every((r) => Number(r["stock"]) >= params.quantity)
            ? { ok: true }
            : { ok: false, reason: "Insufficient stock" },
        execute: async ({ ids, params }) => {
          addToCartSpy({ ids, quantity: params.quantity });
          return { added: ids, quantity: params.quantity };
        },
      }),
      archive: defineAction({
        risk: "irreversible",
        params: { reason: z.string().min(1) },
        authorize: ({ ctx }) => ctx.roles.includes("buyer"),
        summarize: ({ rows: targetRows, params }) =>
          `Archive ${targetRows.length} product(s): ${params.reason}`,
        execute: async ({ ids, params }) => {
          archiveSpy({ ids, reason: params.reason });
          return { archived: ids };
        },
      }),
    },
  });

  const restrictedAudit = defineEntity({
    name: "audits",
    schema: z.object({ id: z.number().int(), event: z.string() }),
    expose: ["id", "event"],
    authorizeRead: () => false,
    adapter: {
      async select() {
        return { rows: [{ id: 1, event: "secret" }], ids: [1], total: 1, sqlQueries: 1 };
      },
      async loadByIds() {
        return [];
      },
      async transaction(fn) {
        return fn({});
      },
    },
  });

  const store = createInMemoryTestStore();
  const runtime = createTalvyRuntime({
    entities: [products, restrictedAudit],
    store,
    ...(options?.toolMode !== undefined ? { toolMode: options.toolMode } : {}),
    ...(options?.maxResponseTokens !== undefined
      ? { optimization: { maxResponseTokens: options.maxResponseTokens } }
      : {}),
  });

  return { runtime, rows, selectSpy, expandSpy, addToCartSpy, archiveSpy };
}

describe("inline lazy relation include in query", () => {
  it("fetches parent rows and lazy relations in a single tool call with strict capping and field stripping", async () => {
    const { runtime, expandSpy } = createCompoundFixture();

    const out = await runtime.callTool(buyerCtx, "talvy_query", {
      entity: "products",
      where: { category: "keyboards" },
      fields: ["id", "name", "price"],
      include: ["reviews"],
      limitPerParent: 5,
    });

    expect("cols" in out).toBe(true);
    if (!("cols" in out)) {
      throw new Error("Expected SelectToolResult");
    }

    expect(out.cols).toEqual(["id", "name", "price", "reviews"]);
    const decoded = decodeColumnarRows({ cols: out.cols, rows: out.rows });
    expect(decoded).toHaveLength(2);
    expect(decoded[0]?.["reviews"]).toEqual([
      { id: 101, rating: 5, body: "Solid aluminum frame" },
      { id: 102, rating: 4, body: "Great switches" },
    ]);
    expect(decoded[1]?.["reviews"]).toEqual([]);
    expect(JSON.stringify(decoded)).not.toContain("authorEmail");
    expect(JSON.stringify(decoded)).not.toContain("Other tenant leak");
    expect(JSON.stringify(decoded)).not.toContain("secretCost");
    expect(expandSpy).toHaveBeenCalledTimes(1);
    expect(expandSpy).toHaveBeenCalledWith(
      expect.objectContaining({ limitPerParent: 2 }),
    );
  });

  it("rejects unknown relations in include before executing SQL", async () => {
    const { runtime, selectSpy } = createCompoundFixture();
    await expectErrorCode(
      runtime.callTool(buyerCtx, "talvy_query", {
        entity: "products",
        include: ["nonexistent"],
      }),
      "INVALID_INPUT",
    );
    expect(selectSpy).not.toHaveBeenCalled();
  });

  it("expands bare lazy relation names in fields into include and supports expect: unique on ids", async () => {
    const { runtime, addToCartSpy } = createCompoundFixture();

    const out = await runtime.callTool(buyerCtx, "talvy_query", {
      entity: "products",
      where: { id: 1 },
      fields: ["id", "name", "reviews"],
    });
    expect("cols" in out).toBe(true);
    if ("cols" in out) {
      expect(out.cols).toEqual(["id", "name", "reviews"]);
      expect(decodeColumnarRows({ cols: out.cols, rows: out.rows })[0]?.["reviews"]).toHaveLength(2);
    }

    const okSingle = await runtime.callTool(buyerCtx, "talvy_act", {
      entity: "products",
      action: "addToCart",
      ids: [1],
      expect: "unique",
      params: { quantity: 1 },
    });
    expect(okSingle).toMatchObject({ status: "executed", done: true, ids: [1] });
    expect(addToCartSpy).toHaveBeenCalledTimes(1);

    const multiRejected = await runtime.callTool(buyerCtx, "talvy_act", {
      entity: "products",
      action: "addToCart",
      ids: [1, 3],
      expect: "unique",
      params: { quantity: 1 },
    });
    expect(multiRejected).toMatchObject({ status: "ambiguous_match", done: false, matchCount: 2 });
    expect(addToCartSpy).toHaveBeenCalledTimes(1);
  });
});

describe("batched reads in query", () => {
  it("executes multiple queries in 1 tool call with a shared token budget", async () => {
    const { runtime } = createCompoundFixture();

    const out = await runtime.callTool(buyerCtx, "talvy_query", {
      batch: [
        { entity: "products", where: { name: { contains: "Q1" } }, fields: ["id", "name", "price"] },
        { entity: "products", where: { name: { contains: "Sony" } }, fields: ["id", "name", "price"] },
      ],
    });

    expect("results" in out).toBe(true);
    if (!("results" in out)) {
      throw new Error("Expected BatchSelectToolResult");
    }

    expect(out.results).toHaveLength(2);
    expect(decodeColumnarRows({ cols: out.results[0]!.cols, rows: out.results[0]!.rows })).toEqual([
      { id: 1, name: "Keychron Q1 Pro", price: 199 },
    ]);
    expect(decodeColumnarRows({ cols: out.results[1]!.cols, rows: out.results[1]!.rows })).toEqual([
      { id: 3, name: "Sony WH-1000XM5", price: 349 },
    ]);
    expect(out.results[0]?.ref).toBe("r1");
    expect(out.results[1]?.ref).toBe("r2");
  });

  it("fails closed before running any sub-query if any item fails authorizeRead or filter validation", async () => {
    const { runtime, selectSpy } = createCompoundFixture();

    await expectErrorCode(
      runtime.callTool(buyerCtx, "talvy_query", {
        batch: [
          { entity: "products", where: { category: "audio" } },
          { entity: "audits" },
        ],
      }),
      "FORBIDDEN",
    );
    expect(selectSpy).not.toHaveBeenCalled();

    await expectErrorCode(
      runtime.callTool(buyerCtx, "talvy_query", {
        batch: [
          { entity: "products", where: { category: "audio" } },
          { entity: "products", where: { secretCost: 70 } },
        ],
      }),
      "INVALID_INPUT",
    );
    expect(selectSpy).not.toHaveBeenCalled();
  });

  it("uses a top-level entity as the default for batch items and keeps rejecting other top-level options", async () => {
    const { runtime, selectSpy } = createCompoundFixture();

    const out = await runtime.callTool(buyerCtx, "talvy_query", {
      entity: "products",
      batch: [
        { entity: "products", where: { name: { contains: "Q1" } }, fields: ["id"] },
        { where: { name: { contains: "Sony" } }, fields: ["id"] },
      ],
    });
    if (!("results" in out)) {
      throw new Error("Expected BatchSelectToolResult");
    }
    expect(out.results.map((r) => [r.entity, r.rows])).toEqual([
      ["products", [[1]]],
      ["products", [[3]]],
    ]);

    selectSpy.mockClear();
    await expectErrorCode(
      runtime.callTool(buyerCtx, "talvy_query", {
        entity: "products",
        batch: [{ where: { category: "audio" } }, { entity: "audits" }],
      }),
      "FORBIDDEN",
    );
    for (const extra of [{ where: { category: "audio" } }, { limit: 5 }, { orderBy: "price:asc" }]) {
      await expect(
        runtime.callTool(buyerCtx, "talvy_query", { entity: "products", batch: [{}], ...extra }),
      ).rejects.toMatchObject({
        code: "INVALID_INPUT",
        message: `Cannot combine "batch" with single-query option(s): ${Object.keys(extra).join()}`,
      });
    }
    await expect(
      runtime.callTool(buyerCtx, "talvy_query", { batch: [{ where: { category: "audio" } }] }),
    ).rejects.toMatchObject({ code: "INVALID_INPUT", message: expect.stringContaining('requires an "entity"') });
    expect(selectSpy).not.toHaveBeenCalled();
  });

  it("rejects mixing batch with top-level single-query arguments and enforces entity isolation in entity mode", async () => {
    const { runtime } = createCompoundFixture({ toolMode: "entity" });

    await expectErrorCode(
      runtime.callTool(buyerCtx, "products_select", {
        where: { category: "audio" },
        batch: [{ where: { category: "keyboards" } }],
      }),
      "INVALID_INPUT",
    );

    await expectErrorCode(
      runtime.callTool(buyerCtx, "products_select", {
        batch: [{ entity: "audits" }],
      }),
      "INVALID_INPUT",
    );
  });
});

describe("safe compound act (where + expect: unique)", () => {
  it("executes in 1 call on a unique match and returns a verifiable receipt", async () => {
    const { runtime, addToCartSpy } = createCompoundFixture();

    const out = await runtime.callTool(buyerCtx, "talvy_act", {
      entity: "products",
      action: "addToCart",
      where: { name: "Keychron Q1 Pro" },
      expect: "unique",
      params: { quantity: 2 },
    });

    expect(out).toMatchObject({
      status: "executed",
      done: true,
      entity: "products",
      action: "addToCart",
      ids: [1],
      data: { added: [1], quantity: 2 },
    });
    expect(addToCartSpy).toHaveBeenCalledExactlyOnceWith({ ids: [1], quantity: 2 });

    const verified = verifyTurnReceipts({
      calls: [{ toolName: "talvy_act", args: {}, result: out }],
      expectedTools: ["talvy_act"],
    });
    expect(verified.kind).toBe("confirmed");
  });

  it("rejects missing expect, empty where, and conflicting target fields with zero writes", async () => {
    const { runtime, addToCartSpy, selectSpy } = createCompoundFixture();

    await expectErrorCode(
      runtime.callTool(buyerCtx, "talvy_act", {
        entity: "products",
        action: "addToCart",
        where: { name: "Keychron Q1 Pro" },
      }),
      "INVALID_INPUT",
    );

    await expectErrorCode(
      runtime.callTool(buyerCtx, "talvy_act", {
        entity: "products",
        action: "addToCart",
        where: {},
        expect: "unique",
      }),
      "INVALID_INPUT",
    );

    await expectErrorCode(
      runtime.callTool(buyerCtx, "talvy_act", {
        entity: "products",
        action: "addToCart",
        ids: [1],
        where: { name: "Keychron Q1 Pro" },
        expect: "unique",
      }),
      "INVALID_INPUT",
    );

    expect(selectSpy).not.toHaveBeenCalled();
    expect(addToCartSpy).not.toHaveBeenCalled();
  });

  it("aborts with zero writes on 0 matches and returns compact candidates on >1 matches", async () => {
    const { runtime, addToCartSpy } = createCompoundFixture();

    const none = await runtime.callTool(buyerCtx, "talvy_act", {
      entity: "products",
      action: "addToCart",
      where: { name: "Nonexistent Model" },
      expect: "unique",
    });
    expect(none).toMatchObject({
      status: "no_match",
      done: false,
      entity: "products",
      action: "addToCart",
    });

    const ambiguous = await runtime.callTool(buyerCtx, "talvy_act", {
      entity: "products",
      action: "addToCart",
      where: { category: "keyboards" },
      expect: "unique",
    });
    expect(ambiguous).toMatchObject({
      status: "ambiguous_match",
      done: false,
      entity: "products",
      action: "addToCart",
      matchCount: 2,
    });
    if ("candidates" in ambiguous && ambiguous.candidates !== undefined) {
      expect(ambiguous.candidates.cols).not.toContain("secretCost");
      expect(ambiguous.candidates.rows).toHaveLength(2);
    } else {
      throw new Error("Expected candidates table on ambiguous_match");
    }

    expect(addToCartSpy).not.toHaveBeenCalled();
  });

  it("enforces authorizeRead, param validation before DB read, available, guard, and irreversible confirmation", async () => {
    const { runtime, selectSpy, addToCartSpy, archiveSpy } = createCompoundFixture();

    await expectErrorCode(
      runtime.callTool(guestCtx, "talvy_act", {
        entity: "products",
        action: "addToCart",
        where: { name: "Keychron Q1 Pro" },
        expect: "unique",
      }),
      "FORBIDDEN",
    );
    expect(selectSpy).not.toHaveBeenCalled();

    await expectErrorCode(
      runtime.callTool(buyerCtx, "talvy_act", {
        entity: "products",
        action: "addToCart",
        where: { category: "keyboards" },
        expect: "unique",
        params: { quantity: 999 },
      }),
      "INVALID_INPUT",
    );
    expect(selectSpy).not.toHaveBeenCalled();

    const unavailable = await runtime.callTool(buyerCtx, "talvy_act", {
      entity: "products",
      action: "addToCart",
      where: { name: "Keychron K2" },
      expect: "unique",
      params: { quantity: 1 },
    });
    expect(unavailable).toMatchObject({
      status: "guard_rejected",
      done: false,
    });

    const guardFail = await runtime.callTool(buyerCtx, "talvy_act", {
      entity: "products",
      action: "addToCart",
      where: { name: "Keychron Q1 Pro" },
      expect: "unique",
      params: { quantity: 9 },
    });
    expect(guardFail).toMatchObject({
      status: "guard_rejected",
      done: false,
      reason: "Insufficient stock",
    });
    expect(addToCartSpy).not.toHaveBeenCalled();

    const staged = await runtime.callTool(buyerCtx, "talvy_act", {
      entity: "products",
      action: "archive",
      where: { name: "Keychron Q1 Pro" },
      expect: "unique",
      params: { reason: "EOL" },
    });
    expect(staged).toMatchObject({
      status: "awaiting_human_confirmation",
      done: false,
      confirmation: {
        entity: "products",
        action: "archive",
        ids: [1],
      },
    });
    expect(archiveSpy).not.toHaveBeenCalled();
  });

  it("aborts with zero writes if concurrent mutation causes ambiguity inside the transaction (TOCTOU)", async () => {
    const { runtime, addToCartSpy } = createCompoundFixture({
      onBeforeTxSelect: (liveRows) => {
        liveRows.push({
          id: 99,
          tenantId: "tenant_acme",
          name: "Keychron Q1 Pro",
          category: "keyboards",
          price: 199,
          stock: 3,
          secretCost: 70,
        });
      },
    });

    const out = await runtime.callTool(buyerCtx, "talvy_act", {
      entity: "products",
      action: "addToCart",
      where: { name: "Keychron Q1 Pro" },
      expect: "unique",
      params: { quantity: 1 },
    });

    expect(out).toMatchObject({
      status: "ambiguous_match",
      done: false,
      matchCount: 2,
    });
    expect(addToCartSpy).not.toHaveBeenCalled();
  });
});

describe("talvy_describe automatic threshold at scale", () => {
  it("enables talvy_describe when entity count exceeds describeThreshold and returns exact schemas on demand", async () => {
    const makeSimpleEntity = (idx: number) =>
      defineEntity({
        name: `entity_${idx}`,
        description: `Entity number ${idx}`,
        schema: z.object({
          id: z.number().int(),
          status: z.enum(["open", "closed"]),
          label: z.string(),
        }),
        expose: ["id", "status", "label"],
        adapter: {
          async select() {
            return { rows: [], ids: [], total: 0, sqlQueries: 1 };
          },
          async loadByIds() {
            return [];
          },
          async transaction(fn) {
            return fn({});
          },
        },
        actions: {
          close: defineAction({
            risk: "reversible",
            description: "Close this record",
            params: { note: z.string().exactOptional() },
            authorize: () => true,
            execute: async () => ({ ok: true }),
          }),
        },
      });

    const entities10 = Array.from({ length: 10 }, (_, i) => makeSimpleEntity(i + 1));
    const compact = createTalvyRuntime({
      entities: [...entities10, makeSimpleEntity(11), makeSimpleEntity(12)],
      store: createInMemoryTestStore(),
    }).getToolDescriptors();
    expect(compact).toHaveLength(2);
    expect(compact[0]?.description).toContain("Entity number 12");
    expect(compact[1]?.description).toContain("Close this record");
    const runtime = createTalvyRuntime({
      entities: entities10,
      store: createInMemoryTestStore(),
      describeThreshold: 8,
    });

    const tools = runtime.getToolDescriptors();
    expect(tools.map((t) => t.name)).toEqual(["talvy_query", "talvy_act", "talvy_describe"]);
    expect(tools[0]?.description).toContain("Call talvy_describe first");
    expect(tools[0]?.description).not.toContain("status[open|closed]");

    const described = await runtime.callTool(buyerCtx, "talvy_describe", {
      entities: ["entity_1", "entity_10"],
    });
    expect("entities" in described).toBe(true);
    if ("entities" in described) {
      expect(described.entities).toHaveLength(2);
      expect(described.entities[0]).toMatchObject({
        entity: "entity_1",
        schema: expect.stringContaining("status[open|closed]"),
        actions: expect.stringContaining("close(note?:str)"),
      });
    }
  });

  it("revalidates unique filter during human confirmation and aborts with zero writes if another row appears", async () => {
    const rows = [{ id: 1, name: "Solo Order", status: "open" }];
    let executed = 0;
    const txOptionsSeen: Array<{ readonly isolation?: string } | undefined> = [];

    const orders = defineEntity({
      name: "orders",
      schema: z.object({ id: z.number().int(), name: z.string(), status: z.enum(["open", "closed"]) }),
      expose: ["id", "name", "status"],
      adapter: {
        async select({ conditions }) {
          const statusCond = conditions?.find((c) => c.path === "status");
          const matched = statusCond ? rows.filter((r) => r.status === statusCond.value) : [...rows];
          return { rows: matched, ids: matched.map((r) => r.id), total: matched.length, sqlQueries: 1 };
        },
        async loadByIds({ ids }) {
          return rows.filter((r) => ids.includes(r.id));
        },
        async transaction(fn, opts) {
          txOptionsSeen.push(opts);
          return fn({});
        },
      },
      actions: {
        cancel: defineAction({
          risk: "irreversible",
          params: {},
          authorize: () => true,
          execute: async () => {
            executed += 1;
            return { canceled: true };
          },
        }),
      },
    });

    const runtime = createTalvyRuntime({
      entities: [orders],
      store: createInMemoryTestStore(),
    });

    const staged = await runtime.executeAction(buyerCtx, "orders", "cancel", {
      where: { status: "open" },
      expect: "unique",
    });
    expect(staged.status).toBe("awaiting_human_confirmation");
    if (staged.status !== "awaiting_human_confirmation") {
      throw new Error("Expected confirmation");
    }

    // A second matching row appears while approval is pending; row 1 itself is unchanged.
    rows.push({ id: 2, name: "New Concurrent Order", status: "open" });

    await expect(
      runtime.confirmAction(buyerCtx, staged.confirmation.confirmationId),
    ).rejects.toMatchObject({ code: "CONFIRMATION_INVALID" });
    expect(executed).toBe(0);

    // Removing the extra row allows confirmation to succeed with serializable isolation.
    rows.pop();
    const confirmed = await runtime.confirmAction(buyerCtx, staged.confirmation.confirmationId);
    expect(confirmed.status).toBe("executed");
    expect(executed).toBe(1);
    expect(txOptionsSeen).toContainEqual({ isolation: "serializable" });
  });

  it("defers batch ledger writes until after budgeting and enforces hard cross-batch token ceiling", async () => {
    const items = [
      { id: 1, name: "Alpha Item With Long Descriptive Title One" },
      { id: 2, name: "Beta Item With Long Descriptive Title Two" },
      { id: 3, name: "Gamma Item With Long Descriptive Title Three" },
    ];
    const itemsEntity = defineEntity({
      name: "items",
      schema: z.object({ id: z.number().int(), name: z.string() }),
      expose: ["id", "name"],
      adapter: {
        async select() {
          return { rows: items, ids: items.map((r) => r.id), total: items.length, sqlQueries: 1 };
        },
        async loadByIds({ ids }) {
          return items.filter((r) => ids.includes(r.id));
        },
        async transaction(fn) {
          return fn({});
        },
      },
    });

    const runtime = createTalvyRuntime({
      entities: [itemsEntity],
      store: createInMemoryTestStore(),
      optimization: { maxResponseTokens: 85, deduplicate: true },
    });

    // Batch with 2 sub-queries where budgeting trims rows from the second sub-query.
    const batchOut = await runtime.callTool(buyerCtx, "talvy_query", {
      batch: [{ entity: "items" }, { entity: "items" }],
    });
    expect("results" in batchOut).toBe(true);
    if (!("results" in batchOut)) {
      throw new Error("Expected batch output");
    }
    const deliveredIds = new Set<number>();
    for (const sub of batchOut.results) {
      for (const row of sub.rows) {
        if (typeof row[0] === "number") deliveredIds.add(row[0]);
      }
    }
    expect(deliveredIds.size).toBeLessThan(items.length);

    // Next query must NOT claim undelivered rows as seenIds.
    const followUp = await runtime.callTool(buyerCtx, "talvy_query", { entity: "items" });
    if ("seenIds" in followUp && followUp.seenIds !== undefined) {
      for (const seenId of followUp.seenIds) {
        expect(deliveredIds.has(Number(seenId))).toBe(true);
      }
    }

    // Impossibly tight ceiling rejects rather than exceeding maxResponseTokens.
    const tinyRuntime = createTalvyRuntime({
      entities: [itemsEntity],
      store: createInMemoryTestStore(),
      optimization: { maxResponseTokens: 3 },
    });
    await expect(
      tinyRuntime.callTool(buyerCtx, "talvy_query", { batch: [{ entity: "items" }] }),
    ).rejects.toMatchObject({ code: "INVALID_INPUT" });
  });

  it("supports null/isNull filters on nullable fields, clamps limit > maxRows, accepts eager include, and allows batch labels", async () => {
    const tickets = [
      { id: 1, title: "Webhook 502", assigneeName: null, customer: { id: 10, name: "Cedar" } },
      { id: 2, title: "Billing sync", assigneeName: "Nora", customer: { id: 11, name: "Birch" } },
    ];
    let lastSelectLimit = 0;
    const ticketsEntity = defineEntity({
      name: "tickets",
      schema: z.object({
        id: z.number().int(),
        title: z.string(),
        assigneeName: z.string().nullable(),
        customer: z.object({ id: z.number().int(), name: z.string() }),
        comments: z.array(z.object({ id: z.number().int(), body: z.string() })).optional(),
      }),
      expose: ["id", "title", "assigneeName"],
      relations: {
        customer: { expose: ["id", "name"] },
        comments: { expose: ["id", "body"], lazy: true, cardinality: "many" },
      },
      maxRows: 50,
      adapter: {
        async select(input) {
          lastSelectLimit = input.limit;
          const filtered = tickets.filter((row) => {
            for (const cond of input.conditions ?? []) {
              if (cond.path === "assigneeName" && cond.operator === "isNull") {
                const wantNull = cond.value === true;
                if ((row.assigneeName === null) !== wantNull) return false;
              }
              if (cond.path === "customer.name" && cond.operator === "eq") {
                if (row.customer.name !== cond.value) return false;
              }
            }
            return true;
          });
          return {
            rows: filtered.slice(0, input.limit),
            ids: filtered.slice(0, input.limit).map((r) => r.id),
            total: filtered.length,
            totalCount: filtered.length,
            offset: input.offset ?? 0,
            sqlQueries: 1,
          };
        },
        async loadByIds({ ids }) {
          return tickets.filter((r) => ids.includes(r.id));
        },
        async transaction(fn) {
          return fn({});
        },
      },
    });

    // 1. Nullable filters: null shorthand, eq: null, isNull: true/false; reject null on non-nullable field.
    const nullShorthand = ticketsEntity.parseFilter({ where: { assigneeName: null } });
    expect(nullShorthand.conditions).toEqual([
      { path: "assigneeName", column: "assigneeName", relationName: null, operator: "isNull", kind: "string", value: true },
    ]);
    const nullEq = ticketsEntity.parseFilter({ where: { assigneeName: { eq: null } } });
    expect(nullEq.conditions).toEqual(nullShorthand.conditions);
    const isNotNull = ticketsEntity.parseFilter({ where: { assigneeName: { isNull: false } } });
    expect(isNotNull.conditions).toEqual([
      { path: "assigneeName", column: "assigneeName", relationName: null, operator: "isNull", kind: "string", value: false },
    ]);
    expect(() => ticketsEntity.parseFilter({ where: { title: null } })).toThrow(/not nullable/i);

    const runtime = createTalvyRuntime({
      entities: [ticketsEntity],
      store: createInMemoryTestStore(),
    });

    // 2. Live query with null shorthand + limit above maxRows (clamped cleanly to 50) + eager relation in include.
    const out = await runtime.callTool(buyerCtx, "talvy_query", {
      entity: "tickets",
      where: { assigneeName: null },
      fields: ["title"],
      include: ["customer"],
      limit: 500,
    });
    expect(lastSelectLimit).toBe(50);
    expect("rows" in out).toBe(true);
    if (!("rows" in out)) throw new Error("Expected select output");
    expect(out.cols).toEqual(["title", "customer.id", "customer.name"]);
    expect(out.rows).toEqual([["Webhook 502", 10, "Cedar"]]);

    // 3. Batch sub-query labels via `as` succeed without overwriting session `ref`; unsupported `ref` inside batch is rejected.
    const batchOut = await runtime.callTool(buyerCtx, "talvy_query", {
      batch: [
        { as: "cedar", entity: "tickets", where: { "customer.name": "Cedar" }, fields: ["title"] },
        { as: "birch", entity: "tickets", where: { "customer.name": "Birch" }, fields: ["title"] },
      ],
    });
    expect("results" in batchOut).toBe(true);
    if (!("results" in batchOut)) throw new Error("Expected batch output");
    expect(batchOut.results[0]).toMatchObject({ as: "cedar", rows: [["Webhook 502"]] });
    expect(batchOut.results[1]).toMatchObject({ as: "birch", rows: [["Billing sync"]] });
    expect(batchOut.results[0]?.ref).toBe("r2");
    expect(batchOut.results[1]?.ref).toBe("r3");

    await expectErrorCode(
      runtime.callTool(buyerCtx, "talvy_query", {
        batch: [
          { ref: "r2", entity: "tickets", include: ["customer"] },
        ],
      }),
      "INVALID_INPUT",
    );

    // 4. Entity mode also clamps limit > maxRows cleanly without throwing.
    const entityRuntime = createTalvyRuntime({
      entities: [ticketsEntity],
      store: createInMemoryTestStore(),
      toolMode: "entity",
    });
    await entityRuntime.callTool(buyerCtx, "tickets_select", {
      where: { assigneeName: { isNull: false } },
      limit: 250,
    });
    expect(lastSelectLimit).toBe(50);
  });
});
