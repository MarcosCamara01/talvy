import { describe, expect, it } from "vitest";
import { z } from "zod";
import {
  TalvyError,
  actionExecutionResultSchema,
  cardDescriptorSchema,
  isTalvyError,
  pendingConfirmationViewSchema,
  talvyTelemetrySchema,
} from "../src/client.js";
import {
  buildEntityToolDescriptors,
  defineAction,
  defineEntity,
  type EntityAdapter,
  type TalvyContext,
} from "../src/index.js";

const supplierSchema = z.object({
  id: z.number().int(),
  name: z.string(),
  country: z.string(),
  rating: z.number(),
  bankAccount: z.string(),
  secretMargin: z.number(),
});

const productSchema = z.object({
  id: z.number().int(),
  sku: z.string(),
  name: z.string(),
  category: z.enum(["hardware", "software", "accessories"]),
  price: z.number(),
  stock: z.number().int(),
  inStock: z.boolean(),
  costPrice: z.number(),
  internalNotes: z.string(),
  supplier: supplierSchema.nullable(),
});

type ProductRow = Record<string, unknown>;

function createStubAdapter(): EntityAdapter<ProductRow, { txId: string }> {
  return {
    async select() {
      return { rows: [], ids: [], total: 0, sqlQueries: 1 };
    },
    async loadByIds() {
      return [];
    },
    async transaction(fn) {
      return fn({ txId: "tx_1" });
    },
  };
}

const sampleCtx: TalvyContext = {
  tenantId: "tenant_acme",
  userId: "user_1",
  sessionId: "sess_1",
  roles: ["buyer", "admin"],
};

describe("defineEntity validation and mandatory expose", () => {
  it("rejects empty expose list", () => {
    expect(() =>
      defineEntity({
        name: "products",
        schema: productSchema,
        expose: [],
        adapter: createStubAdapter(),
      }),
    ).toThrow(TalvyError);

    try {
      defineEntity({
        name: "products",
        schema: productSchema,
        expose: [],
        adapter: createStubAdapter(),
      });
    } catch (err) {
      expect(isTalvyError(err)).toBe(true);
      if (isTalvyError(err)) {
        expect(err.code).toBe("INVALID_ENTITY");
        expect(err.httpStatus).toBe(400);
      }
    }
  });

  it("rejects invalid entity names", () => {
    expect(() =>
      defineEntity({
        name: "123-bad",
        schema: productSchema,
        expose: ["id", "name"],
        adapter: createStubAdapter(),
      }),
    ).toThrow(TalvyError);
  });

  it("rejects unknown or duplicate fields in expose", () => {
    const widerSchema: z.ZodObject<z.ZodRawShape> = productSchema;

    expect(() =>
      defineEntity({
        name: "products",
        schema: widerSchema,
        expose: ["id", "doesNotExist"],
        adapter: createStubAdapter(),
      }),
    ).toThrow(TalvyError);

    expect(() =>
      defineEntity({
        name: "products",
        schema: productSchema,
        expose: ["id", "name", "name"],
        adapter: createStubAdapter(),
      }),
    ).toThrow(TalvyError);
  });

  it("rejects exposing a nested object directly in base expose", () => {
    expect(() =>
      defineEntity({
        name: "products",
        schema: productSchema,
        expose: ["id", "supplier"],
        adapter: createStubAdapter(),
      }),
    ).toThrow(TalvyError);
  });

  it("requires primary key to be exposed and non-optional string/number/integer", () => {
    expect(() =>
      defineEntity({
        name: "products",
        schema: productSchema,
        expose: ["name", "price"],
        adapter: createStubAdapter(),
      }),
    ).toThrow(TalvyError);

    const optionalKeySchema = z.object({
      id: z.string().optional(),
      name: z.string(),
    });
    expect(() =>
      defineEntity({
        name: "items",
        schema: optionalKeySchema,
        expose: ["id", "name"],
        adapter: createStubAdapter(),
      }),
    ).toThrow(TalvyError);

    const nullableKeySchema = z.object({
      id: z.number().int().nullable(),
      name: z.string(),
    });
    expect(() =>
      defineEntity({
        name: "items",
        schema: nullableKeySchema,
        expose: ["id", "name"],
        adapter: createStubAdapter(),
      }),
    ).toThrow(TalvyError);

    const booleanKeySchema = z.object({
      id: z.boolean(),
      name: z.string(),
    });
    expect(() =>
      defineEntity({
        name: "items",
        schema: booleanKeySchema,
        expose: ["id", "name"],
        adapter: createStubAdapter(),
      }),
    ).toThrow(TalvyError);
  });

  it("supports custom string primary key", () => {
    const entity = defineEntity({
      name: "products",
      schema: productSchema,
      key: "sku",
      expose: ["sku", "name"],
      adapter: createStubAdapter(),
    });

    expect(entity.key).toBe("sku");
    expect(entity.keyKind).toBe("string");
    expect(entity.getPrimaryId({ sku: "SKU-42", name: "Cable" })).toBe("SKU-42");
    expect(entity.idsSchema.parse(["SKU-1", "SKU-2"])).toEqual(["SKU-1", "SKU-2"]);
    expect(() => entity.idsSchema.parse([123])).toThrow();
  });
});

