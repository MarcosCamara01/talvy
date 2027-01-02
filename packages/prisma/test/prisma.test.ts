import { describe, expect, it } from "vitest";
import { z } from "zod";
import {
  createTalvyRuntime,
  defineAction,
  isTalvyError,
  type TalvyContext,
} from "@talvy/core";
import {
  TALVY_PRISMA_MYSQL_SESSION_SCHEMA,
  TALVY_PRISMA_SESSION_SCHEMA,
  createPrismaEntity,
  createPrismaSessionStore,
  type PrismaAggregateArgs,
  type PrismaAggregateResult,
  type PrismaBatchPayload,
  type PrismaCountArgs,
  type PrismaCreateArgs,
  type PrismaFindFirstArgs,
  type PrismaFindManyArgs,
  type PrismaSessionStoreClient,
  type PrismaUpdateManyArgs,
  type PrismaWhereInput,
} from "../src/index.js";

interface MockModelDelegate {
  findMany(args?: PrismaFindManyArgs): Promise<readonly Record<string, unknown>[]>;
  count(args?: PrismaCountArgs): Promise<number>;
  findFirst(args?: PrismaFindFirstArgs): Promise<Record<string, unknown> | null>;
  aggregate(args: PrismaAggregateArgs): Promise<PrismaAggregateResult>;
  create(args: PrismaCreateArgs): Promise<Record<string, unknown>>;
  updateMany(args: PrismaUpdateManyArgs): Promise<PrismaBatchPayload>;
}

interface RecordedCall {
  readonly model: string;
  readonly op: string;
  readonly args: unknown;
}

function compareScalar(actual: unknown, expected: unknown): number | null {
  if (typeof actual === "number" && typeof expected === "number") {
    return actual - expected;
  }
  if (typeof actual === "bigint" && typeof expected === "bigint") {
    return actual < expected ? -1 : actual > expected ? 1 : 0;
  }
  if (typeof actual === "string" && typeof expected === "string") {
    return actual < expected ? -1 : actual > expected ? 1 : 0;
  }
  return null;
}

function matchesWhere(
  row: Readonly<Record<string, unknown>>,
  where: PrismaWhereInput | undefined,
): boolean {
  if (where === undefined) {
    return true;
  }
  for (const [key, expected] of Object.entries(where)) {
    if (key === "AND" && Array.isArray(expected)) {
      if (
        !expected.every((cond) =>
          matchesWhere(row, cond as PrismaWhereInput | undefined),
        )
      ) {
        return false;
      }
      continue;
    }
    if (key === "OR" && Array.isArray(expected)) {
      if (
        !expected.some((cond) =>
          matchesWhere(row, cond as PrismaWhereInput | undefined),
        )
      ) {
        return false;
      }
      continue;
    }
    const actual = row[key];
    if (
      typeof expected === "object" &&
      expected !== null &&
      !Array.isArray(expected)
    ) {
      const opObj = expected as Readonly<Record<string, unknown>>;
      if ("in" in opObj && Array.isArray(opObj["in"])) {
        if (!opObj["in"].includes(actual)) return false;
      }
      if ("gte" in opObj && opObj["gte"] !== undefined) {
        const cmp = compareScalar(actual, opObj["gte"]);
        if (cmp === null || cmp < 0) return false;
      }
      if ("lte" in opObj && opObj["lte"] !== undefined) {
        const cmp = compareScalar(actual, opObj["lte"]);
        if (cmp === null || cmp > 0) return false;
      }
      if ("gt" in opObj && opObj["gt"] !== undefined) {
        const cmp = compareScalar(actual, opObj["gt"]);
        if (cmp === null || cmp <= 0) return false;
      }
      if ("lt" in opObj && opObj["lt"] !== undefined) {
        const cmp = compareScalar(actual, opObj["lt"]);
        if (cmp === null || cmp >= 0) return false;
      }
      if ("contains" in opObj && typeof opObj["contains"] === "string") {
        if (typeof actual !== "string") return false;
        const insensitive = opObj["mode"] === "insensitive";
        const hay = insensitive ? actual.toLowerCase() : actual;
        const needle = insensitive
          ? opObj["contains"].toLowerCase()
          : opObj["contains"];
        if (!hay.includes(needle)) return false;
      }
      continue;
    }
    if (actual !== expected) {
      return false;
    }
  }
  return true;
}

