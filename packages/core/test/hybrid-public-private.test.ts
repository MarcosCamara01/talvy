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

function buildHybridEcommerceRuntime() {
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
    }),
    expose: ["id", "name", "priceCents"],
    filters: { name: ["contains"], priceCents: ["lte", "gte"] },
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
    },
    scope: (ctx: StoreCtx | null) => ({ includeDrafts: ctx?.role === "admin" }),
    source: {
      list: async ({ scope }) => {
        const all = [
          { id: "p1", name: "Oak Desk", priceCents: 45000, published: true },
          { id: "p2", name: "Draft Lamp", priceCents: 9900, published: false },
        ];
        return scope.includeDrafts ? all : all.filter((item) => item.published);
      },
      expand: async ({ relation, parentIds }) => {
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

  return { runtime, store, saveRefSpy, appendLedgerSpy, appendUiSpy };
}

describe("hybrid public + private fail-closed runtime", () => {
  it("rejects public irreversible actions and eager non-public relations at compile time", () => {
    expect(() =>
      defineStandaloneAction({
        access: "public",
        risk: "irreversible",
        params: {},
        authorize: () => true,
        execute: async () => ({}),
      }),
    );

    expect(() =>
      createTalvyRuntime({
        entities: [],
        actions: {
          bad_public_write: defineStandaloneAction({
            access: "public",
            risk: "irreversible",
            params: {},
            authorize: () => true,
            execute: async () => ({}),
          }),
        },
        store: createMemorySessionStore(),
      }),
    ).toThrow(/access: "public".*irreversible/i);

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
});
