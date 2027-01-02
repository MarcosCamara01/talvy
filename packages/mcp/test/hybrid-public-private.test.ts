import { createClient } from "@libsql/client";
import { createMemorySessionStore, createTalvyRuntime, type TalvyContext } from "@talvy/core";
import { drizzleEntity } from "@talvy/drizzle";
import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/libsql";
import { integer, sqliteTable, text } from "drizzle-orm/sqlite-core";
import { describe, expect, it, onTestFinished } from "vitest";
import { createBearerContext, createTalvyMcpHttpHandler } from "../src/index.js";
import { listen } from "./helpers/http.js";

const productsTable = sqliteTable("mcp_hybrid_products", {
  id: integer("id").primaryKey(),
  name: text("name").notNull(),
  published: integer("published").notNull(),
});

const ordersTable = sqliteTable("mcp_hybrid_orders", {
  id: integer("id").primaryKey(),
  tenantId: text("tenant_id").notNull(),
  totalCents: integer("total_cents").notNull(),
});

const aliceCtx: TalvyContext = {
  tenantId: "tenant_a",
  userId: "alice",
  sessionId: "sess_mcp_hybrid",
  roles: ["customer"],
};

async function rpc(url: string | URL, method: string, params: Record<string, unknown>, token?: string) {
  const res = await fetch(url, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  return {
    status: res.status,
    wwwAuthenticate: res.headers.get("www-authenticate"),
    body: (await res.json()) as Record<string, unknown>,
  };
}

describe("MCP HTTP hybrid public and private entities", () => {
  it("exposes only public entities to anonymous MCP clients and full catalog to authenticated clients", async () => {
    const sql = createClient({ url: ":memory:" });
    onTestFinished(() => sql.close());

    await sql.executeMultiple(`
      CREATE TABLE mcp_hybrid_products (id INTEGER PRIMARY KEY, name TEXT NOT NULL, published INTEGER NOT NULL);
      CREATE TABLE mcp_hybrid_orders (id INTEGER PRIMARY KEY, tenant_id TEXT NOT NULL, total_cents INTEGER NOT NULL);
      INSERT INTO mcp_hybrid_products VALUES (1, 'Coffee Grinder', 1), (2, 'Hidden Draft', 0);
      INSERT INTO mcp_hybrid_orders VALUES (10, 'tenant_a', 12000), (11, 'tenant_b', 99999);
    `);

    const db = drizzle(sql);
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
    const handler = createTalvyMcpHttpHandler({
      name: "hybrid-shop",
      version: "1.0.0",
      runtime,
      enableJsonResponse: true,
      bearerChallenge: true,
      getContext: createBearerContext((token) => (token === "alice" ? aliceCtx : null)),
    });
    const { url } = await listen(handler);

    // Anonymous tools/list omits private orders metadata and talvy_check.
    const anonList = await rpc(url, "tools/list", {});
    expect(anonList.status).toBe(200);
    const anonListText = JSON.stringify(anonList.body);
    expect(anonListText).toContain("products");
    expect(anonListText).not.toContain("orders");
    expect(anonListText).not.toContain("talvy_check");

    // Anonymous query for products succeeds.
    const anonQuery = await rpc(url, "tools/call", {
      name: "talvy_query",
      arguments: { entity: "products" },
    });
    expect(anonQuery.status).toBe(200);
    expect(JSON.stringify(anonQuery.body)).toContain("Coffee Grinder");
    expect(JSON.stringify(anonQuery.body)).not.toContain("Hidden Draft");

    // Anonymous query for private orders fails with UNAUTHORIZED without leaking private rows.
    const anonPrivate = await rpc(url, "tools/call", {
      name: "talvy_query",
      arguments: { entity: "orders" },
    });
    expect(anonPrivate.status).toBe(200);
    const privateResult = anonPrivate.body["result"] as { isError?: boolean; content?: { text?: string }[] };
    expect(privateResult.isError).toBe(true);
    expect(JSON.stringify(privateResult)).toContain("UNAUTHORIZED");
    expect(JSON.stringify(privateResult)).not.toContain("12000");

    // Authenticated bearer sees both products and orders.
    const authList = await rpc(url, "tools/list", {}, "alice");
    expect(JSON.stringify(authList.body)).toContain("orders");

    const authOrders = await rpc(
      url,
      "tools/call",
      { name: "talvy_query", arguments: { entity: "orders" } },
      "alice",
    );
    expect(JSON.stringify(authOrders.body)).toContain("12000");
    expect(JSON.stringify(authOrders.body)).not.toContain("99999");

    // Expired or invalid Bearer token receives RFC 6750 401 instead of silent anonymous downgrade.
    const invalidBearer = await rpc(url, "tools/list", {}, "expired-token");
    expect(invalidBearer.status).toBe(401);
    expect(invalidBearer.wwwAuthenticate).toContain('error="invalid_token"');
  });
});