function projectRow(
  row: Readonly<Record<string, unknown>>,
  select: Readonly<Record<string, unknown>> | undefined,
): Record<string, unknown> {
  if (select === undefined) {
    return { ...row };
  }
  const out: Record<string, unknown> = {};
  for (const [key, spec] of Object.entries(select)) {
    if (spec === true) {
      out[key] = row[key];
    }
  }
  return out;
}

function applyOrderBy(
  rows: Record<string, unknown>[],
  orderBy: unknown,
): Record<string, unknown>[] {
  if (orderBy === undefined) {
    return rows;
  }
  const specs = Array.isArray(orderBy) ? orderBy : [orderBy];
  return [...rows].sort((a, b) => {
    for (const spec of specs) {
      if (typeof spec !== "object" || spec === null) continue;
      for (const [field, dir] of Object.entries(spec)) {
        const av = a[field];
        const bv = b[field];
        if (av === bv) continue;
        const cmp =
          compareScalar(av, bv) ??
          String(av ?? "").localeCompare(String(bv ?? ""));
        return dir === "desc" ? -cmp : cmp;
      }
    }
    return 0;
  });
}

function createInMemoryPrismaMock() {
  const calls: RecordedCall[] = [];
  let seqCounter = 1;

  const tables: Record<string, Record<string, unknown>[]> = {
    product: [
      {
        id: 1,
        tenantId: "tenant_acme",
        name: "Studio Headphones",
        category: "audio",
        priceCents: 14900,
        stock: 10,
        supplierId: 100,
        wholesaleCostCents: 6000,
      },
      {
        id: 2,
        tenantId: "tenant_acme",
        name: "Mechanical Keyboard",
        category: "keyboards",
        priceCents: 18900,
        stock: 4,
        supplierId: 200,
        wholesaleCostCents: 7500,
      },
      {
        id: 3,
        tenantId: "tenant_globex",
        name: "Globex Secret Mic",
        category: "audio",
        priceCents: 9900,
        stock: 50,
        supplierId: 200,
        wholesaleCostCents: 2000,
      },
    ],
    supplier: [
      {
        id: 100,
        tenantId: "tenant_acme",
        name: "Acme Audio",
        secretKickbackPct: 0.15,
      },
      {
        id: 200,
        tenantId: "tenant_globex",
        name: "Globex Supply",
        secretKickbackPct: 0.3,
      },
    ],
    review: [
      {
        id: 10,
        tenantId: "tenant_acme",
        productId: 1,
        authorName: "Alice",
        rating: 5,
        reviewerEmail: "alice@private.example",
      },
      {
        id: 11,
        tenantId: "tenant_acme",
        productId: 1,
        authorName: "Bob",
        rating: 4,
        reviewerEmail: "bob@private.example",
      },
      {
        id: 12,
        tenantId: "tenant_acme",
        productId: 1,
        authorName: "Carol",
        rating: 5,
        reviewerEmail: "carol@private.example",
      },
      {
        id: 13,
        tenantId: "tenant_globex",
        productId: 1,
        authorName: "Mallory",
        rating: 1,
        reviewerEmail: "mallory@evil.example",
      },
    ],
    talvySession: [],
    talvyRef: [],
    talvyLedgerEntry: [],
    talvyUiEvent: [],
    talvyConfirmation: [],
    talvyUiState: [],
  };

  const makeModelDelegate = (modelName: string): MockModelDelegate => ({
    async findMany(args?: PrismaFindManyArgs) {
      calls.push({ model: modelName, op: "findMany", args });
      const rows = tables[modelName] ?? [];
      let matched = rows.filter((row) => matchesWhere(row, args?.where));
      matched = applyOrderBy(matched, args?.orderBy);
      const skip = args?.skip ?? 0;
      matched = matched.slice(skip, args?.take !== undefined ? skip + args.take : undefined);
      return matched.map((row) => projectRow(row, args?.select));
    },
    async count(args?: PrismaCountArgs) {
      calls.push({ model: modelName, op: "count", args });
      return (tables[modelName] ?? []).filter((row) => matchesWhere(row, args?.where)).length;
    },
    async findFirst(args?: PrismaFindFirstArgs) {
      calls.push({ model: modelName, op: "findFirst", args });
      const rows = tables[modelName] ?? [];
      let matched = rows.filter((row) => matchesWhere(row, args?.where));
      matched = applyOrderBy(matched, args?.orderBy);
      const first = matched[0];
      return first === undefined ? null : projectRow(first, args?.select);
    },
    async aggregate(args: PrismaAggregateArgs): Promise<PrismaAggregateResult> {
      calls.push({ model: modelName, op: "aggregate", args });
      const rows = (tables[modelName] ?? []).filter((row) =>
        matchesWhere(row, args.where),
      );
      const result: {
        _sum?: Record<string, number | null>;
        _avg?: Record<string, number | null>;
        _min?: Record<string, number | null>;
        _max?: Record<string, number | null>;
      } = {};
      for (const opKey of ["_sum", "_avg", "_min", "_max"] as const) {
        const spec = args[opKey];
        if (spec === undefined) continue;
        const bucket: Record<string, number | null> = {};
        for (const field of Object.keys(spec)) {
          const vals = rows
            .map((r) => r[field])
            .filter((v): v is number => typeof v === "number");
          if (vals.length === 0) {
            bucket[field] = null;
          } else if (opKey === "_sum") {
            bucket[field] = vals.reduce((acc, v) => acc + v, 0);
          } else if (opKey === "_avg") {
            bucket[field] = vals.reduce((acc, v) => acc + v, 0) / vals.length;
          } else if (opKey === "_min") {
            bucket[field] = Math.min(...vals);
          } else {
            bucket[field] = Math.max(...vals);
          }
        }
        result[opKey] = bucket;
      }
      return result;
    },
    async create(args) {
      calls.push({ model: modelName, op: "create", args });
      const row: Record<string, unknown> = {
        seq: seqCounter++,
        ...args.data,
      };
      tables[modelName]?.push(row);
      return { ...row };
    },
    async updateMany(args: PrismaUpdateManyArgs) {
      calls.push({ model: modelName, op: "updateMany", args });
      let count = 0;
      for (const row of tables[modelName] ?? []) {
        if (matchesWhere(row, args.where)) {
          Object.assign(row, args.data);
          count += 1;
        }
      }
      return { count };
    },
  });

  const findSessionRow = (where: PrismaWhereInput): Record<string, unknown> | undefined => {
    const comp = where["tenantId_userId_sessionId"] as
      | Readonly<Record<string, unknown>>
      | undefined;
    if (comp === undefined) return undefined;
    return (tables["talvySession"] ?? []).find(
      (r) =>
        r["tenantId"] === comp["tenantId"] &&
        r["userId"] === comp["userId"] &&
        r["sessionId"] === comp["sessionId"],
    );
  };

  interface MockPrismaClient extends PrismaSessionStoreClient<MockPrismaClient> {
    readonly product: MockModelDelegate;
    readonly supplier: MockModelDelegate;
    readonly review: MockModelDelegate;
  }

  const prisma: MockPrismaClient = {
    product: makeModelDelegate("product"),
    supplier: makeModelDelegate("supplier"),
    review: makeModelDelegate("review"),
    talvySession: {
      async findUnique(args: { readonly where: PrismaWhereInput }) {
        calls.push({ model: "talvySession", op: "findUnique", args });
        const row = findSessionRow(args.where);
        return row === undefined ? null : { ...row };
      },
      async upsert(args: {
        readonly where: PrismaWhereInput;
        readonly create: Readonly<Record<string, unknown>>;
        readonly update: Readonly<Record<string, unknown>>;
      }) {
        calls.push({ model: "talvySession", op: "upsert", args });
        const existing = findSessionRow(args.where);
        if (existing !== undefined) {
          Object.assign(existing, args.update);
          return { ...existing };
        }
        const created = { ...args.create };
        tables["talvySession"]?.push(created);
        return { ...created };
      },
      async update(args: {
        readonly where: PrismaWhereInput;
        readonly data: Readonly<Record<string, unknown>>;
      }) {
        calls.push({ model: "talvySession", op: "update", args });
        const existing = findSessionRow(args.where);
        if (existing === undefined) {
          throw new Error("Session not found");
        }
        Object.assign(existing, args.data);
        return { ...existing };
      },
    },
    talvyRef: {
      create: makeModelDelegate("talvyRef").create!,
      findFirst: makeModelDelegate("talvyRef").findFirst!,
      findMany: makeModelDelegate("talvyRef").findMany!,
      updateMany: makeModelDelegate("talvyRef").updateMany!,
    },
    talvyLedgerEntry: {
      create: makeModelDelegate("talvyLedgerEntry").create!,
      findMany: makeModelDelegate("talvyLedgerEntry").findMany!,
    },
    talvyUiEvent: {
      create: makeModelDelegate("talvyUiEvent").create!,
      findMany: makeModelDelegate("talvyUiEvent").findMany!,
      updateMany: makeModelDelegate("talvyUiEvent").updateMany!,
    },
    talvyConfirmation: {
      create: makeModelDelegate("talvyConfirmation").create!,
      findFirst: makeModelDelegate("talvyConfirmation").findFirst!,
      updateMany: makeModelDelegate("talvyConfirmation").updateMany!,
    },
    talvyUiState: {
      findMany: makeModelDelegate("talvyUiState").findMany!,
      upsert: makeModelDelegate("talvyUiState").create!,
      async deleteMany() {
        throw new Error("Not used by these tests");
      },
    },
    async $transaction<TResult>(
      fn: (tx: MockPrismaClient) => Promise<TResult>,
    ): Promise<TResult> {
      calls.push({ model: "$transaction", op: "$transaction", args: {} });
      const snapshot = structuredClone(tables);
      try {
        return await fn(prisma);
      } catch (error) {
        for (const [k, v] of Object.entries(snapshot)) {
          tables[k] = v;
        }
        throw error;
      }
    },
  };

  return {
    prisma,
    calls,
    tables,
  };
}

