import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import {
  STANDALONE_ENTITY,
  TalvyError,
  createDiscoveryHandler,
  createDiscoveryManifest,
  createMemorySessionStore,
  createSourceEntity,
  createTalvyRuntime,
  defineAction,
  defineEntity,
  defineStandaloneAction,
  renderLlmsMarkdown,
  type TalvyContext,
} from "../src/index.js";
import { createTalvyFetchHandler, createTalvyWellKnownFetchHandler } from "../src/http.js";

interface StoreCtx extends TalvyContext {
  readonly role: "customer" | "admin";
}

const customerCtx: StoreCtx = {
  tenantId: "store_a",
  userId: "alice",
  sessionId: "sess_alice",
  roles: ["customer"],
  role: "customer",
};

const otherCustomerCtx: StoreCtx = {
  tenantId: "store_a",
  userId: "bob",
  sessionId: "sess_bob",
  roles: ["customer"],
  role: "customer",
};

function buildHybridEcommerceRuntime(options?: { readonly toolMode?: "compact" | "entity" }) {
  const productListSpy = vi.fn();
  const productExpandSpy = vi.fn();
  const products = createSourceEntity({
    name: "products",
    description: "Public storefront catalog",
    access: "public",
    schema: z.object({
      id: z.string(),
      name: z.string(),
      priceCents: z.number().int(),
      published: z.boolean(),
      reviews: z.array(z.object({ id: z.string(), rating: z.number().int(), body: z.string() })),
      supplierNotes: z.array(z.object({ id: z.string(), internalCost: z.number() })),
      privateSupplier: z
        .object({ id: z.string(), internalCost: z.number().int(), vendorCode: z.string() })
        .nullable(),
    }),
    expose: ["id", "name", "priceCents"],
    filters: {
      name: ["contains"],
      priceCents: ["lte", "gte"],
      "privateSupplier.internalCost": ["eq", "gte", "lte"],
    },
    relations: {
      reviews: {
        access: "public",
        cardinality: "many",
        lazy: true,
        expose: ["id", "rating", "body"],
      },
      supplierNotes: {
        // Private relation on a public entity: visible only to authenticated sessions.
        cardinality: "many",
        lazy: true,
        expose: ["id", "internalCost"],
      },
      privateSupplier: {
        // Private lazy one-relation on a public entity: aggregates & filters stay private.
        cardinality: "one",
        lazy: true,
        expose: ["id", "internalCost", "vendorCode"],
      },
    },
    scope: (ctx: StoreCtx | null) => ({ includeDrafts: ctx?.role === "admin" }),
    source: {
      list: async ({ scope }) => {
        productListSpy();
        const all = [
          {
            id: "p1",
            name: "Oak Desk",
            priceCents: 45000,
            published: true,
            privateSupplier: { id: "sup1", internalCost: 12000, vendorCode: "SUP-SECRET" },
          },
          {
            id: "p2",
            name: "Draft Lamp",
            priceCents: 9900,
            published: false,
            privateSupplier: { id: "sup2", internalCost: 3000, vendorCode: "SUP-DRAFT" },
          },
        ];
        return scope.includeDrafts ? all : all.filter((item) => item.published);
      },
      expand: async ({ relation, parentIds }) => {
        productExpandSpy(relation);
        if (relation === "reviews") {
          return Object.fromEntries(
            parentIds.map((id) => [
              String(id),
              [{ id: `rev_${String(id)}`, rating: 5, body: "Solid build" }],
            ]),
          );
        }
        if (relation === "supplierNotes") {
          return Object.fromEntries(
            parentIds.map((id) => [
              String(id),
              [{ id: `note_${String(id)}`, internalCost: 12000 }],
            ]),
          );
        }
        if (relation === "privateSupplier") {
          return Object.fromEntries(
            parentIds.map((id) => [
              String(id),
              { id: `sup_${String(id)}`, internalCost: 12000, vendorCode: "SUP-SECRET" },
            ]),
          );
        }
        return {};
      },
    },
    actions: {
      estimate_shipping: defineAction({
        access: "public",
        risk: "reversible",
        description: "Estimate shipping cost for a product",
        params: { zip: z.string().min(3) },
        available: () => true,
        authorize: () => true,
        execute: async ({ ids, params }) => ({ ids, zip: params.zip, shippingCents: 1500 }),
      }),
      archive_product: defineAction({
        risk: "irreversible",
        description: "Archive product from storefront",
        params: { reason: z.string() },
        available: ({ ctx }) => ctx?.role === "admin",
        authorize: ({ ctx }) => ctx.role === "admin",
        execute: async ({ ids }) => ({ archived: ids }),
      }),
    },
  });

  const orders = createSourceEntity({
    name: "orders",
    description: "Authenticated customer orders",
    schema: z.object({
      id: z.string(),
      userId: z.string(),
      totalCents: z.number().int(),
      status: z.enum(["open", "paid", "refunded"]),
    }),
    expose: ["id", "totalCents", "status"],
    scope: (ctx: StoreCtx) => ({ userId: ctx.userId }),
    source: {
      list: async ({ scope }) =>
        [
          { id: "o1", userId: "alice", totalCents: 45000, status: "paid" as const },
          { id: "o2", userId: "bob", totalCents: 9900, status: "open" as const },
        ].filter((row) => row.userId === scope.userId),
    },
    actions: {
      checkout: defineAction({
        risk: "irreversible",
        description: "Submit payment for an order",
        params: {},
        authorize: () => true,
        execute: async ({ ids }) => ({ paid: ids }),
      }),
    },
  });

  const store = createMemorySessionStore();
  const saveRefSpy = vi.spyOn(store, "saveRef");
  const appendLedgerSpy = vi.spyOn(store, "appendLedgerEntry");
  const appendUiSpy = vi.spyOn(store, "appendUiEvent");

  const runtime = createTalvyRuntime<StoreCtx>({
    entities: [products, orders],
    ...(options?.toolMode !== undefined ? { toolMode: options.toolMode } : {}),
    actions: {
      calculate_tax: defineStandaloneAction({
        access: "public",
        risk: "reversible",
        description: "Calculate sales tax for a region",
        params: { subtotalCents: z.number().int().positive(), state: z.string().length(2) },
        authorize: () => true,
        execute: async ({ params }) => ({
          taxCents: Math.round(params.subtotalCents * 0.08),
          state: params.state,
        }),
      }),
      export_all_orders: defineStandaloneAction({
        risk: "reversible",
        description: "Admin-only accounting export",
        params: {},
        authorize: ({ ctx }) => ctx.role === "admin",
        execute: async () => ({ exported: true }),
      }),
    },
    store,
  });

  return {
    runtime,
    products,
    store,
    saveRefSpy,
    appendLedgerSpy,
    appendUiSpy,
    productListSpy,
    productExpandSpy,
  };
}