describe("unexposed field stripping, blocking, and relation whitelisting", () => {
  const products = defineEntity({
    name: "products",
    description: "Catalog products",
    schema: productSchema,
    expose: ["id", "name", "category", "price", "stock", "inStock"],
    relations: {
      supplier: {
        expose: ["name", "country", "rating"],
      },
    },
    maxRows: 50,
    defaultLimit: 10,
    defaultOrderBy: { field: "price", direction: "asc" },
    adapter: createStubAdapter(),
  });

  it("strips unexposed base and relation fields when parsing rows", () => {
    const parsed = products.parseRow({
      id: 1,
      sku: "INTERNAL-SKU",
      name: "Mechanical Keyboard",
      category: "hardware",
      price: 129.5,
      stock: 15,
      inStock: true,
      costPrice: 45,
      internalNotes: "high margin item",
      supplier: {
        id: 99,
        name: "KeyCorp",
        country: "DE",
        rating: 4.8,
        bankAccount: "DE89370400440532013000",
        secretMargin: 0.65,
      },
    });

    expect(parsed).toEqual({
      id: 1,
      name: "Mechanical Keyboard",
      category: "hardware",
      price: 129.5,
      stock: 15,
      inStock: true,
      supplier: {
        name: "KeyCorp",
        country: "DE",
        rating: 4.8,
      },
    });
    expect("costPrice" in parsed).toBe(false);
    expect("internalNotes" in parsed).toBe(false);
    expect("sku" in parsed).toBe(false);
    const parsedSupplier = parsed["supplier"];
    expect(typeof parsedSupplier === "object" && parsedSupplier !== null).toBe(true);
    if (typeof parsedSupplier === "object" && parsedSupplier !== null) {
      expect("bankAccount" in parsedSupplier).toBe(false);
      expect("secretMargin" in parsedSupplier).toBe(false);
    }
  });

  it("preserves nullable relation handling on exposedSchema", () => {
    const parsed = products.parseRow({
      id: 2,
      name: "USB-C Hub",
      category: "accessories",
      price: 39,
      stock: 4,
      inStock: true,
      costPrice: 12,
      supplier: null,
    });

    expect(parsed["supplier"]).toBeNull();
  });

  it("infers field kinds and metadata for base and relation fields", () => {
    expect(products.fields["id"]).toMatchObject({
      path: "id",
      column: "id",
      relationName: null,
      kind: "integer",
      allowedOps: ["eq", "gte", "lte"],
    });
    expect(products.fields["name"]).toMatchObject({
      path: "name",
      column: "name",
      relationName: null,
      kind: "string",
      allowedOps: ["eq", "contains"],
    });
    expect(products.fields["price"]).toMatchObject({
      path: "price",
      kind: "number",
      allowedOps: ["eq", "gte", "lte"],
    });
    expect(products.fields["inStock"]).toMatchObject({
      path: "inStock",
      kind: "boolean",
      allowedOps: ["eq"],
    });
    expect(products.fields["supplier.name"]).toMatchObject({
      path: "supplier.name",
      column: "name",
      relationName: "supplier",
      kind: "string",
      allowedOps: ["eq", "contains"],
    });
    expect(products.fields["supplier.rating"]).toMatchObject({
      path: "supplier.rating",
      column: "rating",
      relationName: "supplier",
      kind: "number",
      allowedOps: ["eq", "gte", "lte"],
    });
    expect(products.fields["costPrice"]).toBeUndefined();
    expect(products.fields["supplier.bankAccount"]).toBeUndefined();
  });

  it("rejects invalid relation configurations", () => {
    expect(() =>
      defineEntity({
        name: "products",
        schema: productSchema,
        expose: ["id", "name"],
        relations: {
          unknownRelation: { expose: ["name"] },
        },
        adapter: createStubAdapter(),
      }),
    ).toThrow(TalvyError);

    expect(() =>
      defineEntity({
        name: "products",
        schema: productSchema,
        expose: ["id", "name"],
        relations: {
          supplier: { expose: [] },
        },
        adapter: createStubAdapter(),
      }),
    ).toThrow(TalvyError);

    expect(() =>
      defineEntity({
        name: "products",
        schema: productSchema,
        expose: ["id", "name"],
        relations: {
          supplier: { expose: ["nonExistent"] },
        },
        adapter: createStubAdapter(),
      }),
    ).toThrow(TalvyError);

    expect(() =>
      defineEntity({
        name: "products",
        schema: productSchema,
        expose: ["id", "name"],
        relations: {
          sku: { expose: ["length"] },
        },
        adapter: createStubAdapter(),
      }),
    ).toThrow(TalvyError);
  });

  it("strictly blocks filters, sorts, and aggregates on unexposed fields", () => {
    expect(() => products.parseFilter({ costPrice_lte: 50 })).toThrow(TalvyError);
    expect(() => products.parseFilter({ internalNotes_contains: "margin" })).toThrow(TalvyError);
    expect(() => products.parseFilter({ supplier_bankAccount: "DE89" })).toThrow(TalvyError);
    expect(() => products.parseFilter({ orderBy: "costPrice:asc" })).toThrow(TalvyError);
    expect(() => products.parseFilter({ orderBy: "supplier.bankAccount:desc" })).toThrow(
      TalvyError,
    );
    expect(() => products.parseFilter({ aggregate: "sum_costPrice" })).toThrow(TalvyError);
    expect(() => products.parseFilter({ aggregate: "sum_name" })).toThrow(TalvyError);
    expect(() => products.parseOrderBy("costPrice:desc")).toThrow(TalvyError);
    expect(() => products.parseAggregate("avg_costPrice")).toThrow(TalvyError);
  });

  it("parses valid filters, orderBy, limit, and aggregate specs", () => {
    const query = products.parseFilter({
      name_contains: "Keyboard",
      category: "hardware",
      price_gte: 50,
      price_lte: 200,
      inStock: true,
      supplier_country: "DE",
      supplier_rating_gte: 4.5,
      orderBy: "supplier.rating:desc",
      limit: 25,
      aggregate: "sum_price",
    });

    expect(query).toEqual({
      filters: {
        name_contains: "Keyboard",
        category: "hardware",
        price_gte: 50,
        price_lte: 200,
        inStock: true,
        supplier_country: "DE",
        supplier_rating_gte: 4.5,
      },
      orderBy: { field: "supplier.rating", direction: "desc" },
      limit: 25,
      offset: 0,
      aggregate: { kind: "sum", field: "price" },
      aggregateName: "sum_price",
    });

    const defaults = products.parseFilter();
    expect(defaults).toEqual({
      filters: {},
      orderBy: { field: "price", direction: "asc" },
      limit: 10,
      offset: 0,
      aggregate: { kind: "count" },
      aggregateName: "count",
    });
  });

  it("enforces limit minimum and integer constraint, and clamps limit above maxRows", () => {
    expect(() => products.parseFilter({ limit: 0 })).toThrow(TalvyError);
    expect(products.parseFilter({ limit: 51 }).limit).toBe(50);
    expect(products.parseFilter({ limit: 500 }).limit).toBe(50);
    expect(() => products.parseFilter({ limit: 5.5 })).toThrow(TalvyError);
  });

  it("enforces explicit filter allowlists when config.filters is specified", () => {
    const restricted = defineEntity({
      name: "products",
      schema: productSchema,
      expose: ["id", "name", "price"],
      filters: {
        price: ["gte", "lte"],
        name: ["contains"],
      },
      adapter: createStubAdapter(),
    });

    expect(restricted.parseFilter({ price_gte: 10, name_contains: "pro" }).filters).toEqual({
      price_gte: 10,
      name_contains: "pro",
    });
    expect(() => restricted.parseFilter({ price: 10 })).toThrow(TalvyError);
    expect(() => restricted.parseFilter({ name: "pro" })).toThrow(TalvyError);
    expect(() => restricted.parseFilter({ id: 1 })).toThrow(TalvyError);

    expect(() =>
      defineEntity({
        name: "products",
        schema: productSchema,
        expose: ["id", "name", "price"],
        filters: {
          price: ["contains"],
        },
        adapter: createStubAdapter(),
      }),
    ).toThrow(TalvyError);

    expect(() =>
      defineEntity({
        name: "products",
        schema: productSchema,
        expose: ["id", "name"],
        filters: {
          costPrice: ["lte"],
        },
        adapter: createStubAdapter(),
      }),
    ).toThrow(TalvyError);
  });
});

