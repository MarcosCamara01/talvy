import { createClient, type Client } from "@libsql/client";
import { drizzle } from "drizzle-orm/libsql";
import { afterEach, describe, expect, it } from "vitest";
import { NextRequest } from "next/server";
import { z } from "zod";
import {
  createTalvyRuntime,
  defineEntity,
  talvyDiscoveryManifestSchema,
  type TalvyContext,
} from "@talvy/core";
import {
  createDrizzleSessionStore,
  ensureTalvySessionStoreSchema,
} from "@talvy/drizzle";
import { createTalvyHandler, createTalvyWellKnownHandler } from "../src/index.js";

const openClients: Client[] = [];

afterEach(() => {
  while (openClients.length > 0) {
    openClients.pop()?.close();
  }
});

async function createFixtureRuntime() {
  const client = createClient({ url: ":memory:" });
  openClients.push(client);
  await ensureTalvySessionStoreSchema(client);
  const db = drizzle(client);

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
    reviews: z.array(reviewSchema),
  });

  const products = defineEntity({
    name: "products",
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
    adapter: {
      async select() {
        return {
          rows: [{ id: 1, name: "Headphones", priceCents: 14900 }],
          ids: [1],
          total: 1,
          sqlQueries: 1,
        };
      },
      async loadByIds() {
        return [{ id: 1, name: "Headphones", priceCents: 14900 }];
      },
      async expand() {
        return {
          expandedByParentId: {
            "1": {
              reviews: [{ id: 10, authorName: "Alice", rating: 5 }],
            },
          },
          sqlQueries: 1,
        };
      },
      async transaction(fn) {
        return fn({});
      },
    },
  });

  return createTalvyRuntime<TalvyContext>({
    entities: [products],
    store: createDrizzleSessionStore(db),
  });
}

describe("@talvy/next well-known handler and expand route", () => {
  it("serves /.well-known/talvy.json with JSON content-type, cache-control, and zero private leakage", async () => {
    const runtime = await createFixtureRuntime();
    const handler = createTalvyWellKnownHandler({
      requireAuthForCatalog: false,
      runtime,
      name: "Next Store",
      endpoints: { rpc: "/api/talvy", mcp: "/api/mcp" },
    });

    const response = await handler();
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe(
      "application/json; charset=utf-8",
    );
    expect(response.headers.get("cache-control")).toBe(
      "public, max-age=60, stale-while-revalidate=300",
    );

    const text = await response.text();
    expect(text).not.toContain("wholesaleCostCents");
    expect(text).not.toContain("reviewerEmail");

    const parsed = talvyDiscoveryManifestSchema.parse(JSON.parse(text));
    expect(parsed.name).toBe("Next Store");
    expect(parsed.entities[0]?.lazyRelations).toEqual(["reviews"]);
  });

  it("handles POST /api/talvy/expand with authentication and returns expanded lazy relation items", async () => {
    const runtime = await createFixtureRuntime();
    const ctx: TalvyContext = {
      tenantId: "tenant_a",
      userId: "user_1",
      sessionId: "sess_1",
      roles: ["user"],
    };

    const handler = createTalvyHandler({
      runtime,
      getContext: (req) =>
        req.headers.get("x-test-auth") === "ok" ? ctx : null,
    });

    const unauthReq = new NextRequest("http://localhost:3000/api/talvy/expand", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        origin: "http://localhost:3000",
      },
      body: JSON.stringify({
        entity: "products",
        ids: [1],
        relations: ["reviews"],
      }),
    });
    const unauthRes = await handler.POST(unauthReq, {
      params: Promise.resolve({ talvy: ["expand"] }),
    });
    expect(unauthRes.status).toBe(401);

    const authReq = new NextRequest("http://localhost:3000/api/talvy/expand", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        origin: "http://localhost:3000",
        "x-test-auth": "ok",
      },
      body: JSON.stringify({
        entity: "products",
        ids: [1],
        relations: ["reviews"],
      }),
    });
    const authRes = await handler.POST(authReq, {
      params: Promise.resolve({ talvy: ["expand"] }),
    });
    expect(authRes.status).toBe(200);
    const body = (await authRes.json()) as {
      entity: string;
      relations: string[];
      items: Array<{ id: number; data: { reviews: Array<{ authorName: string }> } }>;
      sqlQueries: number;
    };
    expect(body.entity).toBe("products");
    expect(body.relations).toEqual(["reviews"]);
    expect(body.sqlQueries).toBe(1);
    expect(body.items[0]?.data.reviews[0]?.authorName).toBe("Alice");

    // Human expand records a compact "expand" UI event
    const eventsAfterHuman = await runtime.store.listRecentUiEvents(ctx, 10);
    expect(eventsAfterHuman.some((e) => e.eventType === "expand")).toBe(true);

    // WebMCP-tagged expand downgrades actor to "agent" so it does NOT record a human UI event
    const webMcpReq = new NextRequest("http://localhost:3000/api/talvy/expand", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        origin: "http://localhost:3000",
        "x-test-auth": "ok",
        "x-talvy-source": "webmcp",
      },
      body: JSON.stringify({
        entity: "products",
        ids: [1],
        relations: ["reviews"],
      }),
    });
    const webMcpRes = await handler.POST(webMcpReq, {
      params: Promise.resolve({ talvy: ["expand"] }),
    });
    expect(webMcpRes.status).toBe(200);
    const eventsAfterWebMcp = await runtime.store.listRecentUiEvents(ctx, 10);
    expect(eventsAfterWebMcp).toHaveLength(eventsAfterHuman.length);
  });
});
