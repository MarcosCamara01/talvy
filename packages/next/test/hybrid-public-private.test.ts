import { createClient, type Client } from "@libsql/client";
import { createMemorySessionStore, createTalvyRuntime, type TalvyContext } from "@talvy/core";
import { drizzleEntity } from "@talvy/drizzle";
import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/libsql";
import { integer, sqliteTable, text } from "drizzle-orm/sqlite-core";
import { NextRequest } from "next/server";
import { afterEach, describe, expect, it } from "vitest";
import { createNextDiscoveryHandler, createTalvyHandler } from "../src/index.js";

const productsTable = sqliteTable("next_hybrid_products", {
  id: integer("id").primaryKey(),
  name: text("name").notNull(),
  published: integer("published").notNull(),
});

const ordersTable = sqliteTable("next_hybrid_orders", {
  id: integer("id").primaryKey(),
  tenantId: text("tenant_id").notNull(),
  totalCents: integer("total_cents").notNull(),
});

const aliceCtx: TalvyContext = {
  tenantId: "tenant_a",
  userId: "alice",
  sessionId: "sess_next_1",
  roles: ["customer"],
};

const openClients: Client[] = [];

afterEach(() => {
  while (openClients.length > 0) {
    openClients.pop()?.close();
  }
});

describe("Next.js hybrid public and private handlers", () => {
  it("serves public catalog queries and discovery anonymously while enforcing 401 on private entities and session routes", async () => {
    const client = createClient({ url: ":memory:" });
    openClients.push(client);

    await client.executeMultiple(`
      CREATE TABLE next_hybrid_products (id INTEGER PRIMARY KEY, name TEXT NOT NULL, published INTEGER NOT NULL);
      CREATE TABLE next_hybrid_orders (id INTEGER PRIMARY KEY, tenant_id TEXT NOT NULL, total_cents INTEGER NOT NULL);
      INSERT INTO next_hybrid_products VALUES (1, 'Backpack', 1), (2, 'Secret Draft', 0);
      INSERT INTO next_hybrid_orders VALUES (10, 'tenant_a', 5500), (11, 'tenant_b', 9900);
    `);

    const db = drizzle(client);
    const products = drizzleEntity({
      name: "products",
      access: "public",
      db,
      table: productsTable,
      expose: ["id", "name"],
      scope: (_ctx, t) => eq(t.published, 1),
    });
    const orders = drizzleEntity({
      name: "orders",
      db,
      table: ordersTable,
      expose: ["id", "totalCents"],
      scope: (ctx, t) => eq(t.tenantId, ctx.tenantId),
    });

    const runtime = createTalvyRuntime({
      entities: [products, orders],
      store: createMemorySessionStore(),
    });
    const getContext = (req: Request): TalvyContext | null =>
      req.headers.get("x-session") === "alice" ? aliceCtx : null;

    const handler = createTalvyHandler({ runtime, getContext });
    const discovery = createNextDiscoveryHandler(runtime, { getContext });

    // Anonymous discovery exposes only public products.
    const anonDiscRes = await discovery(
      new NextRequest("http://localhost:3000/.well-known/talvy.json"),
    );
    expect(anonDiscRes?.status).toBe(200);
    const anonManifest = (await anonDiscRes!.json()) as { entities: { name: string }[] };
    expect(anonManifest.entities.map((e) => e.name)).toEqual(["products"]);
    expect(anonDiscRes!.headers.get("cache-control")).toBe("private, no-store");

    // Anonymous POST /api/talvy/query succeeds for products.
    const anonQueryRes = await handler.POST(
      new NextRequest("http://localhost:3000/api/talvy/query", {
        method: "POST",
        headers: { "content-type": "application/json", origin: "http://localhost:3000" },
        body: JSON.stringify({ entity: "products" }),
      }),
      { params: Promise.resolve({ talvy: ["query"] }) },
    );
    expect(anonQueryRes.status).toBe(200);
    const anonQueryBody = (await anonQueryRes.json()) as { card: { rows: unknown[] } };
    expect(anonQueryBody.card.rows).toEqual([{ id: 1, name: "Backpack" }]);

    // Anonymous POST /api/talvy/query on orders returns 401.
    const anonPrivateRes = await handler.POST(
      new NextRequest("http://localhost:3000/api/talvy/query", {
        method: "POST",
        headers: { "content-type": "application/json", origin: "http://localhost:3000" },
        body: JSON.stringify({ entity: "orders" }),
      }),
      { params: Promise.resolve({ talvy: ["query"] }) },
    );
    expect(anonPrivateRes.status).toBe(401);

    // Anonymous GET /api/talvy/ui-state and /api/talvy/state remain 401.
    const anonUiStateRes = await handler.GET(
      new NextRequest("http://localhost:3000/api/talvy/ui-state"),
      { params: Promise.resolve({ talvy: ["ui-state"] }) },
    );
    expect(anonUiStateRes.status).toBe(401);

    // Authenticated callers get both entities in discovery and can query orders.
    const authDiscRes = await discovery(
      new NextRequest("http://localhost:3000/.well-known/talvy.json", {
        headers: { "x-session": "alice" },
      }),
    );
    const authManifest = (await authDiscRes!.json()) as { entities: { name: string }[] };
    expect(authManifest.entities.map((e) => e.name)).toEqual(["products", "orders"]);

    const authOrdersRes = await handler.POST(
      new NextRequest("http://localhost:3000/api/talvy/query", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          origin: "http://localhost:3000",
          "x-session": "alice",
        },
        body: JSON.stringify({ entity: "orders" }),
      }),
      { params: Promise.resolve({ talvy: ["query"] }) },
    );
    expect(authOrdersRes.status).toBe(200);
    const authOrdersBody = (await authOrdersRes.json()) as { card: { rows: unknown[] } };
    expect(authOrdersBody.card.rows).toEqual([{ id: 10, totalCents: 5500 }]);
  });
});
