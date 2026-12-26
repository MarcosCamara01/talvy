import { ElicitRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { createClient, type Client as LibsqlClient } from "@libsql/client";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import {
  createTalvyRuntime,
  defineAction,
  type TalvyContext,
} from "@talvy/core";
import {
  createDrizzleSessionStore,
  drizzleEntity,
  ensureTalvySessionStoreSchema,
} from "@talvy/drizzle";
import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/libsql";
import { integer, real, sqliteTable, text } from "drizzle-orm/sqlite-core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import {
  createTalvyMcpHttpHandler,
  createTalvyMcpServer,
  entityResourceUri,
  MCP_APP_MIME_TYPE,
  renderMcpAppHtml,
} from "../src/index.js";

const productsTable = sqliteTable("products", {
  id: integer("id").primaryKey(),
  tenantId: text("tenant_id").notNull(),
  name: text("name").notNull(),
  category: text("category").notNull(),
  priceCents: integer("price_cents").notNull(),
  stock: integer("stock").notNull(),
  active: integer("active", { mode: "boolean" }).notNull(),
  wholesaleCostCents: integer("wholesale_cost_cents").notNull(),
  internalCostMargin: real("internal_cost_margin").notNull(),
});

const productSchema = z.object({
  id: z.number().int(),
  tenantId: z.string(),
  name: z.string(),
  category: z.string(),
  priceCents: z.number().int(),
  stock: z.number().int(),
  active: z.boolean(),
  wholesaleCostCents: z.number().int(),
  internalCostMargin: z.number(),
});

const acmeAdminCtx: TalvyContext = {
  tenantId: "tenant_acme",
  userId: "user_alice",
  sessionId: "sess_acme_1",
  roles: ["admin", "reader"],
};

const acmeReaderOnlyCtx: TalvyContext = {
  tenantId: "tenant_acme",
  userId: "user_charlie",
  sessionId: "sess_acme_2",
  roles: ["reader"],
};

const unauthorizedCtx: TalvyContext = {
  tenantId: "tenant_acme",
  userId: "user_guest",
  sessionId: "sess_guest_1",
  roles: ["guest"],
};

const globexAdminCtx: TalvyContext = {
  tenantId: "tenant_globex",
  userId: "user_bob",
  sessionId: "sess_globex_1",
  roles: ["admin", "reader"],
};

const textContentBlockSchema = z.object({
  type: z.literal("text"),
  text: z.string(),
});

const cardSchema = z.object({
  kind: z.literal("talvy_card"),
  entity: z.string(),
  rows: z.array(z.record(z.string(), z.unknown())),
});

const toolCallEnvelopeSchema = z.object({
  isError: z.boolean().optional(),
  content: z.array(textContentBlockSchema),
  structuredContent: z.record(z.string(), z.unknown()).optional(),
  _meta: z
    .object({
      ui: z
        .object({
          resourceUri: z.string(),
        })
        .optional(),
      talvyCard: cardSchema.optional(),
    })
    .optional(),
});

const selectOutputSchema = z.object({
  entity: z.string(),
  count: z.number().int(),
  total: z.number().nullable().optional(),
  cols: z.array(z.string()),
  rows: z.array(z.array(z.unknown())),
  ref: z.string().optional(),
});

function rowIdsOf(parsed: z.infer<typeof selectOutputSchema>): readonly unknown[] {
  const idIndex = parsed.cols.indexOf("id");
  return parsed.rows.map((row) => row[idIndex]);
}

const awaitingConfirmationSchema = z.object({
  status: z.literal("awaiting_human_confirmation"),
  done: z.literal(false),
  confirmation: z.object({
    confirmationId: z.string().min(1),
    entity: z.string(),
    action: z.string(),
    summary: z.string(),
    ids: z.array(z.union([z.string(), z.number()])),
  }),
});

const executedActionSchema = z.object({
  status: z.literal("executed"),
  done: z.literal(true),
  receiptId: z.string().min(1),
  entity: z.string(),
  action: z.string(),
  ids: z.array(z.union([z.string(), z.number()])),
});

const publicErrorSchema = z.object({
  error: z.object({
    code: z.string(),
    message: z.string(),
  }),
});

const jsonRpcSuccessSchema = z.object({
  jsonrpc: z.literal("2.0"),
  id: z.union([z.string(), z.number()]),
  result: z.record(z.string(), z.unknown()),
});

