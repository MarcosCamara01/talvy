import { describe, expect, it } from "vitest";
import { z } from "zod";
import {
  TalvyError,
  formatEntityCatalogLine,
  defineEntity,
  resolveFilterConditions,
  type EntityAdapter,
} from "../src/index.js";

const supplierSchema = z.object({
  id: z.number().int(),
  name: z.string(),
  tier: z.enum(["gold", "silver"]),
});

const reviewSchema = z.object({
  id: z.number().int(),
  authorName: z.string(),
  rating: z.number().int(),
  comment: z.string(),
});

const productSchema = z.object({
  id: z.number().int(),
  name: z.string(),
  category: z.enum(["audio", "keyboards", "displays"]),
  priceCents: z.number().int(),
  stock: z.number().int(),
  status: z.literal("active").optional(),
  supplier: supplierSchema.nullable(),
  reviews: z.array(reviewSchema).optional(),
});

const stubAdapter: EntityAdapter<Record<string, unknown>, null> = {
  select: async () => ({ rows: [], ids: [], total: 0, sqlQueries: 1 }),
  loadByIds: async () => [],
  transaction: async (fn) => fn(null),
};

describe("enum propagation, computed fields, structured where, and projection", () => {
  const products = defineEntity({
    name: "products",
    schema: productSchema,
    expose: ["id", "name", "category", "stock", "status"],
    computed: {
      priceUsd: {
        schema: z.number(),
        from: ["priceCents"],
        compute: (row) => Number(row["priceCents"]) / 100,
        mapFilter: {
          column: "priceCents",
          toSourceValue: (usd) => Math.round(Number(usd) * 100),
          fromAggregate: (cents) => Math.round(cents) / 100,
        },
      },
      invertedScore: {
        schema: z.number(),
        from: ["stock"],
        compute: (row) => -Number(row["stock"]),
        mapFilter: {
          column: "stock",
          toSourceValue: (val) => -Number(val),
          ascending: false,
        },
      },
      label: {
        schema: z.string(),
        from: ["name", "category"],
        compute: (row) => `${String(row["name"])} (${String(row["category"])})`,
      },
    },
    relations: {
      supplier: { expose: ["id", "name", "tier"] },
      reviews: {
        expose: ["id", "authorName", "rating", "comment"],
        cardinality: "many",
        lazy: true,
        maxItemsPerParent: 5,
      },
    },
    adapter: stubAdapter,
  });

  it("resolves an ID alias only when the exposed foreign key permits that filter", () => {
    const make = (filterable: boolean) => defineEntity({
      name: "items", adapter: stubAdapter,
      schema: productSchema.extend({ supplierId: z.number().int() }),
      expose: ["id", "supplierId"],
      relations: { supplier: { expose: ["name"], localIdField: "supplierId" } },
      filters: filterable ? { supplierId: ["eq"] } : { id: ["eq"] },
    });
    const nested = { supplier: { id: 2 } };
    expect(make(true).parseWhere(nested)).toEqual(make(true).parseWhere({ supplierId: 2 }));
    expect(() => make(false).parseWhere(nested)).toThrow(TalvyError);
    expect(() => make(true).parseWhere({ ...nested, supplierId: 1 })).toThrow(TalvyError);
    expect(() => make(true).parseWhere({ supplier: { id: { gt: 1 } } })).toThrow(TalvyError);
    expect(formatEntityCatalogLine(make(false))).toContain("supplierId(output only)");
  });

  it("shows which fields can only be returned and accepts local timestamps", () => {
    expect(formatEntityCatalogLine(products)).toContain("label(output only)");
    expect(formatEntityCatalogLine(products)).not.toContain("priceUsd(output only)");
    expect(products.parseWhere({ name: { gt: "2026-12-16T13:00", lt: "2026-12-16T15:00" } })).toHaveLength(2);
    expect(() => products.parseWhere({ label: true })).toThrow(TalvyError);
    expect(() => products.parseWhere({ name: { gt: 2 } })).toThrow(TalvyError);
  });

  it("propagates enum and literal values into FieldMetadata for base and one-relation fields", () => {
    expect(products.fields["category"]?.enumValues).toEqual(["audio", "keyboards", "displays"]);
    expect(products.fields["status"]?.enumValues).toEqual(["active"]);
    expect(products.fields["supplier.tier"]?.enumValues).toEqual(["gold", "silver"]);
    expect(products.fields["name"]?.enumValues).toBeUndefined();
  });

  it("registers computed fields with mapFilter as filterable, sortable, and aggregatable while keeping read-only computed fields read-only", () => {
    expect(products.fields["priceUsd"]).toMatchObject({
      path: "priceUsd",
      kind: "number",
      computed: true,
      whereOps: ["eq", "gt", "gte", "lt", "lte", "in"],
    });
    expect(products.fields["label"]).toMatchObject({
      path: "label",
      kind: "string",
      computed: true,
      allowedOps: [],
      whereOps: [],
    });

    expect(products.parseOrderBy("priceUsd:asc")).toEqual({ field: "priceUsd", direction: "asc" });
    expect(products.parseAggregate("sum_priceUsd")).toEqual({ kind: "sum", field: "priceUsd" });
    expect(() => products.parseOrderBy("label:asc")).toThrow(TalvyError);
    expect(() => products.parseWhere({ label: "foo" })).toThrow(TalvyError);
  });

  it("parses structured where with scalar shorthand, gt/lt/gte/lte/contains/in, relation paths, and computed pushdown", () => {
    const conditions = products.parseWhere({
      category: "audio",
      stock: { gt: 0 },
      priceUsd: { gte: 50, lt: 200 },
      "supplier.tier": { in: ["gold", "silver"] },
      invertedScore: { lt: -5 },
    });

    expect(conditions).toEqual([
      { path: "category", column: "category", relationName: null, operator: "eq", kind: "string", value: "audio" },
      { path: "stock", column: "stock", relationName: null, operator: "gt", kind: "integer", value: 0 },
      {
        path: "priceUsd",
        column: "priceUsd",
        relationName: null,
        operator: "gte",
        kind: "number",
        value: 50,
        sourceColumn: "priceCents",
        sourceValue: 5000,
      },
      {
        path: "priceUsd",
        column: "priceUsd",
        relationName: null,
        operator: "lt",
        kind: "number",
        value: 200,
        sourceColumn: "priceCents",
        sourceValue: 20000,
      },
      {
        path: "supplier.tier",
        column: "tier",
        relationName: "supplier",
        operator: "in",
        kind: "string",
        value: ["gold", "silver"],
      },
      {
        path: "invertedScore",
        column: "invertedScore",
        relationName: null,
        operator: "gt",
        kind: "number",
        value: -5,
        sourceColumn: "stock",
        sourceValue: 5,
      },
    ]);

    // Invalid enum value is rejected at boundary.
    expect(() => products.parseWhere({ category: "invalid" })).toThrow(TalvyError);
    // Unexposed column priceCents is rejected.
    expect(() => products.parseWhere({ priceCents: { lt: 20000 } })).toThrow(TalvyError);
    // Empty operator object is rejected.
    expect(() => products.parseWhere({ stock: {} })).toThrow(TalvyError);

    // Flat filters on computed field resolve cleanly via resolveFilterConditions too.
    const flat = products.parseFilter({ priceUsd_lte: 150 });
    expect(resolveFilterConditions(products, flat.filters, flat.conditions)).toEqual([
      {
        path: "priceUsd",
        column: "priceUsd",
        relationName: null,
        operator: "lte",
        kind: "number",
        value: 150,
        sourceColumn: "priceCents",
        sourceValue: 15000,
      },
    ]);
  });

  it("parses fields projection, auto-includes lazy relation subfields, and validates projected rows", () => {
    const parsed = products.parseFilter({
      where: { category: "keyboards", priceUsd: { lt: 180 } },
      fields: ["name", "priceUsd", "supplier.name", "reviews.authorName", "reviews.rating"],
      limit: 1,
    });

    expect(parsed.fields).toEqual(["name", "priceUsd", "supplier.name"]);
    expect(parsed.include).toEqual(["reviews"]);
    expect(parsed.relationFields).toEqual({ reviews: ["authorName", "rating"] });

    expect(
      products.parseProjectedRow(
        {
          id: 999,
          name: "Ember Keyboard",
          priceUsd: 100.5,
          stock: 10,
          supplier: { id: 1, name: "Meridian", tier: "gold" },
        },
        ["name", "priceUsd", "supplier.name"],
      ),
    ).toEqual({
      name: "Ember Keyboard",
      priceUsd: 100.5,
      supplier: { name: "Meridian" },
    });

    expect(
      products.parseExpandedRelation(
        "reviews",
        [{ id: 1, authorName: "Amara", rating: 5, comment: "Great", secret: "nope" }],
        ["authorName", "rating"],
      ),
    ).toEqual([{ authorName: "Amara", rating: 5 }]);

    expect(() => products.parseFilter({ fields: ["priceCents"] })).toThrow(TalvyError);
    expect(() => products.parseFilter({ fields: ["name", "name"] })).toThrow(TalvyError);

    // Eager relation passed in `include` is accepted gracefully; unknown relations still throw.
    const eagerIncludeOnly = products.parseFilter({ include: ["supplier"] });
    expect(eagerIncludeOnly.include).toBeUndefined();
    const eagerIncludeWithFields = products.parseFilter({
      fields: ["name"],
      include: ["supplier"],
    });
    expect(eagerIncludeWithFields.include).toBeUndefined();
    expect(eagerIncludeWithFields.fields).toEqual([
      "name",
      "supplier.id",
      "supplier.name",
      "supplier.tier",
    ]);
    expect(() => products.parseFilter({ include: ["nonexistent"] })).toThrow(TalvyError);
  });

  it("rejects computed field collisions and invalid declarations", () => {
    expect(() =>
      defineEntity({
        name: "bad",
        schema: productSchema,
        expose: ["id", "name"],
        computed: {
          name: { schema: z.string(), from: ["name"], compute: () => "x" },
        },
        adapter: stubAdapter,
      }),
    ).toThrow(TalvyError);

    expect(() =>
      defineEntity({
        name: "bad",
        schema: productSchema,
        expose: ["id", "name"],
        computed: {
          empty: { schema: z.string(), from: [], compute: () => "x" },
        },
        adapter: stubAdapter,
      }),
    ).toThrow(TalvyError);
  });

  it("disables numeric aggregates on computed fields that omit fromAggregate", () => {
    const noAgg = defineEntity({
      name: "products_no_agg",
      schema: productSchema,
      expose: ["id", "name"],
      computed: {
        priceUsd: {
          schema: z.number(),
          from: ["priceCents"],
          compute: (row) => Number(row["priceCents"]) / 100,
          mapFilter: {
            column: "priceCents",
            toSourceValue: (v) => Math.round(Number(v) * 100),
          },
        },
      },
      adapter: stubAdapter,
    });

    expect(() => noAgg.parseFilter({ aggregate: "min_priceUsd" })).toThrow(TalvyError);
    expect(() => noAgg.parseFilter({ aggregate: "sum_priceUsd" })).toThrow(TalvyError);
    expect(noAgg.parseFilter({ orderBy: "priceUsd:asc", aggregate: "count" }).aggregate).toEqual({
      kind: "count",
    });
  });

  it("rejects computed.mapFilter.column overlapping privateColumns with INVALID_ENTITY", () => {
    expect(() =>
      defineEntity({
        name: "secret_prices",
        schema: productSchema,
        expose: ["id", "name"],
        privateColumns: ["priceCents"],
        computed: {
          priceUsd: {
            schema: z.number(),
            from: ["priceCents"],
            compute: (row) => Number(row["priceCents"]) / 100,
            mapFilter: {
              column: "priceCents",
              toSourceValue: (usd) => Math.round(Number(usd) * 100),
            },
          },
        },
        adapter: stubAdapter,
      }),
    ).toThrowError(expect.objectContaining({ code: "INVALID_ENTITY" }));

    // Read-only computed field without mapFilter may still derive from a private column.
    expect(() =>
      defineEntity({
        name: "redacted_prices",
        schema: productSchema,
        expose: ["id", "name"],
        privateColumns: ["priceCents"],
        computed: {
          tier: {
            schema: z.string(),
            from: ["priceCents"],
            compute: (row) => (Number(row["priceCents"]) > 5000 ? "high" : "low"),
          },
        },
        adapter: stubAdapter,
      }),
    ).not.toThrow();
  });
});