describe("action parameter schemas and tool descriptors", () => {
  const productsWithActions = defineEntity({
    name: "products",
    description: "Storefront catalog",
    schema: productSchema,
    expose: ["id", "name", "price", "inStock"],
    relations: {
      supplier: {
        expose: ["name"],
      },
    },
    maxRows: 25,
    adapter: createStubAdapter(),
    actions: {
      addToCart: defineAction({
        risk: "reversible",
        description: "Add selected products to the active cart",
        params: {
          quantity: z.number().int().min(1).max(10),
          note: z.string().max(120).exactOptional(),
        },
        authorize: ({ ctx, params }) => ctx.roles.includes("buyer") && params.quantity > 0,
        guard: ({ rows }) =>
          rows.length > 0 ? { ok: true } : { ok: false, reason: "No rows selected" },
        summarize: ({ rows, params }) => `Add ${rows.length} items (qty ${params.quantity})`,
        execute: async ({ ids, params }) => ({
          addedIds: ids,
          quantity: params.quantity,
        }),
      }),
      checkout: {
        risk: "irreversible",
        description: "Place a binding purchase order",
        authorize: ({ ctx }) => ctx.roles.includes("buyer"),
        summarize: ({ rows }) => `Checkout ${rows.length} items`,
        execute: async ({ ids, tx }) => ({
          orderedIds: ids,
          txId: tx.txId,
        }),
      },
    },
  });

  it("compiles strict per-action parameter schemas and validates on invocation", async () => {
    const addSchema = productsWithActions.actionSchemas["addToCart"];
    const checkoutSchema = productsWithActions.actionSchemas["checkout"];
    expect(addSchema).toBeDefined();
    expect(checkoutSchema).toBeDefined();

    expect(addSchema?.parse({ quantity: 2 })).toEqual({ quantity: 2 });
    expect(addSchema?.parse({ quantity: 2, note: "Gift wrap" })).toEqual({
      quantity: 2,
      note: "Gift wrap",
    });
    expect(() => addSchema?.parse({ quantity: 0 })).toThrow();
    expect(() => addSchema?.parse({ quantity: 2, unknownParam: true })).toThrow();

    expect(checkoutSchema?.parse({})).toEqual({});
    expect(() => checkoutSchema?.parse({ extra: 1 })).toThrow();

    const addAction = productsWithActions.actions["addToCart"];
    expect(addAction).toBeDefined();
    if (addAction !== undefined) {
      expect(
        await addAction.authorize({
          ctx: sampleCtx,
          rows: [{ id: 1, name: "Mouse", price: 25, inStock: true }],
          params: { quantity: 3 },
        }),
      ).toBe(true);

      expect(
        addAction.summarize?.({
          ctx: sampleCtx,
          rows: [{ id: 1, name: "Mouse", price: 25, inStock: true }],
          params: { quantity: 3 },
        }),
      ).toBe("Add 1 items (qty 3)");

      expect(
        await addAction.execute({
          ctx: sampleCtx,
          rows: [{ id: 1, name: "Mouse", price: 25, inStock: true }],
          ids: [1],
          params: { quantity: 3 },
          idempotencyKey: "rcpt_1",
          tx: { txId: "tx_9" },
        }),
      ).toEqual({ addedIds: [1], quantity: 3 });

      expect(() =>
        addAction.authorize({
          ctx: sampleCtx,
          rows: [],
          params: { quantity: 999 },
        }),
      ).toThrow(TalvyError);
    }
  });

  it("generates static tool descriptors with clean JSON Schemas and zero unexposed leakage", () => {
    const tools = buildEntityToolDescriptors(productsWithActions);
    expect(tools.map((t) => t.name)).toEqual([
      "products_select",
      "products_act",
    ]);
    expect(tools.map((t) => t.kind)).toEqual(["select", "act"]);

    const selectTool = tools[0];
    expect(selectTool).toBeDefined();
    if (selectTool !== undefined) {
      expect(selectTool.jsonSchema["type"]).toBe("object");
      expect(selectTool.jsonSchema["additionalProperties"]).toBe(false);
      const serialized = JSON.stringify(selectTool.jsonSchema) + "\n" + selectTool.description;
      expect(serialized).toContain("price");
      expect(serialized).toContain("supplier.name");
      expect(serialized).not.toContain("costPrice");
      expect(serialized).not.toContain("internalNotes");
      expect(serialized).not.toContain("bankAccount");
      expect(serialized).not.toContain("secretMargin");
    }

    const actTool = tools[1];
    expect(actTool).toBeDefined();
    if (actTool !== undefined) {
      expect(actTool.jsonSchema["additionalProperties"]).toBe(false);
      expect(
        actTool.inputSchema.parse({
          ref: "r1",
          action: "addToCart",
          params: { quantity: 2 },
        }),
      ).toEqual({
        ref: "r1",
        action: "addToCart",
        params: { quantity: 2 },
      });
      expect(
        actTool.inputSchema.parse({
          ids: [1, 2],
          action: "checkout",
        }),
      ).toEqual({
        ids: [1, 2],
        action: "checkout",
      });
      expect(
        actTool.inputSchema.parse({
          where: { name: "Keyboard" },
          expect: "unique",
          action: "addToCart",
          params: { quantity: 1 },
        }),
      ).toEqual({
        where: { name: "Keyboard" },
        expect: "unique",
        action: "addToCart",
        params: { quantity: 1 },
      });
      expect(() =>
        actTool.inputSchema.parse({
          ref: "r1",
          action: "deleteAll",
        }),
      ).toThrow();
      expect(() =>
        actTool.inputSchema.parse({
          ids: [],
          action: "checkout",
        }),
      ).toThrow();
    }
  });

  it("omits action tools for read-only entities", () => {
    const readOnly = defineEntity({
      name: "catalog",
      schema: productSchema,
      expose: ["id", "name"],
      adapter: createStubAdapter(),
    });
    const readOnlyTools = buildEntityToolDescriptors(readOnly);
    expect(readOnlyTools.map((t) => t.name)).toEqual(["catalog_select"]);
  });
});