const openClients: LibsqlClient[] = [];
const openMcpClosers: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (openMcpClosers.length > 0) {
    const close = openMcpClosers.pop();
    if (close !== undefined) {
      await close();
    }
  }
  while (openClients.length > 0) {
    openClients.pop()?.close();
  }
});

async function createSqliteFixture() {
  const libsql = createClient({ url: ":memory:" });
  openClients.push(libsql);

  await libsql.execute(`
    CREATE TABLE products (
      id INTEGER PRIMARY KEY,
      tenant_id TEXT NOT NULL,
      name TEXT NOT NULL,
      category TEXT NOT NULL,
      price_cents INTEGER NOT NULL,
      stock INTEGER NOT NULL,
      active INTEGER NOT NULL,
      wholesale_cost_cents INTEGER NOT NULL,
      internal_cost_margin REAL NOT NULL
    )
  `);

  await ensureTalvySessionStoreSchema(libsql);

  const db = drizzle(libsql);

  await db.insert(productsTable).values([
    {
      id: 1,
      tenantId: "tenant_acme",
      name: "Cotton Tee",
      category: "apparel",
      priceCents: 2500,
      stock: 10,
      active: true,
      wholesaleCostCents: 900,
      internalCostMargin: 0.64,
    },
    {
      id: 2,
      tenantId: "tenant_acme",
      name: "Wool Sweater",
      category: "apparel",
      priceCents: 6500,
      stock: 4,
      active: true,
      wholesaleCostCents: 2400,
      internalCostMargin: 0.63,
    },
    {
      id: 3,
      tenantId: "tenant_acme",
      name: "Ceramic Mug",
      category: "kitchen",
      priceCents: 1400,
      stock: 12,
      active: true,
      wholesaleCostCents: 400,
      internalCostMargin: 0.71,
    },
    {
      id: 4,
      tenantId: "tenant_globex",
      name: "Globex Laser",
      category: "hardware",
      priceCents: 9900,
      stock: 3,
      active: true,
      wholesaleCostCents: 3100,
      internalCostMargin: 0.68,
    },
  ]);

  const products = drizzleEntity({
    name: "products",
    description: "Catalog products",
    db,
    table: productsTable,
    schema: productSchema,
    expose: ["id", "name", "category", "priceCents", "stock", "active"],
    authorizeRead: (ctx) => ctx.roles.includes("reader"),
    scope: (ctx, t) => eq(t.tenantId, ctx.tenantId),
    actions: {
      restock: defineAction({
        risk: "reversible",
        description: "Set inventory stock level",
        params: { stock: z.number().int().nonnegative() },
        authorize: ({ ctx }) => ctx.roles.includes("admin"),
        execute: async ({ ids, params, tx }) => {
          for (const id of ids) {
            if (typeof id !== "number") {
              continue;
            }
            await tx
              .update(productsTable)
              .set({ stock: params.stock })
              .where(eq(productsTable.id, id));
          }
          return { updated: ids.length };
        },
      }),
      discontinue: defineAction({
        risk: "irreversible",
        description: "Permanently discontinue selected products",
        params: {},
        authorize: ({ ctx }) => ctx.roles.includes("admin"),
        summarize: ({ rows }) => `Discontinue ${rows.length} product(s)`,
        execute: async ({ ids, tx }) => {
          for (const id of ids) {
            if (typeof id !== "number") {
              continue;
            }
            await tx
              .update(productsTable)
              .set({ active: false })
              .where(eq(productsTable.id, id));
          }
          return { discontinued: ids.length };
        },
      }),
    },
  });

  const store = createDrizzleSessionStore(db);
  const runtime = createTalvyRuntime({
    entities: [products],
    store,
  });

  return { client: libsql, db, runtime };
}

function makeMcpPostRequest(
  payload: unknown,
  headers?: Readonly<Record<string, string>>,
): Request {
  return new Request("https://example.test/api/mcp", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      ...headers,
    },
    body: JSON.stringify(payload),
  });
}

