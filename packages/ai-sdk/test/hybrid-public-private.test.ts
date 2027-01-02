import { createClient, type Client } from "@libsql/client";
import { createMemorySessionStore, createTalvyRuntime, type TalvyContext } from "@talvy/core";
import { drizzleEntity } from "@talvy/drizzle";
import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/libsql";
import { integer, sqliteTable, text } from "drizzle-orm/sqlite-core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { talvyToAiTools } from "../src/index.js";

const productsTable = sqliteTable("aisdk_hybrid_products", {
  id: integer("id").primaryKey(),
  name: text("name").notNull(),
  published: integer("published").notNull(),
});

const ordersTable = sqliteTable("aisdk_hybrid_orders", {
  id: integer("id").primaryKey(),
  tenantId: text("tenant_id").notNull(),
  totalCents: integer("total_cents").notNull(),
});

const aliceCtx: TalvyContext = {
  tenantId: "tenant_a",
  userId: "alice",
  sessionId: "sess_aisdk_hybrid",
  roles: ["customer"],
};

const openClients: Client[] = [];

afterEach(() => {
  while (openClients.length > 0) {
    openClients.pop()?.close();
  }
});

describe("AI SDK hybrid public and private tools", () => {
  it("exposes only public entities when ctx is null, fails closed on private entity calls, and writes zero session state", async () => {
    const client = createClient({ url: ":memory:" });
    openClients.push(client);

    await client.executeMultiple(`
      CREATE TABLE aisdk_hybrid_products (id INTEGER PRIMARY KEY, name TEXT NOT NULL, published INTEGER NOT NULL);
      CREATE TABLE aisdk_hybrid_orders (id INTEGER PRIMARY KEY, tenant_id TEXT NOT NULL, total_cents INTEGER NOT NULL);
      INSERT INTO aisdk_hybrid_products VALUES (1, 'Canvas Tote', 1), (2, 'Unpublished Tote', 0);
      INSERT INTO aisdk_hybrid_orders VALUES (50, 'tenant_a', 3200), (51, 'tenant_b', 7700);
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

    const store = createMemorySessionStore();
    const saveRefSpy = vi.spyOn(store, "saveRef");
    const appendLedgerSpy = vi.spyOn(store, "appendLedgerEntry");
    const appendUiEventSpy = vi.spyOn(store, "appendUiEvent");

    const runtime = createTalvyRuntime({
      entities: [products, orders],
      store,
    });
    const execOptions = { toolCallId: "tc-1", messages: [], context: {} };

    const anonTools = talvyToAiTools({ runtime, ctx: null });
    expect(anonTools["talvy_query"]?.description).toContain("products");
    expect(anonTools["talvy_query"]?.description).not.toContain("orders");
    expect(anonTools["talvy_check"]).toBeUndefined();

    const anonPublicResult = await anonTools["talvy_query"]?.execute?.(
      { entity: "products" },
      execOptions,
    );
    expect(anonPublicResult).toMatchObject({
      cols: ["id", "name"],
      rows: [[1, "Canvas Tote"]],
    });

    const anonPrivateResult = await anonTools["talvy_query"]?.execute?.(
      { entity: "orders" },
      execOptions,
    );
    expect(anonPrivateResult).toMatchObject({
      isError: true,
      error: { code: "UNAUTHORIZED", message: "Authentication required" },
    });

    // Anonymous tool calls must perform zero writes to the SessionStore.
    expect(saveRefSpy).toHaveBeenCalledTimes(0);
    expect(appendLedgerSpy).toHaveBeenCalledTimes(0);
    expect(appendUiEventSpy).toHaveBeenCalledTimes(0);

    const authTools = talvyToAiTools({ runtime, ctx: aliceCtx });
    expect(authTools["talvy_query"]?.description).toContain("orders");
    const authOrdersResult = await authTools["talvy_query"]?.execute?.(
      { entity: "orders" },
      execOptions,
    );
    expect(authOrdersResult).toMatchObject({
      cols: ["id", "totalCents"],
      rows: [[50, 3200]],
    });
  });

  it("returns zero tools when ctx is null for a private-only runtime", async () => {
    const client = createClient({ url: ":memory:" });
    openClients.push(client);

    await client.executeMultiple(`
      CREATE TABLE aisdk_hybrid_orders (id INTEGER PRIMARY KEY, tenant_id TEXT NOT NULL, total_cents INTEGER NOT NULL);
      INSERT INTO aisdk_hybrid_orders VALUES (50, 'tenant_a', 3200);
    `);

    const db = drizzle(client);
    const orders = drizzleEntity({
      name: "orders",
      db,
      table: ordersTable,
      expose: ["id", "totalCents"],
      scope: (ctx, t) => eq(t.tenantId, ctx.tenantId),
    });

    const privateOnlyRuntime = createTalvyRuntime({
      entities: [orders],
      store: createMemorySessionStore(),
    });

    expect(talvyToAiTools({ runtime: privateOnlyRuntime, ctx: null })).toEqual({});
  });
});