describe("client-safe error and protocol schemas", () => {
  it("formats TalvyError public JSON without leaking internal details", () => {
    const err = new TalvyError("CONFIRMATION_EXPIRED", "Confirmation token has expired", {
      details: { secretSql: "SELECT * FROM internal" },
    });

    expect(err.httpStatus).toBe(410);
    expect(err.details).toEqual({ secretSql: "SELECT * FROM internal" });
    expect(err.toPublicJson()).toEqual({
      error: {
        code: "CONFIRMATION_EXPIRED",
        message: "Confirmation token has expired",
      },
    });
  });

  it("validates card descriptors, action execution results, confirmations, and telemetry", () => {
    const confirmation = pendingConfirmationViewSchema.parse({
      confirmationId: "conf_1",
      entity: "products",
      action: "checkout",
      summary: "Checkout 2 items",
      ids: [1, 2],
      total: 199.98,
      expiresAt: "2026-12-22T00:30:00.000Z",
    });

    const card = cardDescriptorSchema.parse({
      kind: "talvy_card",
      entity: "products",
      query: { price_lte: 150 },
      rows: [{ id: 1, name: "Keyboard", price: 129.5 }],
      ids: [1],
      total: 129.5,
      aggregate: { kind: "sum", field: "price" },
      count: 1,
      ref: "sel_abc",
      pendingConfirmation: confirmation,
    });

    const executed = actionExecutionResultSchema.parse({
      status: "executed",
      done: true,
      receiptId: "rcpt_1",
      entity: "products",
      action: "addToCart",
      ids: [1],
      total: 129.5,
      data: { quantity: 1 },
      card,
    });
    expect(executed.status).toBe("executed");

    const awaiting = actionExecutionResultSchema.parse({
      status: "awaiting_human_confirmation",
      done: false,
      confirmation,
      card,
    });
    expect(awaiting.status).toBe("awaiting_human_confirmation");

    const rejected = actionExecutionResultSchema.parse({
      status: "guard_rejected",
      done: false,
      reason: "Insufficient stock",
      total: 0,
    });
    expect(rejected.status).toBe("guard_rejected");

    const telemetry = talvyTelemetrySchema.parse({
      llmInferences: 2,
      llmTokens: 840,
      zeroInferenceActions: 3,
      sqlQueries: 4,
      lastEventAt: null,
    });
    expect(telemetry.zeroInferenceActions).toBe(3);
  });
});

