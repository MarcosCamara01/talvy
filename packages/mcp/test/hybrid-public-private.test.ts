import { createClient } from "@libsql/client";
import {
  createMemorySessionStore,
  createTalvyRuntime,
  defineAction,
  type TalvyContext,
} from "@talvy/core";
import { drizzleEntity } from "@talvy/drizzle";
import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/libsql";
import { integer, sqliteTable, text } from "drizzle-orm/sqlite-core";
import { describe, expect, it, onTestFinished, vi } from "vitest";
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

async function createHybridRuntime() {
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
    actions: {
      refund: defineAction({
        risk: "irreversible",
        params: {},
        authorize: () => true,
        execute: async ({ ids }) => ({ refunded: ids }),
      }),
    },
  });

  const store = createMemorySessionStore();
  const runtime = createTalvyRuntime({
    entities: [products, orders],
    store,
  });

  return { runtime, store };
}

async function rpc(
  url: string | URL,
  method: string,
  params: Record<string, unknown>,
  authorization?: string,
) {
  const res = await fetch(url, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      ...(authorization !== undefined ? { authorization } : {}),
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  return {
    status: res.status,
    cacheControl: res.headers.get("cache-control"),
    vary: res.headers.get("vary"),
    wwwAuthenticate: res.headers.get("www-authenticate"),
    body: (await res.json()) as Record<string, unknown>,
  };
}

function parseToolError(body: Record<string, unknown>): Record<string, unknown> {
  const result = body["result"] as { isError?: boolean; content?: { text?: string }[] };
  expect(result.isError).toBe(true);
  const textContent = result.content?.[0]?.text;
  expect(typeof textContent).toBe("string");
  return JSON.parse(textContent ?? "{}") as Record<string, unknown>;
}

function expectHybridCacheHeaders(cacheControl: string | null, vary: string | null): void {
  expect(cacheControl).toBe("private, no-store");
  expect(vary).not.toBeNull();
  const varyTokens = (vary ?? "")
    .split(",")
    .map((token) => token.trim().toLowerCase());
  expect(varyTokens).toContain("authorization");
  expect(varyTokens).toContain("cookie");
}

describe("MCP HTTP hybrid public and private entities", () => {
  it("exposes only public entities and resources anonymously, prevents entity-existence oracles, and writes zero session state", async () => {
    const { runtime, store } = await createHybridRuntime();
    const saveRefSpy = vi.spyOn(store, "saveRef");
    const appendLedgerSpy = vi.spyOn(store, "appendLedgerEntry");
    const appendUiEventSpy = vi.spyOn(store, "appendUiEvent");

    const handler = createTalvyMcpHttpHandler({
      name: "hybrid-shop",
      version: "1.0.0",
      runtime,
      enableJsonResponse: true,
      bearerChallenge: true,
      getContext: createBearerContext((token) => (token === "alice" ? aliceCtx : null)),
    });
    const { url } = await listen(handler);

    // Anonymous tools/list omits private orders metadata and talvy_check, with hybrid cache headers.
    const anonList = await rpc(url, "tools/list", {});
    expect(anonList.status).toBe(200);
    expectHybridCacheHeaders(anonList.cacheControl, anonList.vary);
    const anonListText = JSON.stringify(anonList.body);
    expect(anonListText).toContain("products");
    expect(anonListText).not.toContain("orders");
    expect(anonListText).not.toContain("talvy_check");

    // Anonymous query for products succeeds with hybrid cache headers.
    const anonQuery = await rpc(url, "tools/call", {
      name: "talvy_query",
      arguments: { entity: "products" },
    });
    expect(anonQuery.status).toBe(200);
    expectHybridCacheHeaders(anonQuery.cacheControl, anonQuery.vary);
    expect(JSON.stringify(anonQuery.body)).toContain("Coffee Grinder");
    expect(JSON.stringify(anonQuery.body)).not.toContain("Hidden Draft");

    // Anonymous query for private orders and nonexistent entity produce identical UNAUTHORIZED errors (no oracle).
    const anonPrivate = await rpc(url, "tools/call", {
      name: "talvy_query",
      arguments: { entity: "orders" },
    });
    const anonMissing = await rpc(url, "tools/call", {
      name: "talvy_query",
      arguments: { entity: "does_not_exist" },
    });
    expect(anonPrivate.status).toBe(200);
    expect(anonMissing.status).toBe(200);
    const privateError = parseToolError(anonPrivate.body);
    const missingError = parseToolError(anonMissing.body);
    expect(privateError).toEqual({
      error: {
        code: "UNAUTHORIZED",
        message: "Authentication required",
      },
    });
    expect(privateError).toEqual(missingError);
    expect(JSON.stringify(anonPrivate.body)).not.toContain("orders");
    expect(JSON.stringify(anonPrivate.body)).not.toContain("12000");

    // Anonymous resources/list and resources/read expose only public products.
    const anonResources = await rpc(url, "resources/list", {});
    expect(anonResources.status).toBe(200);
    expectHybridCacheHeaders(anonResources.cacheControl, anonResources.vary);
    const anonResourceUris = (
      (anonResources.body["result"] as { resources?: { uri: string }[] }).resources ?? []
    ).map((resource) => resource.uri);
    expect(anonResourceUris).toEqual(["ui://talvy/entity/products"]);

    const anonReadPublic = await rpc(url, "resources/read", {
      uri: "ui://talvy/entity/products",
    });
    expect(anonReadPublic.status).toBe(200);
    const publicContents = (
      anonReadPublic.body["result"] as { contents?: { uri: string; text?: string }[] }
    ).contents;
    expect(publicContents).toHaveLength(1);
    expect(publicContents?.[0]?.uri).toBe("ui://talvy/entity/products");

    const anonReadPrivate = await rpc(url, "resources/read", {
      uri: "ui://talvy/entity/orders",
    });
    expect(anonReadPrivate.status).toBe(200);
    expect(anonReadPrivate.body["error"]).toMatchObject({ code: -32602 });
    expect(anonReadPrivate.body["result"]).toBeUndefined();

    // Anonymous calls must perform zero writes to the SessionStore.
    expect(saveRefSpy).toHaveBeenCalledTimes(0);
    expect(appendLedgerSpy).toHaveBeenCalledTimes(0);
    expect(appendUiEventSpy).toHaveBeenCalledTimes(0);

    // Authenticated bearer sees both products and orders tools and resources.
    const authList = await rpc(url, "tools/list", {}, "Bearer alice");
    expect(authList.status).toBe(200);
    expectHybridCacheHeaders(authList.cacheControl, authList.vary);
    expect(JSON.stringify(authList.body)).toContain("orders");

    const authOrders = await rpc(
      url,
      "tools/call",
      { name: "talvy_query", arguments: { entity: "orders" } },
      "Bearer alice",
    );
    expect(authOrders.status).toBe(200);
    expectHybridCacheHeaders(authOrders.cacheControl, authOrders.vary);
    expect(JSON.stringify(authOrders.body)).toContain("12000");
    expect(JSON.stringify(authOrders.body)).not.toContain("99999");

    const authResources = await rpc(url, "resources/list", {}, "Bearer alice");
    const authResourceUris = (
      (authResources.body["result"] as { resources?: { uri: string }[] }).resources ?? []
    ).map((resource) => resource.uri);
    expect(authResourceUris).toEqual(["ui://talvy/entity/products", "ui://talvy/entity/orders"]);

    const authReadPrivate = await rpc(
      url,
      "resources/read",
      { uri: "ui://talvy/entity/orders" },
      "Bearer alice",
    );
    expect(authReadPrivate.status).toBe(200);
    expect(authReadPrivate.body["error"]).toBeUndefined();
  });

  it("fails closed with 401, Cache-Control: no-store, and WWW-Authenticate on invalid Authorization headers", async () => {
    const { runtime } = await createHybridRuntime();
    const metadataUrl = "https://shop.test/.well-known/oauth-protected-resource";

    const defaultHandler = createTalvyMcpHttpHandler({
      name: "hybrid-default-challenge",
      version: "1.0.0",
      runtime,
      enableJsonResponse: true,
      getContext: createBearerContext((token) => (token === "alice" ? aliceCtx : null)),
    });
    const metadataHandler = createTalvyMcpHttpHandler({
      name: "hybrid-oauth-metadata",
      version: "1.0.0",
      runtime,
      enableJsonResponse: true,
      resourceMetadataUrl: metadataUrl,
      getContext: createBearerContext((token) => (token === "alice" ? aliceCtx : null)),
    });

    const defaultServer = await listen(defaultHandler);
    const metadataServer = await listen(metadataHandler);

    const invalidHeaders = [
      { header: "Bearer expired-token", expectInvalidToken: true },
      { header: "Token secret-token", expectInvalidToken: false },
      { header: "Basic dXNlcjpwYXNz", expectInvalidToken: false },
      { header: "Bearerbad", expectInvalidToken: false },
    ] as const;

    for (const { header, expectInvalidToken } of invalidHeaders) {
      const defaultRes = await rpc(defaultServer.url, "tools/list", {}, header);
      expect(defaultRes.status).toBe(401);
      expect(defaultRes.cacheControl).toBe("no-store");
      if (expectInvalidToken) {
        expect(defaultRes.wwwAuthenticate).toBe('Bearer error="invalid_token"');
      } else {
        expect(defaultRes.wwwAuthenticate).toBe("Bearer");
      }

      const metadataRes = await rpc(metadataServer.url, "tools/list", {}, header);
      expect(metadataRes.status).toBe(401);
      expect(metadataRes.cacheControl).toBe("no-store");
      if (expectInvalidToken) {
        expect(metadataRes.wwwAuthenticate).toBe(
          `Bearer resource_metadata="${metadataUrl}", error="invalid_token"`,
        );
      } else {
        expect(metadataRes.wwwAuthenticate).toBe(`Bearer resource_metadata="${metadataUrl}"`);
      }
    }
  });

  it("attaches hybrid Cache-Control and Vary headers to SSE responses", async () => {
    const { runtime } = await createHybridRuntime();
    const handler = createTalvyMcpHttpHandler({
      name: "hybrid-sse",
      version: "1.0.0",
      runtime,
      enableJsonResponse: false,
      getContext: createBearerContext((token) => (token === "alice" ? aliceCtx : null)),
    });
    const { url } = await listen(handler);

    const res = await fetch(url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
    });
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/event-stream");
    expectHybridCacheHeaders(res.headers.get("cache-control"), res.headers.get("vary"));
    const bodyText = await res.text();
    expect(bodyText).toContain("products");
    expect(bodyText).not.toContain("orders");
  });

  it("does not expose talvy_check schema validation errors to anonymous callers when private irreversible actions exist", async () => {
    const { runtime } = await createHybridRuntime();
    const handler = createTalvyMcpHttpHandler({
      name: "hybrid-check-guard",
      version: "1.0.0",
      runtime,
      enableJsonResponse: true,
      getContext: createBearerContext((token) => (token === "alice" ? aliceCtx : null)),
    });
    const { url } = await listen(handler);

    const checkProbe = await rpc(url, "tools/call", {
      name: "talvy_check",
      arguments: {},
    });
    expect(checkProbe.status).toBe(200);
    expect(checkProbe.body["error"]).toBeUndefined();
    const probeResult = checkProbe.body["result"] as {
      isError?: boolean;
      content?: { text?: string }[];
    };
    expect(probeResult.isError).toBe(true);
    const parsed = JSON.parse(probeResult.content?.[0]?.text ?? "{}") as {
      error?: { code?: string };
    };
    expect(parsed.error?.code).toBe("UNAUTHORIZED");
    expect(JSON.stringify(checkProbe.body)).not.toContain("confirmationId");
  });
});