const acmeCtx: TalvyContext = {
  tenantId: "tenant_acme",
  userId: "user_alice",
  sessionId: "sess_prisma_acme",
  roles: ["admin"],
};

const globexCtx: TalvyContext = {
  tenantId: "tenant_globex",
  userId: "user_bob",
  sessionId: "sess_prisma_globex",
  roles: ["admin"],
};

const supplierSchema = z.object({
  id: z.number().int(),
  tenantId: z.string(),
  name: z.string(),
  secretKickbackPct: z.number(),
});

const reviewSchema = z.object({
  id: z.number().int(),
  tenantId: z.string(),
  productId: z.number().int(),
  authorName: z.string(),
  rating: z.number().int(),
  reviewerEmail: z.string(),
});

const productSchema = z.object({
  id: z.number().int(),
  tenantId: z.string(),
  name: z.string(),
  category: z.string(),
  priceCents: z.number().int(),
  stock: z.number().int(),
  supplierId: z.number().int().nullable(),
  wholesaleCostCents: z.number().int(),
  supplier: supplierSchema.nullable(),
  reviews: z.array(reviewSchema),
});

describe("@talvy/prisma", () => {
  it("builds strict expose-only Prisma select, merges root scope via AND, supports containsMode and aggregates, and omits lazy relations", async () => {
    const { prisma, calls } = createInMemoryPrismaMock();
    const store = createPrismaSessionStore(prisma);

    const products = createPrismaEntity({
      name: "products",
      prisma,
      model: "product",
      schema: productSchema,
      expose: ["id", "name", "category", "priceCents", "stock"],
      containsMode: "insensitive",
      scope: (ctx) => ({ tenantId: ctx.tenantId }),
      relations: {
        supplier: {
          model: "supplier",
          localKey: "supplierId",
          targetKey: "id",
          cardinality: "one",
          lazy: true,
          expose: ["id", "name"],
          scope: (ctx) => ({ tenantId: ctx.tenantId }),
        },
        reviews: {
          model: "review",
          localKey: "id",
          targetKey: "productId",
          cardinality: "many",
          lazy: true,
          maxItemsPerParent: 2,
          expose: ["id", "authorName", "rating"],
          scope: (ctx) => ({ tenantId: ctx.tenantId }),
        },
      },
    });

    const runtime = createTalvyRuntime({
      entities: [products],
      store,
    });

    calls.length = 0;

    const res = await runtime.query(acmeCtx, "products", {
      name_contains: "headphones",
      orderBy: "priceCents:asc",
      aggregate: "sum_priceCents",
    });

    expect(res.card.ids).toEqual([1]);
    expect(res.card.total).toBe(14900);
    expect(res.sqlQueries).toBe(2);

    const findManyCall = calls.find(
      (c) => c.model === "product" && c.op === "findMany",
    );
    expect(findManyCall).toBeDefined();
    const findArgs = findManyCall?.args as PrismaFindManyArgs;
    expect(findArgs.select).toEqual({
      id: true,
      name: true,
      category: true,
      priceCents: true,
      stock: true,
    });
    expect("wholesaleCostCents" in (findArgs.select ?? {})).toBe(false);
    expect("supplier" in (findArgs.select ?? {})).toBe(false);
    expect("reviews" in (findArgs.select ?? {})).toBe(false);
    expect(findArgs.where).toEqual({
      AND: [
        { tenantId: "tenant_acme" },
        { name: { contains: "headphones", mode: "insensitive" } },
      ],
    });
    expect(findArgs.take).toBe(20);

    const aggCall = calls.find(
      (c) => c.model === "product" && c.op === "aggregate",
    );
    expect(aggCall).toBeDefined();
    expect((aggCall?.args as PrismaAggregateArgs).where).toEqual({
      AND: [{ id: { in: [1] } }, { tenantId: "tenant_acme" }],
    });

    // Cross-tenant isolation: globex only sees product 3
    const globexRes = await runtime.query(globexCtx, "products", {});
    expect(globexRes.card.ids).toEqual([3]);
  });

  it("hydrates lazy 1:1 and 1:N relations via batched { in } queries with per-relation scope and limitPerParent cap", async () => {
    const { prisma, calls } = createInMemoryPrismaMock();
    const store = createPrismaSessionStore(prisma);

    const products = createPrismaEntity({
      name: "products",
      prisma,
      model: "product",
      schema: productSchema,
      expose: ["id", "name", "priceCents", "stock"],
      scope: (ctx) => ({ tenantId: ctx.tenantId }),
      relations: {
        supplier: {
          model: "supplier",
          localKey: "supplierId",
          targetKey: "id",
          cardinality: "one",
          lazy: true,
          expose: ["id", "name"],
          scope: (ctx) => ({ tenantId: ctx.tenantId }),
        },
        reviews: {
          model: "review",
          localKey: "id",
          targetKey: "productId",
          cardinality: "many",
          lazy: true,
          maxItemsPerParent: 2,
          expose: ["id", "authorName", "rating"],
          scope: (ctx) => ({ tenantId: ctx.tenantId }),
        },
      },
    });

    const runtime = createTalvyRuntime({
      entities: [products],
      store,
    });

    calls.length = 0;

    const expanded = await runtime.expand(acmeCtx, "products", {
      ids: [1, 2],
      relations: ["supplier", "reviews"],
    });

    // 1 FK lookup on product + 1 batched supplier query + 1 batched review query = 3 queries (zero N+1)
    expect(expanded.sqlQueries).toBe(3);

    const p1 = expanded.items.find((i) => i.id === 1)?.data;
    const p2 = expanded.items.find((i) => i.id === 2)?.data;

    expect(p1?.["supplier"]).toEqual({ id: 100, name: "Acme Audio" });
    // Product 2 references supplier 200 (tenant_globex) which MUST be excluded by per-relation scope.
    expect(p2?.["supplier"]).toBeNull();

    // Product 1 has 3 acme reviews + 1 globex review; capped at maxItemsPerParent=2 and scoped to acme.
    expect(p1?.["reviews"]).toEqual([
      { id: 10, authorName: "Alice", rating: 5 },
      { id: 11, authorName: "Bob", rating: 4 },
    ]);

    const reviewCall = calls.find(
      (c) => c.model === "review" && c.op === "findMany",
    );
    const reviewSelect = (reviewCall?.args as PrismaFindManyArgs).select ?? {};
    expect("reviewerEmail" in reviewSelect).toBe(false);
    expect((reviewCall?.args as PrismaFindManyArgs).where).toEqual({
      AND: [{ productId: { in: [1, 2] } }, { tenantId: "tenant_acme" }],
    });
  });

  it("executes transactional actions inside $transaction and enforces atomic single-use confirmations with updateMany", async () => {
    const { prisma, calls, tables } = createInMemoryPrismaMock();
    const fixedNow = () => 1_700_000_000_000;
    const store = createPrismaSessionStore(prisma, { now: fixedNow });

    const products = createPrismaEntity({
      name: "products",
      prisma,
      model: "product",
      schema: productSchema,
      expose: ["id", "name", "priceCents", "stock"],
      scope: (ctx) => ({ tenantId: ctx.tenantId }),
      actions: {
        archive: defineAction<
          { readonly reason: z.ZodString },
          Record<string, unknown>,
          TalvyContext,
          typeof prisma
        >({
          risk: "irreversible",
          params: { reason: z.string().min(1) },
          authorize: ({ ctx }) => ctx.roles.includes("admin"),
          summarize: ({ rows, params }) => `Archive ${rows.length} product(s): ${params.reason}`,
          execute: async ({ ids, tx }) => {
            await tx.product.updateMany?.({
              where: { id: { in: [...ids] } },
              data: { stock: 0 },
            });
            return { archived: ids.length };
          },
        }),
      },
    });

    const runtime = createTalvyRuntime({
      entities: [products],
      store,
      now: fixedNow,
    });

    const staged = await runtime.executeAction(
      acmeCtx,
      "products",
      "archive",
      { ids: [1], params: { reason: "end of life" } },
      { actor: "agent" },
    );
    expect(staged.status).toBe("awaiting_human_confirmation");
    if (staged.status !== "awaiting_human_confirmation") {
      throw new Error("Expected confirmation staging");
    }

    const confirmationId = staged.confirmation.confirmationId;

    // Concurrent confirmAction race: exactly one succeeds, others fail with CONFIRMATION_CONSUMED
    const results = await Promise.allSettled([
      runtime.confirmAction(acmeCtx, confirmationId),
      runtime.confirmAction(acmeCtx, confirmationId),
      runtime.confirmAction(acmeCtx, confirmationId),
    ]);

    const fulfilled = results.filter((r) => r.status === "fulfilled");
    const rejected = results.filter((r) => r.status === "rejected");
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(2);
    for (const rej of rejected) {
      if (rej.status === "rejected") {
        expect(isTalvyError(rej.reason)).toBe(true);
        if (isTalvyError(rej.reason)) {
          expect(rej.reason.code).toBe("CONFIRMATION_CONSUMED");
        }
      }
    }

    // Verify atomic updateMany query shape and $transaction execution
    expect(
      calls.some(
        (c) =>
          c.model === "talvyConfirmation" &&
          c.op === "updateMany" &&
          (c.args as PrismaUpdateManyArgs).where?.["status"] === "pending",
      ),
    ).toBe(true);
    expect(calls.some((c) => c.op === "$transaction")).toBe(true);

    const updatedProduct = (tables["product"] ?? []).find((p) => p["id"] === 1);
    expect(updatedProduct?.["stock"]).toBe(0);

    // Verify TALVY_PRISMA_SESSION_SCHEMA and TALVY_PRISMA_MYSQL_SESSION_SCHEMA define every model
    for (const model of [
      "model TalvySession",
      "model TalvyRef",
      "model TalvyLedgerEntry",
      "model TalvyUiEvent",
      "model TalvyConfirmation",
      "model TalvyUiState",
    ]) {
      expect(TALVY_PRISMA_SESSION_SCHEMA).toContain(model);
      expect(TALVY_PRISMA_MYSQL_SESSION_SCHEMA).toContain(model);
    }
    expect(TALVY_PRISMA_MYSQL_SESSION_SCHEMA).toContain("@db.MediumText");
  });

  it("bounds multi-parent expand with take and refills underfilled parents when one parent is heavily skewed", async () => {
    const { prisma, calls, tables } = createInMemoryPrismaMock();
    // Add many reviews on product 1 (ids 20..29) and 2 reviews on product 2 (ids 30..31).
    for (let id = 20; id < 30; id += 1) {
      tables["review"]?.push({
        id,
        tenantId: "tenant_acme",
        productId: 1,
        authorName: `Reviewer ${id}`,
        rating: 5,
        reviewerEmail: `r${id}@private.example`,
      });
    }
    tables["review"]?.push(
      {
        id: 30,
        tenantId: "tenant_acme",
        productId: 2,
        authorName: "Product2A",
        rating: 4,
        reviewerEmail: "p2a@private.example",
      },
      {
        id: 31,
        tenantId: "tenant_acme",
        productId: 2,
        authorName: "Product2B",
        rating: 5,
        reviewerEmail: "p2b@private.example",
      },
    );

    const products = createPrismaEntity({
      name: "products",
      prisma,
      model: "product",
      schema: productSchema,
      expose: ["id", "name", "priceCents", "stock"],
      scope: (ctx) => ({ tenantId: ctx.tenantId }),
      relations: {
        reviews: {
          model: "review",
          localKey: "id",
          targetKey: "productId",
          cardinality: "many",
          lazy: true,
          maxItemsPerParent: 2,
          expose: ["id", "authorName", "rating"],
          scope: (ctx) => ({ tenantId: ctx.tenantId }),
        },
      },
    });

    calls.length = 0;
    const expanded = await products.adapter.expand?.({
      ctx: acmeCtx,
      parentIds: [1, 2],
      relations: ["reviews"],
      limitPerParent: 2,
    });

    const reviewCalls = calls.filter((c) => c.model === "review" && c.op === "findMany");
    expect(reviewCalls.length).toBeGreaterThanOrEqual(1);
    for (const call of reviewCalls) {
      const take = (call.args as PrismaFindManyArgs).take;
      expect(typeof take).toBe("number");
      expect(take).toBeLessThanOrEqual(5);
    }

    expect(expanded?.expandedByParentId["1"]?.["reviews"]).toEqual([
      { id: 10, authorName: "Alice", rating: 5 },
      { id: 11, authorName: "Bob", rating: 4 },
    ]);
    expect(expanded?.expandedByParentId["2"]?.["reviews"]).toEqual([
      { id: 30, authorName: "Product2A", rating: 4 },
      { id: 31, authorName: "Product2B", rating: 5 },
    ]);
  });

  it("caches saveRef sequence per session and handles pruneExpired without talvyUiState (pre-v0.4 schema)", async () => {
    const { prisma, calls, tables } = createInMemoryPrismaMock();
    let currentTime = 1_700_000_000_000;
    // Simulate a pre-v0.4 Prisma client without talvyUiState, plus findMany/deleteMany support on mock delegates.
    const withPruneOps = (modelName: string, delegate: Record<string, unknown>) => ({
      ...delegate,
      async findMany(args?: PrismaFindManyArgs) {
        calls.push({ model: modelName, op: "findMany", args });
        const rows = tables[modelName] ?? [];
        let matched = rows.filter((row) => matchesWhere(row, args?.where));
        matched = applyOrderBy(matched, args?.orderBy);
        const skip = args?.skip ?? 0;
        matched = matched.slice(skip, args?.take !== undefined ? skip + args.take : undefined);
        return matched.map((row) => projectRow(row, args?.select));
      },
      async deleteMany(args?: { where?: PrismaWhereInput }) {
        calls.push({ model: modelName, op: "deleteMany", args });
        const rows = tables[modelName] ?? [];
        const kept = rows.filter((row) => !matchesWhere(row, args?.where));
        const removed = rows.length - kept.length;
        tables[modelName] = kept;
        return { count: removed };
      },
    });
    const preV04Prisma = {
      ...prisma,
      talvySession: withPruneOps("talvySession", prisma.talvySession as unknown as Record<string, unknown>),
      talvyRef: withPruneOps("talvyRef", prisma.talvyRef as unknown as Record<string, unknown>),
      talvyLedgerEntry: withPruneOps("talvyLedgerEntry", prisma.talvyLedgerEntry as unknown as Record<string, unknown>),
      talvyUiEvent: withPruneOps("talvyUiEvent", prisma.talvyUiEvent as unknown as Record<string, unknown>),
      talvyConfirmation: withPruneOps("talvyConfirmation", prisma.talvyConfirmation as unknown as Record<string, unknown>),
      talvyUiState: undefined as unknown as typeof prisma.talvyUiState,
    };

    const store = createPrismaSessionStore(preV04Prisma as unknown as typeof prisma, {
      now: () => currentTime,
    });

    await store.getOrCreateSession(acmeCtx);
    await store.updateSession(acmeCtx, { currentTurn: 3 });

    calls.length = 0;
    const r1 = await store.saveRef(acmeCtx, {
      entity: "products",
      ids: [1],
      query: {},
      createdTurn: 3,
      ttlMs: 1_000,
    });
    const r2 = await store.saveRef(acmeCtx, {
      entity: "products",
      ids: [2],
      query: {},
      createdTurn: 3,
      ttlMs: 1_000,
    });
    const r3 = await store.saveRef(acmeCtx, {
      entity: "products",
      ids: [1, 2],
      query: {},
      createdTurn: 3,
      ttlMs: 1_000,
    });
    expect([r1.refId, r2.refId, r3.refId]).toEqual(["r1", "r2", "r3"]);
    // Only the first saveRef queries findMany; subsequent saves use the cached sequence.
    const refFindManyCalls = calls.filter((c) => c.model === "talvyRef" && c.op === "findMany");
    expect(refFindManyCalls).toHaveLength(1);

    const activeCtx: TalvyContext = {
      ...acmeCtx,
      sessionId: "sess_live_confirmation",
    };
    await store.getOrCreateSession(activeCtx);
    await store.updateSession(activeCtx, { currentTurn: 9 });
    const liveConfirmation = await store.createConfirmation(activeCtx, {
      entity: "products",
      action: "delete",
      ids: [1],
      params: {},
      payloadHash: "hash_live",
      summary: "Keep active session alive",
      ttlMs: 5_000,
    });

    // Advance to exact expiry cutoff and prune without crashing on missing talvyUiState.
    currentTime += 1_000;
    await expect(store.pruneExpired({ olderThanMs: 0 })).resolves.toBeUndefined();
    expect(await store.getRef(acmeCtx, "r3")).toBeNull();
    expect((await store.getOrCreateSession(acmeCtx)).currentTurn).toBe(0);
    // Session with a live confirmation survives pruning (verifying OR active-session filter).
    expect((await store.getOrCreateSession(activeCtx)).currentTurn).toBe(9);
    expect(await store.getConfirmation(activeCtx, liveConfirmation.confirmationId)).toMatchObject({
      status: "pending",
    });
  });
});