describe("lazy relations, cardinality one/many, parseExpandedRelation, and expand tool", () => {
  const reviewSchema = z.object({
    id: z.number().int(),
    rating: z.number().int(),
    comment: z.string(),
    authorEmail: z.string(),
    moderationSecret: z.string(),
  });

  const productWithLazySchema = z.object({
    id: z.number().int(),
    name: z.string(),
    price: z.number(),
    supplier: supplierSchema.nullable(),
    reviews: z.array(reviewSchema),
  });

  it("supports lazy one-to-one and one-to-many relations, metadata, and strict stripping", () => {
    const entity = defineEntity({
      name: "products",
      schema: productWithLazySchema,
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
          maxItemsPerParent: 5,
        },
      },
      optimization: {
        maxResponseTokens: 1500,
        deduplicate: true,
      },
      adapter: createStubAdapter(),
    });

    expect(entity.lazyRelationNames).toEqual(["supplier", "reviews"]);
    expect(entity.relationMeta["supplier"]).toMatchObject({
      name: "supplier",
      expose: ["name", "country"],
      lazy: true,
      cardinality: "one",
      maxItemsPerParent: 10,
    });
    expect(entity.relationMeta["reviews"]).toMatchObject({
      name: "reviews",
      expose: ["id", "rating", "comment"],
      lazy: true,
      cardinality: "many",
      maxItemsPerParent: 5,
    });
    expect(entity.optimization).toEqual({
      maxResponseTokens: 1500,
      deduplicate: true,
    });

    // Omitted lazy relations must pass parseRow cleanly.
    expect(
      entity.parseRow({
        id: 1,
        name: "Keyboard",
        price: 120,
      }),
    ).toEqual({
      id: 1,
      name: "Keyboard",
      price: 120,
    });

    // "one" relation remains filterable/sortable; "many" relation must NOT enter flat filter/order/aggregate specs.
    // Projecting a lazy "one" relation dot-path auto-includes the lazy relation instead of returning null.
    expect(entity.fields["supplier.name"]).toBeDefined();
    expect(entity.filterRules["supplier_name"]).toBeDefined();
    expect(entity.parseFilter({ fields: ["id", "supplier.name"] })).toMatchObject({
      fields: ["id"],
      include: ["supplier"],
      relationFields: { supplier: ["name"] },
    });
    expect(entity.fields["reviews.rating"]).toBeUndefined();
    expect(entity.filterRules["reviews_rating"]).toBeUndefined();
    expect(entity.aggregateSpecs["sum_reviews.rating"]).toBeUndefined();
    expect(() => entity.parseFilter({ reviews_rating_gte: 4 })).toThrow(TalvyError);
    expect(() => entity.parseOrderBy("reviews.rating:desc")).toThrow(TalvyError);

    // parseExpandedRelation strips unexposed child fields for both "one" and "many".
    expect(
      entity.parseExpandedRelation("supplier", {
        id: 50,
        name: "KeyCorp",
        country: "DE",
        rating: 4.9,
        bankAccount: "SECRET",
        secretMargin: 0.7,
      }),
    ).toEqual({
      name: "KeyCorp",
      country: "DE",
    });
    expect(entity.parseExpandedRelation("supplier", null)).toBeNull();

    expect(
      entity.parseExpandedRelation("reviews", [
        {
          id: 10,
          rating: 5,
          comment: "Solid switches",
          authorEmail: "alice@example.com",
          moderationSecret: "flagged=false",
        },
      ]),
    ).toEqual([
      {
        id: 10,
        rating: 5,
        comment: "Solid switches",
      },
    ]);

    expect(() => entity.parseExpandedRelation("reviews", { id: 10 })).toThrow(TalvyError);
    expect(() => entity.parseExpandedRelation("unknownRel", [])).toThrow(TalvyError);
  });

  it("rejects invalid cardinality, maxItemsPerParent, and optimization values", () => {
    expect(() =>
      defineEntity({
        name: "products",
        schema: productWithLazySchema,
        expose: ["id", "name"],
        relations: {
          supplier: {
            expose: ["name"],
            cardinality: "many",
          },
        },
        adapter: createStubAdapter(),
      }),
    ).toThrow(TalvyError);

    expect(() =>
      defineEntity({
        name: "products",
        schema: productWithLazySchema,
        expose: ["id", "name"],
        relations: {
          reviews: {
            expose: ["id"],
            cardinality: "one",
          },
        },
        adapter: createStubAdapter(),
      }),
    ).toThrow(TalvyError);

    for (const invalidCap of [0, -1, 101, 2.5]) {
      expect(() =>
        defineEntity({
          name: "products",
          schema: productWithLazySchema,
          expose: ["id", "name"],
          relations: {
            reviews: {
              expose: ["id"],
              cardinality: "many",
              maxItemsPerParent: invalidCap,
            },
          },
          adapter: createStubAdapter(),
        }),
      ).toThrow(TalvyError);
    }

    expect(() =>
      defineEntity({
        name: "products",
        schema: productWithLazySchema,
        expose: ["id", "name"],
        optimization: { maxResponseTokens: 0 },
        adapter: createStubAdapter(),
      }),
    ).toThrow(TalvyError);
  });

  it("adds include/limitPerParent/ref to select descriptor only when lazy relations are declared", () => {
    const eagerOnly = defineEntity({
      name: "products",
      schema: productWithLazySchema,
      expose: ["id", "name"],
      relations: {
        supplier: { expose: ["name"], lazy: false },
      },
      adapter: createStubAdapter(),
    });
    const eagerDescriptors = buildEntityToolDescriptors(eagerOnly);
    expect(eagerDescriptors.map((t) => t.name)).toEqual(["products_select"]);
    expect(eagerDescriptors[0]?.jsonSchema["properties"]).not.toHaveProperty("include");

    const withLazy = defineEntity({
      name: "products",
      schema: productWithLazySchema,
      expose: ["id", "name"],
      relations: {
        supplier: { expose: ["name"], lazy: false },
        reviews: { expose: ["id", "rating"], lazy: true, cardinality: "many" },
      },
      adapter: createStubAdapter(),
    });

    const descriptors = buildEntityToolDescriptors(withLazy);
    expect(descriptors.map((t) => t.name)).toEqual(["products_select"]);
    const selectTool = descriptors[0];
    expect(selectTool).toBeDefined();
    if (selectTool !== undefined) {
      expect(selectTool.description).toContain("include: reviews");
      expect(selectTool.jsonSchema["additionalProperties"]).toBe(false);
      expect(selectTool.jsonSchema["properties"]).toHaveProperty("include");
      expect(selectTool.jsonSchema["properties"]).toHaveProperty("limitPerParent");
      expect(selectTool.jsonSchema["properties"]).toHaveProperty("ref");
      expect(
        selectTool.inputSchema.parse({
          include: ["reviews"],
          limitPerParent: 5,
        }),
      ).toEqual({
        include: ["reviews"],
        limitPerParent: 5,
      });
      expect(() =>
        selectTool.inputSchema.parse({
          include: ["reviews"],
          limitPerParent: 101,
        }),
      ).toThrow();
    }
  });
});