describe("@talvy/mcp", () => {
  it("renders self-contained MCP App HTML with safe XSS escaping", () => {
    expect(entityResourceUri("products")).toBe("ui://talvy/entity/products");

    const html = renderMcpAppHtml({
      entityName: "products",
      title: 'Products </script><img src=x onerror="alert(1)">',
      endpoint: "/api/talvy/",
    });

    expect(html).toContain("<talvy-card");
    expect(html).toContain("ui/notifications/tool-result");
    expect(html).toContain("talvy/card-update");
    expect(html).toContain("talvy/query");
    expect(html).toContain("talvy/action");
    expect(html).toContain("talvy/confirm");
    expect(html).not.toContain('</script><img src=x onerror="alert(1)">');
    expect(html).toContain("&lt;/script&gt;&lt;img");
    expect(html).toContain("\\u003c/script\\u003e");
  });

  it("exposes tools, MCP App resources, scoped queries, confirmation gating, and auth errors over InMemoryTransport", async () => {
    const { db, runtime } = await createSqliteFixture();
    let currentCtx: TalvyContext = acmeAdminCtx;

    const server = createTalvyMcpServer({
      name: "talvy-test-server",
      version: "0.1.0",
      runtime,
      resolveContext: () => currentCtx,
      appEndpoint: "/api/talvy",
    });

    const [clientTransport, serverTransport] =
      InMemoryTransport.createLinkedPair();
    const client = new Client(
      {
        name: "talvy-test-client",
        version: "0.1.0",
      },
      {
        capabilities: {
          extensions: {
            "io.modelcontextprotocol/ui": {
              mimeTypes: [MCP_APP_MIME_TYPE],
            },
          },
        },
      },
    );

    await server.connect(serverTransport);
    await client.connect(clientTransport);
    openMcpClosers.push(async () => {
      await client.close();
      await server.close();
    });

    const toolsResult = await client.listTools();
    const toolNames = toolsResult.tools.map((tool) => tool.name);
    expect(toolNames).toEqual(["talvy_query", "talvy_act", "talvy_check"]);

    const resourcesResult = await client.listResources();
    expect(resourcesResult.resources).toEqual([
      expect.objectContaining({
        uri: "ui://talvy/entity/products",
        mimeType: MCP_APP_MIME_TYPE,
      }),
    ]);

    const readRes = await client.readResource({
      uri: "ui://talvy/entity/products",
    });
    expect(readRes.contents).toHaveLength(1);
    const firstResource = readRes.contents[0];
    expect(firstResource).toBeDefined();
    expect(firstResource?.mimeType).toBe(MCP_APP_MIME_TYPE);
    if (firstResource !== undefined && "text" in firstResource) {
      expect(firstResource.text).toContain("<talvy-card");
      expect(firstResource.text).toContain("ui/notifications/tool-result");
      expect(firstResource.text).toContain("/api/talvy");
    } else {
      throw new Error("Expected text resource content");
    }

    const selectRaw = await client.callTool({
      name: "talvy_query",
      arguments: {
        entity: "products",
        where: { category: "apparel" },
        orderBy: "priceCents:asc",
      },
    });
    const selectEnvelope = toolCallEnvelopeSchema.parse(selectRaw);
    expect(selectEnvelope.isError).toBeUndefined();
    expect(selectEnvelope._meta?.ui?.resourceUri).toBe(
      "ui://talvy/entity/products",
    );
    expect(selectEnvelope._meta?.talvyCard).toBeDefined();
    expect(selectEnvelope.structuredContent).toBeDefined();
    expect(selectEnvelope.structuredContent).not.toHaveProperty("_talvyCard");

    const firstSelectText = selectEnvelope.content[0]?.text ?? "";
    expect(firstSelectText).not.toContain("_talvyCard");
    const parsedSelect = selectOutputSchema.parse(selectEnvelope.structuredContent);
    expect(rowIdsOf(parsedSelect)).toEqual([1, 2]);
    expect(parsedSelect.count).toBe(2);
    expect(parsedSelect.ref).toBe("r1");

    for (const row of selectEnvelope._meta?.talvyCard?.rows ?? []) {
      expect(row).not.toHaveProperty("wholesaleCostCents");
      expect(row).not.toHaveProperty("internalCostMargin");
      expect(row).not.toHaveProperty("tenantId");
    }

    const restockRaw = await client.callTool({
      name: "talvy_act",
      arguments: {
        entity: "products",
        ref: parsedSelect.ref,
        action: "restock",
        params: { stock: 25 },
      },
    });
    const restockEnvelope = toolCallEnvelopeSchema.parse(restockRaw);
    expect(restockEnvelope.isError).toBeUndefined();
    const parsedRestock = executedActionSchema.parse(
      JSON.parse(restockEnvelope.content[0]?.text ?? ""),
    );
    expect(parsedRestock.ids).toEqual([1, 2]);

    const afterRestock = await db
      .select()
      .from(productsTable)
      .where(eq(productsTable.id, 1));
    expect(afterRestock[0]?.stock).toBe(25);

    const discontinueRaw = await client.callTool({
      name: "talvy_act",
      arguments: {
        entity: "products",
        ids: [1, 2],
        action: "discontinue",
      },
    });
    const discontinueEnvelope = toolCallEnvelopeSchema.parse(discontinueRaw);
    expect(discontinueEnvelope.isError).toBeUndefined();
    const parsedDiscontinue = awaitingConfirmationSchema.parse(
      JSON.parse(discontinueEnvelope.content[0]?.text ?? ""),
    );
    expect(parsedDiscontinue.status).toBe("awaiting_human_confirmation");
    expect(parsedDiscontinue.done).toBe(false);
    expect(parsedDiscontinue.confirmation.action).toBe("discontinue");
    expect(parsedDiscontinue.confirmation.ids).toEqual([1, 2]);

    const untouchedRows = await db
      .select()
      .from(productsTable)
      .where(eq(productsTable.id, 1));
    expect(untouchedRows[0]?.active).toBe(true);

    currentCtx = acmeReaderOnlyCtx;
    const forbiddenActionRaw = await client.callTool({
      name: "talvy_act",
      arguments: {
        entity: "products",
        ids: [1],
        action: "restock",
        params: { stock: 99 },
      },
    });
    const forbiddenActionEnvelope =
      toolCallEnvelopeSchema.parse(forbiddenActionRaw);
    expect(forbiddenActionEnvelope.isError).toBe(true);
    const forbiddenActionJson = publicErrorSchema.parse(
      JSON.parse(forbiddenActionEnvelope.content[0]?.text ?? ""),
    );
    expect(forbiddenActionJson.error.code).toBe("FORBIDDEN");

    currentCtx = unauthorizedCtx;
    const forbiddenReadRaw = await client.callTool({
      name: "talvy_query",
      arguments: { entity: "products" },
    });
    const forbiddenReadEnvelope =
      toolCallEnvelopeSchema.parse(forbiddenReadRaw);
    expect(forbiddenReadEnvelope.isError).toBe(true);
    const forbiddenReadText = forbiddenReadEnvelope.content[0]?.text ?? "";
    expect(forbiddenReadText).not.toContain("at ");
    const forbiddenReadJson = publicErrorSchema.parse(
      JSON.parse(forbiddenReadText),
    );
    expect(forbiddenReadJson.error.code).toBe("FORBIDDEN");
  });

  it("handles stateless Streamable HTTP authentication, initialize, tools/list, and isolated tools/call", async () => {
    const { runtime } = await createSqliteFixture();

    const handler = createTalvyMcpHttpHandler({
      name: "talvy-http-mcp",
      version: "0.1.0",
      runtime,
      getContext: (req) => {
        const token = req.headers.get("authorization");
        if (token === "Bearer acme-token") {
          return acmeAdminCtx;
        }
        if (token === "Bearer globex-token") {
          return globexAdminCtx;
        }
        return null;
      },
    });

    const unauthRes = await handler(
      makeMcpPostRequest({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/list",
      }),
    );
    expect(unauthRes.status).toBe(401);
    const unauthBody = publicErrorSchema.parse(await unauthRes.json());
    expect(unauthBody.error.code).toBe("UNAUTHORIZED");

    const initRes = await handler(
      makeMcpPostRequest(
        {
          jsonrpc: "2.0",
          id: 2,
          method: "initialize",
          params: {
            protocolVersion: "2025-03-26",
            capabilities: {},
            clientInfo: {
              name: "http-test-client",
              version: "1.0.0",
            },
          },
        },
        { authorization: "Bearer acme-token" },
      ),
    );
    expect(initRes.status).toBe(200);
    const initJson = jsonRpcSuccessSchema.parse(await initRes.json());
    const initResult = z
      .object({
        serverInfo: z.object({
          name: z.string(),
          version: z.string(),
        }),
      })
      .parse(initJson.result);
    expect(initResult.serverInfo).toEqual({
      name: "talvy-http-mcp",
      version: "0.1.0",
    });

    const listRes = await handler(
      makeMcpPostRequest(
        {
          jsonrpc: "2.0",
          id: 3,
          method: "tools/list",
          params: {},
        },
        { authorization: "Bearer acme-token" },
      ),
    );
    expect(listRes.status).toBe(200);
    const listJson = jsonRpcSuccessSchema.parse(await listRes.json());
    const listResult = z
      .object({
        tools: z.array(
          z.object({
            name: z.string(),
            _meta: z
              .object({
                ui: z.object({
                  resourceUri: z.string(),
                }),
              })
              .optional(),
          }),
        ),
      })
      .parse(listJson.result);
    expect(listResult.tools.map((t) => t.name)).toEqual(["talvy_query", "talvy_act", "talvy_check"]);

    const [acmeCallRes, globexCallRes] = await Promise.all([
      handler(
        makeMcpPostRequest(
          {
            jsonrpc: "2.0",
            id: 4,
            method: "tools/call",
            params: {
              name: "talvy_query",
              arguments: { entity: "products" },
            },
          },
          { authorization: "Bearer acme-token" },
        ),
      ),
      handler(
        makeMcpPostRequest(
          {
            jsonrpc: "2.0",
            id: 5,
            method: "tools/call",
            params: {
              name: "talvy_query",
              arguments: { entity: "products" },
            },
          },
          { authorization: "Bearer globex-token" },
        ),
      ),
    ]);

    expect(acmeCallRes.status).toBe(200);
    expect(globexCallRes.status).toBe(200);

    const acmeRpc = jsonRpcSuccessSchema.parse(await acmeCallRes.json());
    const globexRpc = jsonRpcSuccessSchema.parse(await globexCallRes.json());

    const acmeToolEnvelope = toolCallEnvelopeSchema.parse(acmeRpc.result);
    const globexToolEnvelope = toolCallEnvelopeSchema.parse(globexRpc.result);

    const acmeData = selectOutputSchema.parse(acmeToolEnvelope.structuredContent);
    const globexData = selectOutputSchema.parse(globexToolEnvelope.structuredContent);

    expect(rowIdsOf(acmeData)).toEqual([1, 2, 3]);
    expect(rowIdsOf(globexData)).toEqual([4]);
    // acme initialized without MCP Apps UI capabilities, so talvyCard is omitted from _meta.
    expect(acmeToolEnvelope.structuredContent).not.toHaveProperty("_talvyCard");
    expect(acmeToolEnvelope._meta?.talvyCard).toBeUndefined();
    // globex did not call initialize on this worker, so _meta.talvyCard stays available in _meta (never in structuredContent).
    expect(globexToolEnvelope.structuredContent).not.toHaveProperty("_talvyCard");
    expect(globexToolEnvelope._meta?.talvyCard?.rows).toHaveLength(1);
  });

  it("omits _meta.talvyCard for clients without MCP Apps UI capabilities and attaches it for MCP Apps hosts", async () => {
    const { runtime } = await createSqliteFixture();

    const server = createTalvyMcpServer({
      name: "talvy-plain-client-test",
      version: "0.1.0",
      runtime,
      resolveContext: () => acmeAdminCtx,
    });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const plainClient = new Client(
      { name: "claude-code", version: "2.1.357" },
      { capabilities: { roots: { listChanged: true } } },
    );
    await server.connect(serverTransport);
    await plainClient.connect(clientTransport);
    openMcpClosers.push(async () => {
      await plainClient.close();
      await server.close();
    });

    const plainRaw = await plainClient.callTool({
      name: "talvy_query",
      arguments: { entity: "products", where: { category: "apparel" } },
    });
    const plainEnvelope = toolCallEnvelopeSchema.parse(plainRaw);
    expect(plainEnvelope.structuredContent).not.toHaveProperty("_talvyCard");
    expect(plainEnvelope.content[0]?.text).not.toContain("_talvyCard");
    expect(plainEnvelope._meta?.talvyCard).toBeUndefined();

    const handler = createTalvyMcpHttpHandler({
      name: "talvy-http-apps-test",
      version: "0.1.0",
      runtime,
      getContext: (req) =>
        req.headers.get("authorization") === "Bearer apps-host"
          ? acmeAdminCtx
          : req.headers.get("authorization") === "Bearer cli-host"
            ? globexAdminCtx
            : null,
    });

    await handler(
      makeMcpPostRequest(
        {
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: {
            protocolVersion: "2025-11-25",
            capabilities: {
              extensions: {
                "io.modelcontextprotocol/ui": { mimeTypes: [MCP_APP_MIME_TYPE] },
              },
            },
            clientInfo: { name: "mcp-apps-host", version: "1.0.0" },
          },
        },
        { authorization: "Bearer apps-host" },
      ),
    );
    await handler(
      makeMcpPostRequest(
        {
          jsonrpc: "2.0",
          id: 2,
          method: "initialize",
          params: {
            protocolVersion: "2025-11-25",
            capabilities: { roots: { listChanged: true } },
            clientInfo: { name: "claude-code", version: "2.1.357" },
          },
        },
        { authorization: "Bearer cli-host" },
      ),
    );

    const appsCall = await handler(
      makeMcpPostRequest(
        { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "talvy_query", arguments: { entity: "products" } } },
        { authorization: "Bearer apps-host" },
      ),
    );
    const cliCall = await handler(
      makeMcpPostRequest(
        { jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "talvy_query", arguments: { entity: "products" } } },
        { authorization: "Bearer cli-host" },
      ),
    );

    const appsEnvelope = toolCallEnvelopeSchema.parse(jsonRpcSuccessSchema.parse(await appsCall.json()).result);
    const cliEnvelope = toolCallEnvelopeSchema.parse(jsonRpcSuccessSchema.parse(await cliCall.json()).result);

    expect(appsEnvelope.structuredContent).not.toHaveProperty("_talvyCard");
    expect(appsEnvelope._meta?.talvyCard?.rows).toHaveLength(3);
    expect(cliEnvelope.structuredContent).not.toHaveProperty("_talvyCard");
    expect(cliEnvelope._meta?.talvyCard).toBeUndefined();
  });

  it("gives the agent a link to pass on when an action waits for a person", async () => {
    const { runtime } = await createSqliteFixture();
    const handler = createTalvyMcpHttpHandler({
      name: "talvy-http-mcp",
      version: "0.1.0",
      runtime,
      getContext: () => acmeAdminCtx,
      approvalUrl: (confirmationId) => `https://shop.test/approvals/${confirmationId}`,
    });
    const commit = async (args: Readonly<Record<string, unknown>>) => {
      const request = {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "talvy_act", arguments: { entity: "products", ...args } },
      };
      const response: unknown = await (await handler(makeMcpPostRequest(request))).json();
      const { content, structuredContent } = toolCallEnvelopeSchema.parse(jsonRpcSuccessSchema.parse(response).result);
      return { text: JSON.parse(content[0]?.text ?? "") as unknown, structuredContent };
    };

    const staged = await commit({ ids: [1], action: "discontinue" });
    const { confirmation } = awaitingConfirmationSchema.parse(staged.text);
    const link = {
      approvalUrl: `https://shop.test/approvals/${confirmation.confirmationId}`,
      next: expect.stringContaining("talvy_check"),
    };
    expect(staged.text).toMatchObject(link);
    expect(staged.structuredContent).toMatchObject(link);

    const executed = await commit({ ids: [1], action: "restock", params: { stock: 3 } });
    expect(executed.text).toMatchObject({ status: "executed" });
    expect(executed.text).not.toHaveProperty("approvalUrl");
    expect(executed.text).not.toHaveProperty("next");
  });

  it("hides unexpected errors from the agent and prints them on the server", async () => {
    const print = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const { runtime, client } = await createSqliteFixture();
    const options = { name: "talvy-http-mcp", version: "0.1.0", runtime };
    const select = { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "talvy_query", arguments: { entity: "products" } } };

    const locked = new Error("The session database is locked");
    const signIn = createTalvyMcpHttpHandler({ ...options, getContext: () => Promise.reject(locked) });
    const refused = await signIn(makeMcpPostRequest(select));
    expect(refused.status).toBe(500);
    expect(await refused.text()).not.toContain("locked");
    expect(print).toHaveBeenCalledExactlyOnceWith(locked);

    await client.execute("DROP TABLE products");
    const handler = createTalvyMcpHttpHandler({ ...options, getContext: () => acmeAdminCtx });
    const answer = await (await handler(makeMcpPostRequest(select))).text();
    expect(answer).toContain("INTERNAL_ERROR");
    expect(answer).not.toMatch(/tenant_acme|no such table/);
    expect(print).toHaveBeenCalledTimes(2);
    expect(print).toHaveBeenLastCalledWith(expect.objectContaining({ message: expect.stringMatching(/products/) }));
    print.mockRestore();
  });

  it("rejects a misspelled argument and names the valid ones, in a single call and inside a batch", async () => {
    const { db, runtime } = await createSqliteFixture();
    const handler = createTalvyMcpHttpHandler({
      name: "talvy-http-mcp",
      version: "0.1.0",
      runtime,
      getContext: () => acmeAdminCtx,
    });
    const send = async (payload: unknown): Promise<unknown> => (await handler(makeMcpPostRequest(payload))).json();
    const call = (id: number, name: string, args: Readonly<Record<string, unknown>>) => ({
      jsonrpc: "2.0",
      id,
      method: "tools/call",
      params: { name, arguments: args },
    });
    const read = (response: unknown) => {
      const { id, result } = jsonRpcSuccessSchema.parse(response);
      const { isError = false, content, structuredContent } = toolCallEnvelopeSchema.parse(result);
      return { id, isError, text: content[0]?.text ?? "", structuredContent };
    };

    const single = read(await send(call(1, "talvy_query", { entity: "products", categry: "kitchen" })));
    expect(single.isError).toBe(true);
    expect(single.structuredContent).toBeUndefined();
    expect(single.text).toMatch(/Unknown: categry\. Allowed: .*\bwhere\b.*\borderBy, limit, offset, aggregate\b/);

    const batch = z.array(z.unknown()).parse(
      await send([
        call(2, "talvy_query", { entity: "products", where: { category: "kitchen" } }),
        call(3, "talvy_query", { entity: "products", categry: "kitchen" }),
        call(4, "talvy_act", { entity: "products", ids: [1], action: "restock", parms: { stock: 99 } }),
        call(5, "talvy_act", { entity: "products", ids: [1], action: "restock", params: { stok: 99 } }),
      ]),
    ).map(read);
    expect(batch.map(({ id, isError }) => [id, isError])).toEqual([[2, false], [3, true], [4, true], [5, true]]);
    expect(rowIdsOf(selectOutputSchema.parse(batch[0]?.structuredContent))).toEqual([3]);
    expect(batch[1]?.text).toContain("Unknown: categry. Allowed: ");
    expect(batch[2]?.text).toContain("Unknown: parms. Allowed: entity, action, where, expect, ids, ref, params");
    expect(batch[3]?.text).toContain("Unknown: stok. Allowed: stock");
    const [tee] = await db.select().from(productsTable).where(eq(productsTable.id, 1));
    expect(tee?.stock).toBe(10);

    const listed = z
      .object({ tools: z.array(z.object({ inputSchema: z.looseObject({}) })) })
      .parse(jsonRpcSuccessSchema.parse(await send({ jsonrpc: "2.0", id: 6, method: "tools/list" })).result);
    for (const { inputSchema } of listed.tools) {
      expect(inputSchema).toMatchObject({ type: "object", additionalProperties: false });
    }
  });

  it("supports toolMode entity with static MCP App resourceUri metadata on tools/list", async () => {
    const { db, runtime: compactRuntime } = await createSqliteFixture();
    const entityRuntime = createTalvyRuntime({
      entities: [...compactRuntime.entities.values()],
      store: createDrizzleSessionStore(db),
      toolMode: "entity",
    });
    const handler = createTalvyMcpHttpHandler({
      name: "talvy-entity-mode",
      version: "0.5.0",
      runtime: entityRuntime,
      getContext: () => acmeAdminCtx,
    });
    const listRes = await handler(
      makeMcpPostRequest({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
    );
    const listResult = z
      .object({
        tools: z.array(
          z.object({
            name: z.string(),
            _meta: z.object({ ui: z.object({ resourceUri: z.string() }) }).optional(),
          }),
        ),
      })
      .parse(jsonRpcSuccessSchema.parse(await listRes.json()).result);
    expect(listResult.tools.map((t) => t.name)).toEqual(["products_select", "products_act", "talvy_check"]);
    expect(listResult.tools.map((tool) => tool._meta?.ui.resourceUri)).toEqual([
      "ui://talvy/entity/products",
      "ui://talvy/entity/products",
      undefined,
    ]);
  });
});

