import { describe, expect, it } from "vitest";
import { z } from "zod";
import {
  createDiscoveryManifest,
  createTalvyRuntime,
  defineAction,
  defineEntity,
  talvyDiscoveryManifestSchema,
  type EntityAdapter,
  type TalvyContext,
} from "../src/index.js";
import { createInMemoryTestStore } from "./helpers/in-memory-store.js";

function createStubAdapter(): EntityAdapter<Record<string, unknown>> {
  return {
    async select() {
      return { rows: [], ids: [], total: 0, sqlQueries: 0 };
    },
    async loadByIds() {
      return [];
    },
    async transaction(fn) {
      return fn({});
    },
    async expand() {
      return { expandedByParentId: {}, sqlQueries: 0 };
    },
  };
}

describe("createDiscoveryManifest", () => {
  it("emits spec-compliant public contract metadata and never leaks unexposed columns or internal details", () => {
    const reviewSchema = z.object({
      id: z.number().int(),
      authorName: z.string(),
      rating: z.number().int(),
      reviewerEmail: z.string(),
    });

    const productSchema = z.object({
      id: z.number().int(),
      name: z.string(),
      priceCents: z.number().int(),
      wholesaleCostCents: z.number().int(),
      internalCostMargin: z.number(),
      contactEmail: z.string(),
      reviews: z.array(reviewSchema),
    });

    const products = defineEntity({
      name: "products",
      description: "Storefront catalog products",
      schema: productSchema,
      expose: ["id", "name", "priceCents"],
      relations: {
        reviews: {
          expose: ["id", "authorName", "rating"],
          cardinality: "many",
          lazy: true,
          maxItemsPerParent: 5,
        },
      },
      adapter: createStubAdapter(),
      actions: {
        addToCart: defineAction({
          risk: "reversible",
          description: "Add product to shopping cart",
          params: { quantity: z.number().int().min(1) },
          authorize: () => true,
          execute: async () => ({ ok: true }),
        }),
        deleteProduct: defineAction({
          risk: "irreversible",
          description: "Permanently remove product",
          params: { reason: z.string().min(1) },
          authorize: () => true,
          execute: async () => ({ ok: true }),
        }),
      },
    });

    const runtime = createTalvyRuntime<TalvyContext>({
      entities: [products],
      store: createInMemoryTestStore(),
    });

    const manifest = createDiscoveryManifest(runtime, {
      name: "Acme Store",
      description: "Test catalog",
      endpoints: {
        rpc: "/api/talvy",
        mcp: "/api/mcp",
      },
      viewsByEntity: {
        products: ["ProductGridCard", "talvy-card"],
      },
    });

    const parsed = talvyDiscoveryManifestSchema.parse(manifest);
    expect(parsed.schemaVersion).toBe("1.0");
    expect(parsed.name).toBe("Acme Store");
    expect(parsed.endpoints).toEqual({
      rpc: "/api/talvy",
      mcp: "/api/mcp",
      manifest: "/.well-known/talvy.json",
    });
    expect(parsed.capabilities).toEqual({
      zeroInferenceUi: true,
      twoTierConfirmation: true,
      lazyRelations: true,
      webMcp: true,
      mcp: true,
    });

    expect(parsed.entities).toHaveLength(1);
    const prodManifest = parsed.entities[0];
    expect(prodManifest?.name).toBe("products");
    expect(prodManifest?.key).toBe("id");
    expect(prodManifest?.exposedFields).toEqual(["id", "name", "priceCents"]);
    expect(prodManifest?.lazyRelations).toEqual(["reviews"]);
    expect(prodManifest?.views).toEqual(["ProductGridCard", "talvy-card"]);
    expect(prodManifest?.actions.map((a) => ({ name: a.name, risk: a.risk }))).toEqual([
      { name: "addToCart", risk: "reversible" },
      { name: "deleteProduct", risk: "irreversible" },
    ]);

    const serialized = JSON.stringify(parsed);
    expect(serialized).not.toContain("wholesaleCostCents");
    expect(serialized).not.toContain("internalCostMargin");
    expect(serialized).not.toContain("contactEmail");
    expect(serialized).not.toContain("reviewerEmail");
  });

  it("excludes actions marked discoverable: false or filtered out by includeAction", () => {
    const productSchema = z.object({
      id: z.number().int(),
      name: z.string(),
    });

    const products = defineEntity({
      name: "products",
      schema: productSchema,
      expose: ["id", "name"],
      adapter: createStubAdapter(),
      actions: {
        addToCart: defineAction({
          risk: "reversible",
          params: {},
          authorize: () => true,
          execute: async () => ({ ok: true }),
        }),
        adminWipe: defineAction({
          risk: "irreversible",
          discoverable: false,
          params: {},
          authorize: () => false,
          execute: async () => ({ ok: true }),
        }),
        archive: defineAction({
          risk: "irreversible",
          params: {},
          authorize: () => true,
          execute: async () => ({ ok: true }),
        }),
      },
    });

    const runtime = createTalvyRuntime<TalvyContext>({
      entities: [products],
      store: createInMemoryTestStore(),
    });

    const defaultManifest = createDiscoveryManifest(runtime, { name: "Store" });
    expect(defaultManifest.entities[0]?.actions.map((a) => a.name)).toEqual([
      "addToCart",
      "archive",
    ]);

    const filteredManifest = createDiscoveryManifest(runtime, {
      name: "Store",
      includeAction: (_entity, actionName) => actionName !== "archive",
    });
    expect(filteredManifest.entities[0]?.actions.map((a) => a.name)).toEqual([
      "addToCart",
    ]);
  });
});