it("enforces the same relation and operator permissions for both filter spellings", () => {
  const entity = defineEntity({
    name: "products", schema: productSchema, expose: ["id", "name"],
    relations: { supplier: { expose: ["name", "country"] } },
    filters: { "supplier.name": ["gte", "lt"] },
    adapter: createStubAdapter(),
  });
  for (const spec of [{ country: "DE" }, { secretMargin: 1 }, { name: { gt: "A" } }, { name: { lt: "Z", eq: "A" } }]) {
    const flat = Object.fromEntries(Object.entries(spec).map(([field, value]) => ["supplier." + field, value]));
    for (const where of [{ supplier: spec }, flat]) {
      expect(() => entity.parseFilter({ where })).toThrow(TalvyError);
    }
  }
  expect(entity.parseFilter({ where: { supplier: { name: { gte: "A", lt: "Z" } } } }))
    .toEqual(entity.parseFilter({ where: { "supplier.name": { gte: "A", lt: "Z" } } }));
  for (const input of [
    { groupBy: "supplier.secretMargin" }, { groupBy: "name", aggregate: "sum_costPrice" },
    { groupBy: "name", orderBy: "costPrice" }, { groupBy: "name", include: ["supplier"] },
  ]) expect(() => entity.parseFilter(input)).toThrow(TalvyError);
});

it("validates a text range using the field's normalized value", () => {
  const entity = defineEntity({
    name: "products", schema: productSchema.extend({ name: z.string().trim() }),
    expose: ["id", "name"], adapter: createStubAdapter(),
  });
  expect(entity.parseWhere({ name: { gte: " A " } })).toMatchObject([{ value: "A" }]);
  expect(() => entity.parseWhere({ name: { lt: " 2026-02-30 " } })).toThrow(TalvyError);
});