describe("opt-in MCP approval forms", () => {
  it.each([
    { decision: "approve", answer: { action: "accept", content: { approve: true } }, status: "executed" },
    { decision: "refuse", answer: { action: "decline" }, status: "refused" },
    { decision: "cancel", answer: { action: "cancel" }, status: "refused" },
    { decision: "no", answer: { action: "accept", content: { approve: false } }, status: "refused" },
    { decision: "missing", answer: { action: "accept" }, status: "waiting" },
    { decision: "wrong type", answer: { action: "accept", content: { approve: "true" } }, status: "waiting" },
    { decision: "extra field", answer: { action: "accept", content: { approve: true, other: true } }, status: "waiting" },
    { decision: "unsupported", answer: undefined, status: "waiting" },
  ] as const)("handles $decision", async ({ answer, status }) => {
    const { runtime, db } = await createSqliteFixture();
    const server = createTalvyMcpServer({
      name: "shop", version: "1", runtime, resolveContext: () => acmeAdminCtx, elicitation: true,
    });
    const [left, right] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "test", version: "1" }, {
      capabilities: answer === undefined ? {} : { elicitation: { form: {} } },
    });
    if (answer) client.setRequestHandler(ElicitRequestSchema, async () => answer);
    const staged = vi.spyOn(runtime.store, "createConfirmation");
    await server.connect(right);
    await client.connect(left);
    try {
      const result = await client.callTool({ name: "talvy_act", arguments: { entity: "products", ids: [1], action: "discontinue" } });
      const record = await staged.mock.results[0]?.value;
      if (!record) throw new Error("Missing staged decision");
      const { confirmationId } = record;
      if (status === "waiting") {
        expect(result.structuredContent).toMatchObject({
          status: "awaiting_human_confirmation", approvalUrl: "/approvals/" + confirmationId,
        });
      } else {
        expect(result.structuredContent).toMatchObject({ status });
      }
      const checked = await client.callTool({ name: "talvy_check", arguments: { confirmationId } });
      expect(checked.structuredContent).toMatchObject({ status });
      expect(await db.select().from(productsTable).where(eq(productsTable.id, 1)))
        .toMatchObject([{ active: status !== "executed" }]);
      if (status === "waiting") await runtime.cancelConfirmation(acmeAdminCtx, confirmationId);
      await expect(runtime.confirmAction(acmeAdminCtx, confirmationId)).rejects.toThrow();
    } finally {
      await client.close();
      await server.close();
    }
  });
});

