import { createClient, type Client } from "@libsql/client";
import {
  STANDALONE_ENTITY,
  TalvyError,
  createTalvyRuntime,
  defineAction,
  defineStandaloneAction,
  type TalvyContext,
  type TalvyToolMode,
} from "@talvy/core";
import {
  createDrizzleSessionStore,
  drizzleEntity,
  ensureTalvySessionStoreSchema,
} from "@talvy/drizzle";
import { generateText, stepCountIs } from "ai";
import { MockLanguageModelV4 } from "ai/test";
import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/libsql";
import { integer, real, sqliteTable, text } from "drizzle-orm/sqlite-core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { talvyToAiTools, verifyAiSdkResult, type TalvyAiToolSet } from "../src/index.js";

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

const suppliersTable = sqliteTable("suppliers", {
  id: integer("id").primaryKey(),
  tenantId: text("tenant_id").notNull(),
  name: text("name").notNull(),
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

const supplierSchema = z.object({
  id: z.number().int(),
  tenantId: z.string(),
  name: z.string(),
});

const adminCtx: TalvyContext = {
  tenantId: "tenant_acme",
  userId: "user_alice",
  sessionId: "sess_tools_1",
  roles: ["admin"],
};

const viewerCtx: TalvyContext = {
  tenantId: "tenant_acme",
  userId: "user_bob",
  sessionId: "sess_tools_2",
  roles: ["viewer"],
};

const openClients: Client[] = [];

afterEach(() => {
  while (openClients.length > 0) {
    openClients.pop()?.close();
  }
});

async function createFixture() {
  const client = createClient({ url: ":memory:" });
  openClients.push(client);

  await client.execute(`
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

  await client.execute(`
    CREATE TABLE suppliers (
      id INTEGER PRIMARY KEY,
      tenant_id TEXT NOT NULL,
      name TEXT NOT NULL
    )
  `);

  await ensureTalvySessionStoreSchema(client);

  const db = drizzle(client);
  await db.insert(productsTable).values([
    {
      id: 1,
      tenantId: "tenant_acme",
      name: "Thermal Flask",
      category: "kitchen",
      priceCents: 2400,
      stock: 5,
      active: true,
      wholesaleCostCents: 800,
      internalCostMargin: 0.67,
    },
    {
      id: 2,
      tenantId: "tenant_acme",
      name: "Ceramic Mug",
      category: "kitchen",
      priceCents: 1200,
      stock: 12,
      active: true,
      wholesaleCostCents: 400,
      internalCostMargin: 0.66,
    },
    {
      id: 3,
      tenantId: "tenant_globex",
      name: "Globex Prototype",
      category: "hardware",
      priceCents: 9900,
      stock: 20,
      active: true,
      wholesaleCostCents: 2000,
      internalCostMargin: 0.8,
    },
  ]);

  await db.insert(suppliersTable).values([
    { id: 10, tenantId: "tenant_acme", name: "Nordic Goods" },
  ]);

  const products = drizzleEntity({
    name: "products",
    description: "Catalog products",
    db,
    table: productsTable,
    schema: productSchema,
    expose: ["id", "name", "category", "priceCents", "stock", "active"],
    scope: (ctx, t) => eq(t.tenantId, ctx.tenantId),
    actions: {
      restock: defineAction({
        risk: "reversible",
        description: "Set product stock level",
        params: { stock: z.number().int().nonnegative() },
        authorize: ({ ctx }) => ctx.roles.includes("admin"),
        execute: async ({ ids, params, tx }) => {
          for (const id of ids) {
            if (typeof id === "number") {
              await tx
                .update(productsTable)
                .set({ stock: params.stock })
                .where(eq(productsTable.id, id));
            }
          }
          return { updated: ids.length };
        },
      }),
      archive: defineAction({
        risk: "irreversible",
        description: "Permanently deactivate products",
        params: { reason: z.string().min(1) },
        authorize: ({ ctx }) => ctx.roles.includes("admin"),
        summarize: ({ rows, params }) =>
          `Archive ${rows.length} product(s): ${params.reason}`,
        execute: async ({ ids, tx }) => {
          for (const id of ids) {
            if (typeof id === "number") {
              await tx
                .update(productsTable)
                .set({ active: false })
                .where(eq(productsTable.id, id));
            }
          }
          return { archived: ids.length };
        },
      }),
    },
  });

  const suppliers = drizzleEntity({
    name: "suppliers",
    db,
    table: suppliersTable,
    schema: supplierSchema,
    expose: ["id", "name"],
    scope: (ctx, t) => eq(t.tenantId, ctx.tenantId),
  });

  const store = createDrizzleSessionStore(db);
  const runtime = createTalvyRuntime({
    entities: [products, suppliers],
    store,
  });

  return { client, db, runtime };
}

const zeroUsage = {
  inputTokens: {
    total: 10,
    noCache: 10,
    cacheRead: 0,
    cacheWrite: 0,
  },
  outputTokens: {
    total: 10,
    text: 10,
    reasoning: 0,
  },
};

describe("talvyToAiTools", () => {
  it("rejects malformed direct calls before invoking the runtime", async () => {
    const { runtime } = await createFixture();
    const dispatch = vi.spyOn(runtime, "callTool");
    const execute = talvyToAiTools({ runtime, ctx: adminCtx })["talvy_query"]?.execute;
    if (!execute) throw new Error("Missing query tool");
    for (const input of [null, [], { entity: "products", limit: -1 }, { entity: "products", confirm: true }]) {
      const result: unknown = await Reflect.apply(execute, undefined, [input, { toolCallId: "bad", messages: [] }]);
      expect(result).toMatchObject({ isError: true, error: { code: "INVALID_INPUT" } });
    }
    expect(dispatch).not.toHaveBeenCalled();
  });

  it("does not execute cancelled writes and isolates an aborted read from another session", async () => {
    const { runtime } = await createFixture();
    const dispatch = vi.spyOn(runtime, "callTool");
    const tools = talvyToAiTools({ runtime, ctx: adminCtx });
    const options = { toolCallId: "a", messages: [], context: {} };
    const cancelled = new AbortController();
    cancelled.abort("private reason");
    await expect(tools["talvy_act"]?.execute?.(
      { entity: "products", action: "restock", ids: [1], params: { stock: 100 } },
      { ...options, abortSignal: cancelled.signal },
    )).rejects.toMatchObject({ name: "AbortError" });
    expect(dispatch).not.toHaveBeenCalled();

    const pending = new AbortController();
    dispatch.mockImplementationOnce(() => new Promise(() => {}));
    const first = tools["talvy_query"]?.execute?.({ entity: "products" }, { ...options, abortSignal: pending.signal });
    const second = talvyToAiTools({ runtime, ctx: viewerCtx })["talvy_query"]?.execute?.(
      { entity: "products" }, { ...options, toolCallId: "b" },
    );
    pending.abort();
    await expect(first).rejects.toMatchObject({ name: "AbortError" });
    await expect(second).resolves.toMatchObject({ count: 2 });
    expect(dispatch.mock.calls.map(([ctx]) => ctx?.sessionId)).toEqual([adminCtx.sessionId, viewerCtx.sessionId]);
  });

  it("keeps internal Talvy errors and diagnostic hints out of tool results", async () => {
    const { runtime } = await createFixture();
    const print = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      vi.spyOn(runtime, "callTool").mockRejectedValueOnce(
        new TalvyError("INTERNAL_ERROR", "private SQL", { hint: "private hint", details: { stack: "private" } }),
      );
      const result = await talvyToAiTools({ runtime, ctx: adminCtx })["talvy_query"]?.execute?.(
        { entity: "products" }, { toolCallId: "err", messages: [], context: {} },
      );
      expect(result).toEqual({ isError: true, error: { code: "INTERNAL_ERROR", message: "Internal server error" } });
    } finally {
      print.mockRestore();
    }
  });

  it("omits nested UI metadata and tolerates non-JSON data in model output", async () => {
    const { runtime } = await createFixture();
    const output = {
      status: "executed" as const, done: true as const, entity: "products", action: "restock", ids: [1],
      receiptId: "rcpt",
      data: {
        updated: 1,
        stack: "warehouse-a",
        _talvyCard: { rows: ["private"] },
        cause: { name: "Error", message: "boom", stack: "Error: boom\n    at private.ts:1" },
      },
    };
    const convert = talvyToAiTools({ runtime, ctx: adminCtx })["talvy_act"]?.toModelOutput;
    if (!convert) throw new Error("Missing model output converter");
    const options = { input: {}, toolCallId: "call", output };
    const model = await convert(options);
    expect(JSON.stringify(model)).not.toContain("private");
    expect(JSON.stringify(model)).toContain("updated");
    expect(JSON.stringify(model)).toContain("warehouse-a");
    const circular = { ...output, data: {} };
    Object.assign(circular.data, { self: circular });
    expect(await convert({ ...options, output: circular })).toMatchObject({
      type: "json", value: { isError: true, error: { code: "INTERNAL_ERROR" } },
    });
  });

  it("converts registered entities in compact and entity modes and enforces entity subset filtering", async () => {
    const { runtime, db } = await createFixture();

    const allTools = talvyToAiTools({ runtime, ctx: adminCtx });
    expect(Object.keys(allTools)).toEqual(["talvy_query", "talvy_act"]);

    const filteredTools = talvyToAiTools({
      runtime,
      ctx: adminCtx,
      entities: ["suppliers"],
    });
    // Compact mode filters catalog metadata and schemas strictly to allowed entities.
    expect(Object.keys(filteredTools)).toEqual(["talvy_query"]);
    expect(filteredTools["talvy_query"]?.description).toContain("suppliers");
    expect(filteredTools["talvy_query"]?.description).not.toContain("products");
    expect(Object.keys(talvyToAiTools({ runtime, ctx: adminCtx, entities: [] }))).toEqual([]);

    // Entity subset filtering must also reject disallowed entities at runtime.
    const blockedQuery = await filteredTools["talvy_query"]?.execute?.(
      { entity: "products" },
      { toolCallId: "tc_blocked_q", messages: [], context: {} },
    );
    expect(blockedQuery).toMatchObject({ isError: true, error: { code: "FORBIDDEN" } });

    const allowedQuery = await filteredTools["talvy_query"]?.execute?.(
      { entity: "suppliers" },
      { toolCallId: "tc_ok_q", messages: [], context: {} },
    );
    expect(allowedQuery).toMatchObject({ entity: "suppliers", count: 1 });

    // Entity mode exposes per-entity select + unified act and filters tool names directly.
    const entityRuntime = createTalvyRuntime({
      entities: [...runtime.entities.values()],
      store: createDrizzleSessionStore(db),
      toolMode: "entity",
    });
    expect(Object.keys(talvyToAiTools({ runtime: entityRuntime, ctx: adminCtx }))).toEqual([
      "products_select",
      "products_act",
      "suppliers_select",
    ]);
    expect(
      Object.keys(
        talvyToAiTools({ runtime: entityRuntime, ctx: adminCtx, entities: ["suppliers"] }),
      ),
    ).toEqual(["suppliers_select"]);
  });

  it.each<TalvyToolMode>(["compact", "entity"])("runs standalone actions, unless the entity list leaves them out (%s mode)", async (toolMode) => {
    const { runtime: catalog, db } = await createFixture();
    const sendDigest = vi.fn(async () => ({ recipients: 3 }));
    const runtime = createTalvyRuntime({
      entities: [...catalog.entities.values()],
      actions: {
        sendDigest: defineStandaloneAction({ risk: "reversible", params: {}, authorize: () => true, execute: sendDigest }),
      },
      store: createDrizzleSessionStore(db),
      toolMode,
    });
    const act = async (tools: TalvyAiToolSet, args: Record<string, unknown>) =>
      tools["talvy_act"]?.execute?.(args, { toolCallId: "tc_digest", messages: [], context: {} });

    const productsOnly = talvyToAiTools({ runtime, ctx: adminCtx, entities: ["products"] });
    expect(productsOnly["talvy_act"]?.description ?? "").not.toContain("sendDigest");
    for (const args of [{ action: "sendDigest" }, { entity: STANDALONE_ENTITY, action: "sendDigest" }]) {
      const blocked = await act(productsOnly, args);
      expect(blocked).toEqual(toolMode === "compact" ? expect.objectContaining({ isError: true }) : undefined);
    }
    expect(sendDigest).not.toHaveBeenCalled();

    const withActions = talvyToAiTools({ runtime, ctx: adminCtx, entities: ["products", STANDALONE_ENTITY] });
    const output = await act(withActions, { action: "sendDigest" });

    expect(output).toMatchObject({ status: "executed", data: { recipients: 3 } });
    const steps = [{ toolResults: [{ toolName: "talvy_act", toolCallId: "tc_digest", input: { action: "sendDigest" }, output }] }];
    expect(verifyAiSdkResult({ steps, expectedWriteTools: ["talvy_act"] })).toMatchObject({
      kind: "confirmed",
      receipt: { entity: STANDALONE_ENTITY, action: "sendDigest" },
    });
  });

  it("executes query tool returning columnar rows and _talvyCard with tenant isolation and zero unexposed columns", async () => {
    const { runtime } = await createFixture();
    const tools = talvyToAiTools({ runtime, ctx: adminCtx });

    const queryTool = tools["talvy_query"];
    expect(queryTool?.execute).toBeDefined();

    const output = await queryTool?.execute?.(
      { entity: "products", orderBy: "id:asc" },
      { toolCallId: "tc_1", messages: [], context: {} },
    );

    expect(output).toBeDefined();
    if (output === undefined || !("cols" in output)) {
      throw new Error("Expected select tool output");
    }

    expect(output.entity).toBe("products");
    expect(output.cols).toEqual(["id", "name", "category", "priceCents", "stock", "active"]);
    expect(output.rows.map((r) => r[0])).toEqual([1, 2]);
    expect(output.ref).toBe("r1");
    expect(output._talvyCard.kind).toBe("talvy_card");
    expect(output._talvyCard.rows).toHaveLength(2);

    for (const row of output._talvyCard.rows) {
      expect(row).not.toHaveProperty("wholesaleCostCents");
      expect(row).not.toHaveProperty("internalCostMargin");
      expect(row).not.toHaveProperty("tenantId");
    }
    expect(output.cols).not.toContain("wholesaleCostCents");
    expect(output.cols).not.toContain("internalCostMargin");
  });

  it("executes reversible actions directly and stages human confirmation for irreversible actions", async () => {
    const { db, runtime } = await createFixture();
    const tools = talvyToAiTools({ runtime, ctx: adminCtx });

    const selectOut = await tools["talvy_query"]?.execute?.(
      { entity: "products", where: { category: "kitchen" }, orderBy: "id:asc" },
      { toolCallId: "tc_sel", messages: [], context: {} },
    );
    if (selectOut === undefined || !("ref" in selectOut) || selectOut.ref === undefined) {
      throw new Error("Expected selection ref");
    }

    const restockOut = await tools["talvy_act"]?.execute?.(
      {
        entity: "products",
        ref: selectOut.ref,
        action: "restock",
        params: { stock: 40 },
      },
      { toolCallId: "tc_restock", messages: [], context: {} },
    );

    expect(restockOut).toMatchObject({
      status: "executed",
      done: true,
      entity: "products",
      action: "restock",
      ids: [1, 2],
    });

    const updatedRows = await db
      .select()
      .from(productsTable)
      .where(eq(productsTable.id, 1));
    expect(updatedRows[0]?.stock).toBe(40);

    const archiveOut = await tools["talvy_act"]?.execute?.(
      {
        entity: "products",
        ids: [1],
        action: "archive",
        params: { reason: "Seasonal clearance" },
      },
      { toolCallId: "tc_archive", messages: [], context: {} },
    );

    expect(archiveOut).toMatchObject({
      status: "awaiting_human_confirmation",
      done: false,
      confirmation: {
        entity: "products",
        action: "archive",
        ids: [1],
        summary: "Archive 1 product(s): Seasonal clearance",
      },
    });
    expect(archiveOut).toHaveProperty("_talvyCard.pendingConfirmation.confirmationId");

    // Irreversible action must NOT have mutated the DB prior to human confirmation.
    const untouchedRows = await db
      .select()
      .from(productsTable)
      .where(eq(productsTable.id, 1));
    expect(untouchedRows[0]?.active).toBe(true);
  });

  it("catches TalvyError and returns a structured public error object without crashing the stream", async () => {
    const { runtime } = await createFixture();
    const viewerTools = talvyToAiTools({ runtime, ctx: viewerCtx });

    const forbiddenOut = await viewerTools["talvy_act"]?.execute?.(
      {
        entity: "products",
        ids: [1],
        action: "restock",
        params: { stock: 99 },
      },
      { toolCallId: "tc_forbidden", messages: [], context: {} },
    );

    expect(forbiddenOut).toEqual({
      isError: true,
      error: {
        code: "FORBIDDEN",
        message: 'Not authorized to execute "restock" on entity "products"',
      },
    });

    const unknownRefOut = await viewerTools["talvy_act"]?.execute?.(
      {
        entity: "products",
        ref: "ref_does_not_exist",
        action: "restock",
        params: { stock: 10 },
      },
      { toolCallId: "tc_unknown_ref", messages: [], context: {} },
    );

    expect(unknownRefOut).toMatchObject({
      isError: true,
      error: {
        code: "UNKNOWN_REF",
      },
    });
  });

  it("doesn't let the model read a database error, and prints it on the server", async () => {
    const print = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const { runtime, client } = await createFixture();
    await client.execute("DROP TABLE products");
    const model = new MockLanguageModelV4({
      doGenerate: [
        {
          content: [
            {
              type: "tool-call",
              toolCallId: "call_1",
              toolName: "talvy_query",
              input: JSON.stringify({ entity: "products" }),
            },
          ],
          finishReason: { unified: "tool-calls", raw: "tool_calls" },
          usage: zeroUsage,
          warnings: [],
        },
        {
          content: [{ type: "text", text: "The catalog doesn't answer." }],
          finishReason: { unified: "stop", raw: "stop" },
          usage: zeroUsage,
          warnings: [],
        },
      ],
    });

    await generateText({
      model,
      prompt: "List my products.",
      tools: talvyToAiTools({ runtime, ctx: adminCtx }),
      stopWhen: stepCountIs(2),
    });

    const secondPrompt = JSON.stringify(model.doGenerateCalls[1]?.prompt);
    expect(secondPrompt).toContain("INTERNAL_ERROR");
    expect(secondPrompt).not.toMatch(/tenant_acme|tenant_id|no such table/);
    expect(print).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ message: expect.stringMatching(/products/) }));
    print.mockRestore();
  });

  it("integrates directly with AI SDK generateText and executes tool calls end-to-end", async () => {
    const { runtime } = await createFixture();
    const tools = talvyToAiTools({ runtime, ctx: adminCtx });

    const model = new MockLanguageModelV4({
      doGenerate: [
        {
          content: [
            {
              type: "tool-call",
              toolCallId: "call_select_1",
              toolName: "talvy_query",
              input: JSON.stringify({ entity: "products", orderBy: "id:asc" }),
            },
          ],
          finishReason: { unified: "tool-calls", raw: "tool_calls" },
          usage: zeroUsage,
          warnings: [],
        },
        {
          content: [
            {
              type: "text",
              text: "Found 2 products in your catalog.",
            },
          ],
          finishReason: { unified: "stop", raw: "stop" },
          usage: zeroUsage,
          warnings: [],
        },
      ],
    });

    const result = await generateText({
      model,
      system: "You are a catalog assistant.",
      messages: [{ role: "user", content: "List my products." }],
      tools,
      stopWhen: stepCountIs(3),
    });

    expect(result.text).toBe("Found 2 products in your catalog.");
    expect(result.steps).toHaveLength(2);
    expect(result.steps[0]?.toolResults).toHaveLength(1);
    expect(result.steps[0]?.toolResults[0]?.output).toMatchObject({
      entity: "products",
      count: 2,
      cols: ["id", "name", "category", "priceCents", "stock", "active"],
      _talvyCard: {
        kind: "talvy_card",
        entity: "products",
      },
    });
  });
});

it("checks entity permissions after decoding a batch", async () => {
  const { runtime } = await createFixture();
  const tools = talvyToAiTools({ runtime, ctx: adminCtx, entities: ["suppliers"] });
  const result = await tools["talvy_query"]?.execute?.(
    { batch: JSON.stringify([{ entity: "products" }]) },
    { toolCallId: "restricted", messages: [], context: {} },
  );
  expect(result).toMatchObject({ isError: true, error: { code: "FORBIDDEN" } });
});

it("passes a committed receipt to the model without disclosing the store failure", async () => {
  const { runtime, db } = await createFixture();
  vi.spyOn(runtime.store, "invalidateRefs").mockRejectedValue(new Error("private diagnostic"));
  const print = vi.spyOn(console, "error").mockImplementation(() => undefined);
  try {
    const act = talvyToAiTools({ runtime, ctx: adminCtx })["talvy_act"];
    const input = { entity: "products", ids: [1], action: "restock", params: { stock: 31 } };
    const output = await act?.execute?.(input, { toolCallId: "write", messages: [], context: {} });
    if (!output || !("isError" in output)) throw new Error("Missing tool error");
    const model = await act?.toModelOutput?.({ toolCallId: "write", input, output });
    expect(model).toMatchObject({ value: { isError: true, error: { committed: true, receiptId: expect.stringMatching(/^rcpt_/) } } });
    expect(JSON.stringify(model)).not.toMatch(/private diagnostic|stack|cause/);
    expect(await db.select().from(productsTable).where(eq(productsTable.id, 1))).toMatchObject([{ stock: 31 }]);
  } finally {
    print.mockRestore();
  }
});