describe("hybrid public + private fail-closed runtime", () => {
  it("rejects public irreversible actions, public authorizeRead, and eager non-public relations at compile and definition time", () => {
    expect(() =>
      // @ts-expect-error public standalone actions cannot combine access: "public" with risk: "irreversible"
      defineStandaloneAction({
        access: "public",
        risk: "irreversible",
        params: {},
        authorize: () => true,
        execute: async () => ({}),
      }),
    ).toThrowError(expect.objectContaining({ code: "INVALID_ENTITY" }));

    expect(() =>
      // @ts-expect-error public entity actions cannot combine access: "public" with risk: "irreversible"
      defineAction({
        access: "public",
        risk: "irreversible",
        params: {},
        authorize: () => true,
        execute: async () => ({}),
      }),
    ).toThrowError(expect.objectContaining({ code: "INVALID_ENTITY" }));

    expect(() =>
      createTalvyRuntime({
        entities: [],
        actions: {
          // @ts-expect-error raw public standalone action definitions also reject risk: "irreversible"
          bad_public_write: {
            access: "public",
            risk: "irreversible",
            params: {},
            authorize: () => true,
            execute: async () => ({}),
          },
        },
        store: createMemorySessionStore(),
      }),
    ).toThrowError(expect.objectContaining({ code: "INVALID_ENTITY" }));

    expect(() =>
      // @ts-expect-error public entities cannot declare authorizeRead
      defineEntity({
        name: "bad_public_direct",
        access: "public",
        schema: z.object({ id: z.string() }),
        expose: ["id"],
        authorizeRead: () => true,
        adapter: {
          select: async () => ({ rows: [], ids: [], total: 0, sqlQueries: 0 }),
          loadByIds: async () => [],
          transaction: async (fn) => fn(undefined),
        },
      }),
    ).toThrowError(expect.objectContaining({ code: "INVALID_ENTITY" }));

    expect(() =>
      // @ts-expect-error public source entities cannot declare authorizeRead
      createSourceEntity({
        name: "bad_public_source",
        access: "public",
        schema: z.object({ id: z.string() }),
        expose: ["id"],
        authorizeRead: () => true,
        scope: () => ({}),
        source: { list: async () => [] },
      }),
    ).toThrowError(expect.objectContaining({ code: "INVALID_ENTITY" }));

    expect(() =>
      createSourceEntity({
        name: "bad_public_entity",
        access: "public",
        schema: z.object({
          id: z.string(),
          secretOwner: z.object({ id: z.string(), email: z.string() }).nullable(),
        }),
        expose: ["id"],
        relations: {
          secretOwner: {
            cardinality: "one",
            lazy: false,
            expose: ["id", "email"],
          },
        },
        scope: () => ({}),
        source: { list: async () => [] },
      }),
    ).toThrow(/eager relation.*secretOwner.*access: "public"/i);
  });

  it("serves public queries, public lazy relations, and public actions statelessly with zero store writes", async () => {
    const { runtime, saveRefSpy, appendLedgerSpy, appendUiSpy } = buildHybridEcommerceRuntime();
    expect(runtime.hasPublicSurface).toBe(true);

    const catalog = await runtime.query(null, "products", { include: ["reviews"] });
    expect(catalog.card.rows).toEqual([
      {
        id: "p1",
        name: "Oak Desk",
        priceCents: 45000,
        reviews: [{ id: "rev_p1", rating: 5, body: "Solid build" }],
      },
    ]);
    // Must omit ref and never write to the session store for anonymous callers.
    expect(catalog.ref).toBeUndefined();
    expect(catalog.card.ref).toBeUndefined();
    expect(saveRefSpy).not.toHaveBeenCalled();
    expect(appendLedgerSpy).not.toHaveBeenCalled();
    expect(appendUiSpy).not.toHaveBeenCalled();

    // Public expand by explicit ids works without touching the session store.
    const expanded = await runtime.expand(null, "products", {
      ids: ["p1"],
      relations: ["reviews"],
    });
    expect(expanded.items[0]?.data["reviews"]).toEqual([
      { id: "rev_p1", rating: 5, body: "Solid build" },
    ]);

    // Public reversible entity action & standalone action execute statelessly.
    const shipRes = await runtime.executeAction(null, "products", "estimate_shipping", {
      ids: ["p1"],
      params: { zip: "94107" },
    });
    expect(shipRes).toMatchObject({
      status: "executed",
      done: true,
      data: { ids: ["p1"], zip: "94107", shippingCents: 1500 },
    });

    const taxRes = await runtime.executeAction(null, STANDALONE_ENTITY, "calculate_tax", {
      params: { subtotalCents: 10000, state: "CA" },
    });
    expect(taxRes).toMatchObject({
      status: "executed",
      done: true,
      data: { taxCents: 800, state: "CA" },
    });

    expect(saveRefSpy).not.toHaveBeenCalled();
    expect(appendLedgerSpy).not.toHaveBeenCalled();
    expect(appendUiSpy).not.toHaveBeenCalled();
  });

  it("blocks private entities, private relations, private actions, refs, and metadata leaks for anonymous callers", async () => {
    const { runtime } = buildHybridEcommerceRuntime();

    // Private and unknown entities both return uniform UNAUTHORIZED without leaking entity names.
    await expect(runtime.query(null, "orders")).rejects.toMatchObject({
      code: "UNAUTHORIZED",
      httpStatus: 401,
    });
    await expect(runtime.query(null, "nonexistent_entity")).rejects.toMatchObject({
      code: "UNAUTHORIZED",
      httpStatus: 401,
    });

    // Private relation on a public entity returns UNAUTHORIZED on both query include and expand.
    await expect(
      runtime.query(null, "products", { include: ["supplierNotes"] }),
    ).rejects.toMatchObject({ code: "UNAUTHORIZED" });
    await expect(
      runtime.expand(null, "products", { ids: ["p1"], relations: ["supplierNotes"] }),
    ).rejects.toMatchObject({ code: "UNAUTHORIZED" });

    // Ref-based expand/action is blocked for anonymous callers.
    await expect(
      runtime.expand(null, "products", { ref: "r1", relations: ["reviews"] }),
    ).rejects.toMatchObject({ code: "UNAUTHORIZED" });

    // Private entity action & private standalone action are blocked with UNAUTHORIZED.
    await expect(
      runtime.executeAction(null, "products", "archive_product", {
        ids: ["p1"],
        params: { reason: "test" },
      }),
    ).rejects.toMatchObject({ code: "UNAUTHORIZED" });
    await expect(
      runtime.executeAction(null, STANDALONE_ENTITY, "export_all_orders", { params: {} }),
    ).rejects.toMatchObject({ code: "UNAUTHORIZED" });

    // Public tool descriptors never leak private entity or action names.
    const publicTools = runtime.getToolDescriptors({ publicOnly: true });
    const serializedTools = JSON.stringify(publicTools);
    expect(serializedTools).toContain("products");
    expect(serializedTools).toContain("estimate_shipping");
    expect(serializedTools).toContain("calculate_tax");
    expect(serializedTools).not.toContain("orders");
    expect(serializedTools).not.toContain("supplierNotes");
    expect(serializedTools).not.toContain("archive_product");
    expect(serializedTools).not.toContain("export_all_orders");
    expect(serializedTools).not.toContain("checkout");

    // Public discovery manifest & llms.txt never leak private metadata.
    const publicManifest = createDiscoveryManifest(runtime, {
      name: "Hybrid Store",
      publicOnly: true,
    });
    expect(publicManifest.entities.map((e) => e.name)).toEqual(["products"]);
    expect(publicManifest.entities[0]?.lazyRelations).toEqual(["reviews"]);
    expect(publicManifest.entities[0]?.actions.map((a) => a.name)).toEqual(["estimate_shipping"]);
    expect(publicManifest.actions?.map((a) => a.name)).toEqual(["calculate_tax"]);

    const anonLlms = renderLlmsMarkdown(runtime, null, { name: "Hybrid Store" });
    expect(anonLlms).toContain("`products`");
    expect(anonLlms).toContain("estimate_shipping");
    expect(anonLlms).toContain("calculate_tax");
    expect(anonLlms).toContain("## Authentication");
    expect(anonLlms).not.toContain("orders");
    expect(anonLlms).not.toContain("supplierNotes");
    expect(anonLlms).not.toContain("archive_product");
    expect(anonLlms).not.toContain("export_all_orders");
  });

  it("enforces fail-closed HTTP RPC and discovery headers for anonymous vs authenticated hybrid callers", async () => {
    const { runtime } = buildHybridEcommerceRuntime();
    const getContext = (req: Request): StoreCtx | null => {
      const token = req.headers.get("authorization");
      if (token === "Bearer alice") return customerCtx;
      if (token === "Bearer bob") return otherCustomerCtx;
      return null;
    };

    const rpc = createTalvyFetchHandler({ runtime, getContext });
    const discovery = createDiscoveryHandler(runtime, {
      name: "Hybrid Store",
      getContext,
      negotiatePaths: ["/"],
    });
    const wellKnown = createTalvyWellKnownFetchHandler({
      runtime,
      name: "Hybrid Store",
      getContext,
    });

    // Anonymous discovery returns 200 with ONLY public catalog and private no-store + Vary headers.
    const anonManifestRes = await discovery(
      new Request("https://shop.example/.well-known/talvy.json"),
    );
    expect(anonManifestRes?.status).toBe(200);
    expect(anonManifestRes?.headers.get("cache-control")).toBe("private, no-store");
    expect(anonManifestRes?.headers.get("vary")).toContain("Authorization");
    const anonManifest = await anonManifestRes!.json();
    expect(anonManifest.entities.map((e: { name: string }) => e.name)).toEqual(["products"]);
    expect(anonManifest.endpoints.llms).toBe("/llms.txt");

    // Standalone well-known handler matches identical fail-closed filtering.
    const anonWkRes = await wellKnown(new Request("https://shop.example/.well-known/talvy.json"));
    expect(anonWkRes.status).toBe(200);
    const anonWk = await anonWkRes.json();
    expect(anonWk.entities.map((e: { name: string }) => e.name)).toEqual(["products"]);

    // Authenticated discovery elevates to both products and orders.
    const authedManifestRes = await discovery(
      new Request("https://shop.example/.well-known/talvy.json", {
        headers: { authorization: "Bearer alice" },
      }),
    );
    expect(authedManifestRes?.status).toBe(200);
    const authedManifest = await authedManifestRes!.json();
    expect(authedManifest.entities.map((e: { name: string }) => e.name)).toEqual([
      "products",
      "orders",
    ]);

    // Accept: text/markdown negotiation serves public catalog anonymously without 401.
    const anonMdRes = await discovery(
      new Request("https://shop.example/", { headers: { accept: "text/markdown" } }),
    );
    expect(anonMdRes?.status).toBe(200);
    const anonMd = await anonMdRes!.text();
    expect(anonMd).toContain("`products`");
    expect(anonMd).not.toContain("orders");

    // Anonymous RPC: public query succeeds; private query, state, ui-state, confirmations all 401.
    const pubQueryRes = await rpc(
      new Request("https://shop.example/api/talvy/query", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ entity: "products", where: {} }),
      }),
    );
    expect(pubQueryRes.status).toBe(200);
    expect(pubQueryRes.headers.get("cache-control")).toBe("private, no-store");
    expect(pubQueryRes.headers.get("vary")).toContain("Authorization");
    const pubQuery = await pubQueryRes.json();
    expect(pubQuery).toMatchObject({
      entity: "products",
      cols: ["id", "name", "priceCents"],
      rows: [["p1", "Oak Desk", 45000]],
      count: 1,
    });
    expect(pubQuery.ref).toBeUndefined();

    const privQueryRes = await rpc(
      new Request("https://shop.example/api/talvy/query", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ entity: "orders", where: {} }),
      }),
    );
    expect(privQueryRes.status).toBe(401);

    const stateRes = await rpc(new Request("https://shop.example/api/talvy/state"));
    expect(stateRes.status).toBe(401);

    const uiStateRes = await rpc(new Request("https://shop.example/api/talvy/ui-state"));
    expect(uiStateRes.status).toBe(401);

    // Authenticated customer reads ONLY their own orders.
    const aliceOrdersRes = await rpc(
      new Request("https://shop.example/api/talvy/query", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: "Bearer alice",
        },
        body: JSON.stringify({ entity: "orders", where: {} }),
      }),
    );
    expect(aliceOrdersRes.status).toBe(200);
    const aliceOrders = await aliceOrdersRes.json();
    expect(aliceOrders.rows).toEqual([["o1", 45000, "paid"]]);
  });

  it("blocks anonymous private-relation exfiltration and blind oracles in actions, adapters, and error hints", async () => {
    const { runtime, products, productListSpy, productExpandSpy } = buildHybridEcommerceRuntime();

    // Anonymous executeAction with where targeting a private relation rejects with UNAUTHORIZED before listing rows.
    await expect(
      runtime.executeAction(null, "products", "estimate_shipping", {
        where: { "privateSupplier.internalCost": { gte: 1000 } },
        expect: "unique",
        params: { zip: "94107" },
      }),
    ).rejects.toMatchObject({ code: "UNAUTHORIZED", httpStatus: 401 });
    expect(productListSpy).not.toHaveBeenCalled();

    // Nested private-relation object syntax does not flatten or leak private relation names.
    const nestedErr = await runtime
      .executeAction(null, "products", "estimate_shipping", {
        where: { privateSupplier: { internalCost: 12000 } },
        expect: "unique",
        params: { zip: "94107" },
      })
      .catch((error: unknown) => error);
    expect(nestedErr).toBeInstanceOf(TalvyError);
    expect((nestedErr as TalvyError).hint ?? "").not.toContain("privateSupplier");
    expect((nestedErr as TalvyError).hint ?? "").not.toContain("supplierNotes");
    expect(productListSpy).not.toHaveBeenCalled();

    // Direct source-entity adapter.select and adapter.expand fail closed for anonymous private relations.
    await expect(
      products.adapter.select({
        ctx: null,
        filters: {},
        conditions: [
          {
            path: "privateSupplier.internalCost",
            column: "internalCost",
            relationName: "privateSupplier",
            operator: "gte",
            kind: "integer",
            value: 1000,
          },
        ],
        orderBy: { field: "id", direction: "asc" },
        limit: 10,
        aggregate: { kind: "count" },
      }),
    ).rejects.toMatchObject({ code: "UNAUTHORIZED", httpStatus: 401 });
    await expect(
      products.adapter.select({
        ctx: null,
        filters: {},
        orderBy: { field: "privateSupplier.internalCost", direction: "asc" },
        limit: 10,
        aggregate: { kind: "count" },
      }),
    ).rejects.toMatchObject({ code: "UNAUTHORIZED", httpStatus: 401 });
    await expect(
      products.adapter.select({
        ctx: null,
        filters: {},
        groupBy: ["privateSupplier.vendorCode"],
        orderBy: { field: "count", direction: "desc" },
        limit: 10,
        aggregate: { kind: "count" },
      }),
    ).rejects.toMatchObject({ code: "UNAUTHORIZED", httpStatus: 401 });
    await expect(
      products.adapter.select({
        ctx: null,
        filters: {},
        orderBy: { field: "id", direction: "asc" },
        limit: 10,
        aggregate: { kind: "sum", field: "privateSupplier.internalCost" },
      }),
    ).rejects.toMatchObject({ code: "UNAUTHORIZED", httpStatus: 401 });
    expect(productListSpy).not.toHaveBeenCalled();

    await expect(
      products.adapter.expand!({
        ctx: null,
        parentIds: ["p1"],
        relations: ["supplierNotes"],
      }),
    ).rejects.toMatchObject({ code: "UNAUTHORIZED", httpStatus: 401 });
    await expect(
      products.adapter.expand!({
        ctx: null,
        parentIds: ["p1"],
        relations: ["privateSupplier"],
      }),
    ).rejects.toMatchObject({ code: "UNAUTHORIZED", httpStatus: 401 });
    expect(productExpandSpy).not.toHaveBeenCalled();

    // Anonymous invalid include, where, fields, aggregate, and batch hints NEVER leak private relation names.
    const invalidCalls: Array<() => Promise<unknown>> = [
      () => runtime.query(null, "products", { include: ["bogus"] }),
      () => runtime.query(null, "products", { where: { bogus: "x" } }),
      () => runtime.query(null, "products", { fields: ["bogus"] }),
      () => runtime.query(null, "products", { aggregate: "bogus" }),
      () => runtime.query(null, "products", { orderBy: "bogus:asc" }),
      () => runtime.callTool(null, "talvy_query", { batch: [{ entity: "products", where: { bogus: "x" } }] }),
    ];

    for (const invoke of invalidCalls) {
      const err = await invoke().catch((error: unknown) => error);
      expect(err).toBeInstanceOf(TalvyError);
      const serialized = JSON.stringify({
        message: (err as TalvyError).message,
        hint: (err as TalvyError).hint,
        details: (err as TalvyError).details,
      });
      expect(serialized).not.toContain("supplierNotes");
      expect(serialized).not.toContain("privateSupplier");
      expect(serialized).not.toContain("internalCost");
    }

    expect(() => products.parseAggregate("bogus", { publicOnly: true })).toThrowError(TalvyError);
    try {
      products.parseAggregate("bogus", { publicOnly: true });
    } catch (err) {
      const serialized = JSON.stringify({
        message: (err as TalvyError).message,
        hint: (err as TalvyError).hint,
      });
      expect(serialized).not.toContain("privateSupplier");
      expect(serialized).not.toContain("internalCost");
    }
  });

  it("rejects invalid Authorization headers and UNAUTHORIZED getContext errors fail-closed across HTTP and discovery handlers", async () => {
    const { runtime } = buildHybridEcommerceRuntime();
    const getContext = (req: Request): StoreCtx | null => {
      if (req.headers.get("authorization") === "Bearer alice") return customerCtx;
      return null;
    };

    const rpc = createTalvyFetchHandler({
      runtime,
      getContext,
      resourceMetadataUrl: "https://shop.example/.well-known/oauth-protected-resource",
    });
    const discovery = createDiscoveryHandler(runtime, {
      name: "Hybrid Store",
      getContext,
      negotiatePaths: ["/"],
      resourceMetadataUrl: "https://shop.example/.well-known/oauth-protected-resource",
    });
    const wellKnown = createTalvyWellKnownFetchHandler({
      runtime,
      name: "Hybrid Store",
      getContext,
      resourceMetadataUrl: "https://shop.example/.well-known/oauth-protected-resource",
    });
    const publicStaticWellKnown = createTalvyWellKnownFetchHandler({
      manifest: createDiscoveryManifest(runtime, { name: "Hybrid Store", publicOnly: true }),
      requireAuthForCatalog: false,
      resourceMetadataUrl: "https://shop.example/.well-known/oauth-protected-resource",
    });

    const invalidHeaders: Array<{ readonly header: string; readonly expectInvalidToken: boolean }> = [
      { header: "Bearer invalid-token", expectInvalidToken: true },
      { header: "Token invalid-token", expectInvalidToken: false },
      { header: "Basic dXNlcjpwYXNz", expectInvalidToken: false },
      { header: "Bearerbad", expectInvalidToken: false },
    ];

    for (const { header, expectInvalidToken } of invalidHeaders) {
      const responses = [
        await rpc(
          new Request("https://shop.example/api/talvy/query", {
            method: "POST",
            headers: {
              "content-type": "application/json",
              authorization: header,
            },
            body: JSON.stringify({ entity: "products", where: {} }),
          }),
        ),
        (await discovery(
          new Request("https://shop.example/.well-known/talvy.json", {
            headers: { authorization: header },
          }),
        ))!,
        (await discovery(
          new Request("https://shop.example/llms.txt", {
            headers: { authorization: header },
          }),
        ))!,
        (await discovery(
          new Request("https://shop.example/", {
            headers: { accept: "text/markdown", authorization: header },
          }),
        ))!,
        await wellKnown(
          new Request("https://shop.example/.well-known/talvy.json", {
            headers: { authorization: header },
          }),
        ),
        await publicStaticWellKnown(
          new Request("https://shop.example/.well-known/talvy.json", {
            headers: { authorization: header },
          }),
        ),
      ];

      for (const res of responses) {
        expect(res.status, `header=${header}`).toBe(401);
        expect(res.headers.get("cache-control"), `header=${header}`).toBe("no-store");
        const wwwAuth = res.headers.get("www-authenticate");
        expect(wwwAuth, `header=${header}`).toBeTruthy();
        expect(wwwAuth, `header=${header}`).toContain("Bearer");
        if (expectInvalidToken) {
          expect(wwwAuth, `header=${header}`).toContain('error="invalid_token"');
        } else {
          expect(wwwAuth, `header=${header}`).not.toContain('error="invalid_token"');
        }
        const text = await res.text();
        expect(text, `401 body leaked public entities for header=${header}`).not.toContain("products");
      }
    }

    // RPC without resourceMetadataUrl still sets Cache-Control: no-store and WWW-Authenticate on invalid auth headers.
    const rpcNoMetadata = createTalvyFetchHandler({ runtime, getContext });
    const bearerNoMetaRes = await rpcNoMetadata(
      new Request("https://shop.example/api/talvy/query", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: "Bearer invalid-token",
        },
        body: JSON.stringify({ entity: "products", where: {} }),
      }),
    );
    expect(bearerNoMetaRes.status).toBe(401);
    expect(bearerNoMetaRes.headers.get("cache-control")).toBe("no-store");
    expect(bearerNoMetaRes.headers.get("www-authenticate")).toBe('Bearer error="invalid_token"');

    // getContext throwing TalvyError("UNAUTHORIZED") returns 401 across all discovery routes instead of throwing.
    const throwingDiscovery = createDiscoveryHandler(runtime, {
      name: "Hybrid Store",
      negotiatePaths: ["/"],
      getContext: () => {
        throw new TalvyError("UNAUTHORIZED", "Session revoked");
      },
    });
    const throwingRequests = [
      new Request("https://shop.example/.well-known/talvy.json", {
        headers: { authorization: "Bearer revoked" },
      }),
      new Request("https://shop.example/llms.txt", {
        headers: { authorization: "Bearer revoked" },
      }),
      new Request("https://shop.example/", {
        headers: { accept: "text/markdown", authorization: "Bearer revoked" },
      }),
      new Request("https://shop.example/llms.txt"),
    ];
    for (const req of throwingRequests) {
      const res = await throwingDiscovery(req);
      expect(res?.status).toBe(401);
      expect(res?.headers.get("cache-control")).toBe("no-store");
      expect(res?.headers.get("www-authenticate")).toBeTruthy();
      expect(await res!.text()).not.toContain("products");
    }
  });

  it("denies manyToMany targetAuthorizeRead before parent rows are queried", async () => {
    const parentListSpy = vi.fn();
    const throughSpy = vi.fn();
    const targetAuthSpy = vi.fn((ctx: StoreCtx) => ctx.role === "admin");

    const restrictedTags = createSourceEntity({
      name: "restrictedTags",
      schema: z.object({ id: z.string(), label: z.string() }),
      expose: ["id", "label"],
      authorizeRead: targetAuthSpy,
      scope: () => ({}),
      source: {
        list: async () => [{ id: "t1", label: "vip" }],
      },
    });

    const articles = createSourceEntity({
      name: "articles",
      access: "public",
      schema: z.object({ id: z.string(), title: z.string() }),
      expose: ["id", "title"],
      relations: {
        secretTags: {
          kind: "manyToMany",
          access: "public",
          target: restrictedTags,
          through: async ({ ids }) => {
            throughSpy(ids);
            return [{ sourceId: "a1", targetId: "t1" }];
          },
        },
      },
      scope: () => ({}),
      source: {
        list: async () => {
          parentListSpy();
          return [{ id: "a1", title: "Hello World" }];
        },
      },
      actions: {
        bookmark: defineAction({
          access: "public",
          risk: "reversible",
          params: {},
          authorize: () => true,
          execute: async ({ ids }) => ({ bookmarked: ids }),
        }),
      },
    });

    const runtime = createTalvyRuntime<StoreCtx>({
      entities: [articles, restrictedTags],
      store: createMemorySessionStore(),
    });

    // Anonymous caller: rejected with UNAUTHORIZED without invoking target.authorizeRead or querying parents.
    await expect(
      runtime.query(null, "articles", { include: ["secretTags"] }),
    ).rejects.toMatchObject({ code: "UNAUTHORIZED" });
    await expect(
      runtime.query(null, "articles", { where: { "secretTags.label": "vip" } }),
    ).rejects.toMatchObject({ code: "UNAUTHORIZED" });
    await expect(
      runtime.expand(null, "articles", { ids: ["a1"], relations: ["secretTags"] }),
    ).rejects.toMatchObject({ code: "UNAUTHORIZED" });
    await expect(
      runtime.executeAction(null, "articles", "bookmark", {
        where: { "secretTags.label": "vip" },
        expect: "unique",
        params: {},
      }),
    ).rejects.toMatchObject({ code: "UNAUTHORIZED" });
    expect(targetAuthSpy).not.toHaveBeenCalled();
    expect(parentListSpy).not.toHaveBeenCalled();
    expect(throughSpy).not.toHaveBeenCalled();

    // Public discovery and tools omit M2M relations whose target declares authorizeRead.
    const publicManifest = createDiscoveryManifest(runtime, { name: "Blog", publicOnly: true });
    expect(publicManifest.entities.map((e) => e.name)).toEqual(["articles"]);
    expect(publicManifest.entities[0]?.lazyRelations).toEqual([]);
    expect(renderLlmsMarkdown(runtime, null, { name: "Blog" })).not.toContain("secretTags");
    expect(JSON.stringify(runtime.getToolDescriptors({ publicOnly: true }))).not.toContain("secretTags");

    // Authenticated non-admin: rejected with FORBIDDEN BEFORE parent source.list or through runs.
    await expect(
      runtime.query(customerCtx, "articles", { include: ["secretTags"] }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(
      runtime.query(customerCtx, "articles", { where: { "secretTags.label": "vip" } }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(
      runtime.expand(customerCtx, "articles", { ids: ["a1"], relations: ["secretTags"] }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(
      runtime.executeAction(customerCtx, "articles", "bookmark", {
        where: { "secretTags.label": "vip" },
        expect: "unique",
        params: {},
      }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    expect(targetAuthSpy).toHaveBeenCalled();
    expect(parentListSpy).not.toHaveBeenCalled();
    expect(throughSpy).not.toHaveBeenCalled();
  });

  it("omits private lazy one-relation aggregates from discovery and sanitizes anonymous act tool validation errors", async () => {
    const { runtime: compactRuntime } = buildHybridEcommerceRuntime({ toolMode: "compact" });

    // Private lazy one-relation aggregates are omitted from /llms.txt and createDiscoveryManifest for anonymous callers.
    const publicManifest = createDiscoveryManifest(compactRuntime, {
      name: "Hybrid Store",
      publicOnly: true,
    });
    const productManifest = publicManifest.entities.find((e) => e.name === "products");
    expect(productManifest).toBeDefined();
    expect(productManifest?.aggregates).not.toContain("sum_privateSupplier.internalCost");
    expect(productManifest?.aggregates.some((agg) => agg.includes("privateSupplier"))).toBe(false);
    expect(productManifest?.aggregates).toContain("sum_priceCents");

    const anonLlms = renderLlmsMarkdown(compactRuntime, null, { name: "Hybrid Store" });
    expect(anonLlms).not.toContain("privateSupplier");
    expect(anonLlms).not.toContain("internalCost");

    // Explicit publicOnly: true omits private entities even when an authenticated context is supplied.
    const forcedPublicLlms = renderLlmsMarkdown(compactRuntime, customerCtx, {
      name: "Hybrid Store",
      publicOnly: true,
    });
    expect(forcedPublicLlms).toContain("`products`");
    expect(forcedPublicLlms).not.toContain("orders");
    expect(forcedPublicLlms).not.toContain("privateSupplier");

    // Entity-mode tools: probing real private vs bogus action names returns uniform UNAUTHORIZED (zero oracle),
    // and malformed non-string action inputs sanitize private action names out of details and hints.
    const { runtime: entityRuntime } = buildHybridEcommerceRuntime({ toolMode: "entity" });
    const entityPrivateActErr = await entityRuntime
      .callTool(null, "products_act", { action: "archive_product", ids: ["p1"] })
      .catch((error: unknown) => error);
    const entityBogusActErr = await entityRuntime
      .callTool(null, "products_act", { action: "bogus", ids: ["p1"] })
      .catch((error: unknown) => error);
    expect(entityPrivateActErr).toBeInstanceOf(TalvyError);
    expect(entityBogusActErr).toBeInstanceOf(TalvyError);
    expect((entityPrivateActErr as TalvyError).code).toBe("UNAUTHORIZED");
    expect((entityBogusActErr as TalvyError).code).toBe("UNAUTHORIZED");
    expect((entityBogusActErr as TalvyError).message).toBe((entityPrivateActErr as TalvyError).message);

    const entityMalformedActErr = await entityRuntime
      .callTool(null, "products_act", { action: 123 })
      .catch((error: unknown) => error);
    expect(entityMalformedActErr).toBeInstanceOf(TalvyError);
    expect((entityMalformedActErr as TalvyError).code).toBe("INVALID_INPUT");
    const serializedEntityActErr = JSON.stringify({
      message: (entityMalformedActErr as TalvyError).message,
      hint: (entityMalformedActErr as TalvyError).hint,
      details: (entityMalformedActErr as TalvyError).details,
    });
    expect(serializedEntityActErr).toContain("estimate_shipping");
    expect(serializedEntityActErr).not.toContain("archive_product");

    const standalonePrivateActErr = await entityRuntime
      .callTool(null, "talvy_act", { action: "export_all_orders" })
      .catch((error: unknown) => error);
    const standaloneBogusActErr = await entityRuntime
      .callTool(null, "talvy_act", { action: "bogus" })
      .catch((error: unknown) => error);
    expect(standalonePrivateActErr).toBeInstanceOf(TalvyError);
    expect(standaloneBogusActErr).toBeInstanceOf(TalvyError);
    expect((standalonePrivateActErr as TalvyError).code).toBe("UNAUTHORIZED");
    expect((standaloneBogusActErr as TalvyError).code).toBe("UNAUTHORIZED");

    const standaloneMalformedActErr = await entityRuntime
      .callTool(null, "talvy_act", { action: 123 })
      .catch((error: unknown) => error);
    expect(standaloneMalformedActErr).toBeInstanceOf(TalvyError);
    expect((standaloneMalformedActErr as TalvyError).code).toBe("INVALID_INPUT");
    const serializedStandaloneActErr = JSON.stringify({
      message: (standaloneMalformedActErr as TalvyError).message,
      hint: (standaloneMalformedActErr as TalvyError).hint,
      details: (standaloneMalformedActErr as TalvyError).details,
    });
    expect(serializedStandaloneActErr).toContain("calculate_tax");
    expect(serializedStandaloneActErr).not.toContain("export_all_orders");

    // Public entity with ONLY private actions, and standalone surface with ONLY private actions, reject with UNAUTHORIZED.
    const privateActionsOnlyEntity = createSourceEntity({
      name: "announcements",
      access: "public",
      schema: z.object({ id: z.string(), title: z.string() }),
      expose: ["id", "title"],
      scope: () => ({}),
      source: { list: async () => [{ id: "n1", title: "Launch" }] },
      actions: {
        delete_announcement: defineAction({
          risk: "irreversible",
          params: {},
          authorize: () => true,
          execute: async () => ({}),
        }),
      },
    });
    const privateOnlyActRuntime = createTalvyRuntime<StoreCtx>({
      entities: [privateActionsOnlyEntity],
      toolMode: "entity",
      actions: {
        purge_cache: defineStandaloneAction({
          risk: "reversible",
          params: {},
          authorize: () => true,
          execute: async () => ({}),
        }),
      },
      store: createMemorySessionStore(),
    });

    const entityNoPublicErr = await privateOnlyActRuntime
      .callTool(null, "announcements_act", { action: "bogus" })
      .catch((error: unknown) => error);
    expect(entityNoPublicErr).toMatchObject({ code: "UNAUTHORIZED", httpStatus: 401 });
    expect(JSON.stringify(entityNoPublicErr)).not.toContain("delete_announcement");

    const standaloneNoPublicErr = await privateOnlyActRuntime
      .callTool(null, "talvy_act", { action: "bogus" })
      .catch((error: unknown) => error);
    expect(standaloneNoPublicErr).toMatchObject({ code: "UNAUTHORIZED", httpStatus: 401 });
    expect(JSON.stringify(standaloneNoPublicErr)).not.toContain("purge_cache");
  });
});