it("reports a committed MCP write without disclosing the store failure", async () => {
  const { runtime, db } = await createSqliteFixture();
  vi.spyOn(runtime.store, "invalidateRefs").mockRejectedValue(new Error("private diagnostic"));
  const print = vi.spyOn(console, "error").mockImplementation(() => undefined);
  try {
    const handler = createTalvyMcpHttpHandler({ name: "shop", version: "1", runtime, getContext: () => acmeAdminCtx });
    const response = await handler(makeMcpPostRequest({
      jsonrpc: "2.0", id: 1, method: "tools/call",
      params: { name: "talvy_act", arguments: { entity: "products", ids: [1], action: "restock", params: { stock: 31 } } },
    }));
    const body: unknown = await response.json();
    const { isError, content } = toolCallEnvelopeSchema.parse(jsonRpcSuccessSchema.parse(body).result);
    expect(isError).toBe(true);
    expect(JSON.parse(content[0]?.text ?? "")).toMatchObject({ error: { committed: true, receiptId: expect.stringMatching(/^rcpt_/) } });
    expect(JSON.stringify(body)).not.toMatch(/private diagnostic|stack|cause/);
    expect(await db.select().from(productsTable).where(eq(productsTable.id, 1))).toMatchObject([{ stock: 31 }]);
  } finally {
    print.mockRestore();
  }
});
