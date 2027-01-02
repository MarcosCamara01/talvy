import { createClient } from "@libsql/client";
import { createMemorySessionStore, createTalvyRuntime, defineAction, type TalvyContext } from "@talvy/core";
import { drizzleEntity } from "@talvy/drizzle";
import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/libsql";
import { integer, sqliteTable, text } from "drizzle-orm/sqlite-core";
import { expect, it, onTestFinished, vi } from "vitest";
import { z } from "zod";
import { createBearerContext, createTalvyMcpHttpHandler, MCP_APP_MIME_TYPE, MCP_APPS_EXTENSION_ID, type McpAppsMode } from "../src/index.js";
import { listen } from "./helpers/http.js";

const docs = sqliteTable("docs", {
  id: integer().primaryKey(), category: text(), tenant: text(), secret: text(),
});
const tags = sqliteTable("tags", { id: integer().primaryKey(), label: text(), tenant: text(), secret: text() });
const links = sqliteTable("links", { doc: integer(), tag: integer(), tenant: text() });
const alice: TalvyContext = { tenantId: "a", userId: "alice", sessionId: "s", roles: ["reader"] };
const tenantB = { ...alice, tenantId: "b" };
const sessions = new Map([
  ["Bearer alice", alice],
  ["Bearer otherTenant", tenantB],
  ["Bearer otherUser", { ...alice, userId: "bob" }],
  ["Bearer otherSession", { ...alice, sessionId: "other" }],
  ["Bearer unavailable", { ...alice, userId: "unavailable" }],
  ["Bearer guest", { ...alice, userId: "guest", roles: [] }],
]);
const ui = { extensions: { [MCP_APPS_EXTENSION_ID]: { mimeTypes: [MCP_APP_MIME_TYPE] } } };
const metadata = "https://shop.test/auth/mcp.json";

async function shop(mcpApps: McpAppsMode = "auto", enableJsonResponse = true) {
  const sql = createClient({ url: ":memory:" });
  onTestFinished(() => sql.close());
  await sql.executeMultiple(`
    CREATE TABLE docs(id INTEGER PRIMARY KEY, category TEXT, tenant TEXT, secret TEXT);
    CREATE TABLE tags(id INTEGER PRIMARY KEY, label TEXT, tenant TEXT, secret TEXT);
    CREATE TABLE links(doc INTEGER, tag INTEGER, tenant TEXT);
    INSERT INTO docs VALUES (1,'blue','a','private-doc'),(2,'blue','a','private-doc'),
      (3,'amber','a','private-doc'),(4,'red','b','private-doc'),(5,'green','a','private-doc');
    INSERT INTO tags VALUES (1,'urgent','a','private-tag'),(2,'urgent','b','private-tag');
    INSERT INTO links VALUES (1,1,'a'),(1,1,'a'),(2,1,'a'),(3,1,'a'),
      (4,1,'a'),(4,2,'b'),(5,2,'a'),(5,1,'b');
  `);
  const db = drizzle(sql);
  const target = drizzleEntity({
    name: "tags", db, table: tags, expose: ["id", "label"], privateColumns: ["secret"],
    scope: (ctx, table) => eq(table.tenant, ctx.tenantId),
    filters: { label: ["eq"] },
  });
  const deleted: (number | string)[] = [];
  const entity = drizzleEntity({
    name: "docs", db, table: docs, expose: ["id", "category"], privateColumns: ["secret"],
    scope: (ctx, table) => eq(table.tenant, ctx.tenantId),
    authorizeRead: async (ctx) => {
      if (ctx.userId === "unavailable") throw new Error("private policy failure");
      return ctx.roles.includes("reader");
    },
    relations: {
      tags: {
        kind: "manyToMany", target, through: links, sourceKey: "doc", targetKey: "tag",
        scope: (ctx, table) => eq(table.tenant, ctx.tenantId),
      },
    },
    actions: {
      archive: defineAction({
        risk: "reversible", params: {}, authorize: () => true,
        execute: async ({ ids, tx }) => {
          for (const id of ids) {
            if (typeof id !== "number") throw new Error("Expected a numeric ID");
            await tx.update(docs).set({ category: "archived" }).where(eq(docs.id, id));
          }
        },
      }),
      remove: defineAction({
        risk: "irreversible", params: {}, authorize: () => true,
        execute: async ({ ids }) => { deleted.push(...ids); },
      }),
    },
  });
  const runtime = createTalvyRuntime({ entities: [entity], store: createMemorySessionStore() });
  const handler = createTalvyMcpHttpHandler({
    name: "shop", version: "1", runtime, mcpApps, enableJsonResponse,
    approvalUrl: (id) => `/approvals/${encodeURIComponent(id)}`, resourceMetadataUrl: metadata,
    getContext: createBearerContext((token) => sessions.get(`Bearer ${token}`) ?? null),
  });
  return { ...await listen(handler), runtime, db, deleted };
}

const query = { name: "talvy_query", arguments: { entity: "docs", include: ["tags"] } };

it.each([
  { mode: "auto", advertised: false, visible: false },
  { mode: "auto", advertised: true, visible: true },
  { mode: "always", advertised: false, visible: true },
  { mode: "never", advertised: true, visible: false },
] as const)("negotiates $mode cards with UI advertised=$advertised", async ({ mode, advertised, visible }) => {
  const { connect } = await shop(mode);
  const client = await connect("alice", advertised ? ui : {});
  const result = await client.callTool(query);
  expect(result.structuredContent).toMatchObject({ entity: "docs", count: 4 });
  expect(JSON.stringify(result)).not.toMatch(/secret|private-doc|private-tag/);
  expect(JSON.stringify([result.content, result.structuredContent])).not.toContain("talvyCard");
  if (visible) {
    expect(result._meta).toMatchObject({
      ui: { resourceUri: "ui://talvy/entity/docs" },
      talvyCard: { entity: "docs", rows: expect.arrayContaining([expect.objectContaining({ id: 2, tags: [{ id: 1, label: "urgent" }] })]) },
    });
  } else {
    expect(result._meta?.talvyCard).toBeUndefined();
  }
  const guest = await connect("guest", ui);
  const denied = await guest.callTool(query);
  expect(denied.isError).toBe(true);
  expect(JSON.stringify(denied)).toContain("FORBIDDEN");
  expect(denied._meta).toBeUndefined();
});

it("checks read access on the resource itself", async () => {
  const { connect } = await shop();
  const client = await connect("alice", ui);
  const resource = { uri: "ui://talvy/entity/docs" };
  expect((await client.readResource(resource)).contents).toMatchObject([{ ...resource, mimeType: MCP_APP_MIME_TYPE }]);
  const guest = await connect("guest", ui);
  await expect.soft(guest.readResource(resource)).rejects.toMatchObject({ code: -32602 });
  expect((await guest.listResources()).resources).toEqual([]);
});

it("keeps policy errors out of resource responses", async () => {
  const { connect } = await shop();
  const client = await connect("unavailable", ui);
  const print = vi.spyOn(console, "error").mockImplementation(() => undefined);
  onTestFinished(() => print.mockRestore());
  await expect.soft(client.readResource({ uri: "ui://talvy/entity/docs" })).rejects.toMatchObject({
    code: -32603, message: expect.stringContaining("Internal server error"),
  });
  await expect(client.listResources()).rejects.toMatchObject({
    code: -32603, message: expect.stringContaining("Internal server error"),
  });
});

it.each(["unknown", "tags", "../entity/docs", "hidden/%2e%2e/docs", "docs%2F..%2Fdocs", "docs/", "docs?view=1"])(
  "rejects a resource outside the exact entity registry (%s)", async (name) => {
    const { connect } = await shop();
    const client = await connect("alice", ui);
    await expect(client.readResource({ uri: `ui://talvy/entity/${name}` })).rejects.toMatchObject({ code: -32602 });
  },
);

const pending = z.object({
  status: z.literal("awaiting_human_confirmation"),
  done: z.literal(false),
  confirmation: z.object({ confirmationId: z.string().min(1), ids: z.array(z.number()) }),
  approvalUrl: z.string(),
});
const check = (confirmationId: string) => ({ name: "talvy_check", arguments: { confirmationId } });
const remove = { name: "talvy_act", arguments: { entity: "docs", action: "remove", ref: "r1" } };

function publicError(result: unknown) {
  const { content: [block] } = z.object({
    isError: z.literal(true),
    content: z.tuple([z.object({ type: z.literal("text"), text: z.string() })]),
  }).parse(result);
  return z.object({ error: z.looseObject({ code: z.string() }) }).parse(JSON.parse(block.text)).error;
}

it.each([true, false])("isolates concurrent sessions and resolves single-use links (JSON responses=%s)", async (json) => {
  const { connect, runtime, deleted } = await shop("auto", json);
  const [a, b, otherUser, otherSession] = await Promise.all([
    connect("alice", ui), connect("otherTenant"), connect("otherUser"), connect("otherSession"),
  ]);
  const first = { name: "talvy_query", arguments: { entity: "docs", orderBy: "id:asc", limit: 1 } };
  const [rowsA, rowsB] = await Promise.all([a.callTool(first), b.callTool(first)]);
  expect(rowsA.structuredContent).toMatchObject({ ref: "r1", rows: [[1, "blue"]] });
  expect(rowsB.structuredContent).toMatchObject({ ref: "r1", rows: [[4, "red"]] });
  expect(rowsA._meta?.talvyCard).toMatchObject({ rows: [{ id: 1, category: "blue" }] });
  expect(rowsB._meta?.talvyCard).toBeUndefined();
  expect(publicError(await otherUser.callTool(remove)).code).toBe("UNKNOWN_REF");

  const [stageA, stageB] = await Promise.all([a.callTool(remove), b.callTool(remove)]);
  const { confirmation: ca, approvalUrl: urlA } = pending.parse(stageA.structuredContent);
  const { confirmation: cb, approvalUrl: urlB } = pending.parse(stageB.structuredContent);
  expect(ca.ids).toEqual([1]);
  expect(cb.ids).toEqual([4]);
  expect(urlA).toBe(`/approvals/${ca.confirmationId}`);
  expect(urlB).toBe(`/approvals/${cb.confirmationId}`);
  expect(deleted).toEqual([]);
  expect((await a.callTool(check(ca.confirmationId))).structuredContent).toMatchObject({ status: "waiting" });
  for (const outsider of [b, otherUser, otherSession]) {
    const denied = await outsider.callTool(check(ca.confirmationId));
    expect(publicError(denied).code).toBe("NOT_FOUND");
    expect(denied.structuredContent).toBeUndefined();
    expect(JSON.stringify(denied)).not.toMatch(/remove|waiting|receiptId/);
  }

  const approved = await runtime.confirmAction(alice, ca.confirmationId);
  if (approved.status !== "executed") throw new Error("Approval did not execute");
  await runtime.cancelConfirmation(tenantB, cb.confirmationId);
  await expect(runtime.confirmAction(alice, ca.confirmationId)).rejects.toMatchObject({ code: "CONFIRMATION_CONSUMED" });
  await expect(runtime.confirmAction(tenantB, cb.confirmationId)).rejects.toMatchObject({ code: "CONFIRMATION_INVALID" });
  expect(deleted).toEqual([1]);
  expect((await a.callTool(check(ca.confirmationId))).structuredContent).toMatchObject({
    status: "executed", receiptId: approved.receiptId, ids: [1],
  });
  expect((await b.callTool(check(cb.confirmationId))).structuredContent).toMatchObject({ status: "refused", ids: [4] });
  expect(publicError(await b.callTool(check(ca.confirmationId))).code).toBe("NOT_FOUND");
});

it("counts each matching document once after all three scopes and orders groups without issuing refs", async () => {
  const { connect } = await shop();
  const [a, b] = await Promise.all([connect("alice", ui), connect("otherTenant", ui)]);
  const args = { entity: "docs", where: { "tags.label": "urgent" }, groupBy: ["category"], orderBy: "count:desc" };
  const grouped = { name: "talvy_query", arguments: args };
  const [result, other] = await Promise.all([a.callTool(grouped), b.callTool(grouped)]);
  expect(result.structuredContent).toMatchObject({ cols: ["category", "count"], rows: [["blue", 2], ["amber", 1]] });
  expect(result._meta?.talvyCard).toMatchObject({
    ids: [], rows: [{ category: "blue", count: 2 }, { category: "amber", count: 1 }],
  });
  expect(other.structuredContent).toMatchObject({ rows: [["red", 1]] });
  for (const response of [result, other]) {
    expect(JSON.stringify(response)).not.toMatch(/"ref"|private-doc|private-tag|secret/);
  }
  expect(publicError(await a.callTool(remove)).code).toBe("UNKNOWN_REF");
  for (const invalid of [{ groupBy: ["secret"] }, { orderBy: "secret:desc" }, { where: { "tags.secret": "private-tag" } }]) {
    const denied = await a.callTool({ name: "talvy_query", arguments: { ...args, ...invalid } });
    expect(publicError(denied).code).toBe("INVALID_INPUT");
    expect(denied._meta).toBeUndefined();
  }
});

it("returns the receipt of a committed write without exposing the store failure", async () => {
  const { connect, runtime, db } = await shop();
  const client = await connect("alice");
  vi.spyOn(runtime.store, "invalidateRefs").mockRejectedValueOnce(new Error("private diagnostic"));
  const print = vi.spyOn(console, "error").mockImplementation(() => undefined);
  onTestFinished(() => print.mockRestore());
  const result = await client.callTool({
    name: "talvy_act", arguments: { entity: "docs", action: "archive", ids: [1] },
  });
  const error = publicError(result);
  expect(error).toMatchObject({ code: "INTERNAL_ERROR", committed: true, receiptId: expect.stringMatching(/^rcpt_/) });
  expect(JSON.stringify(result)).not.toMatch(/private diagnostic|stack|cause|\.ts:\d+/);
  expect(await db.select().from(docs).where(eq(docs.id, 1))).toMatchObject([{ category: "archived" }]);
});

it("challenges unauthenticated requests before reading the RPC body", async () => {
  const { url } = await shop();
  const response = await fetch(url, { method: "POST", body: "invalid JSON" });
  expect(response.status).toBe(401);
  expect(response.headers.get("www-authenticate")).toBe(`Bearer resource_metadata="${metadata}"`);
  expect(await response.json()).toMatchObject({ error: { code: "UNAUTHORIZED" } });
});

it("authenticates only a single bearer credential and preserves the verified session", async () => {
  const verify = vi.fn((token: string) => token === "live" ? alice : null);
  const resolve = createBearerContext(verify);
  const request = (authorization: string) => new Request("https://shop.test/api/mcp", {
    headers: { authorization, cookie: "session=live", "x-user-id": "admin" },
  });
  for (const header of ["", "Basic live", "Bearer live, Bearer other", "Bearer live other"]) {
    expect(await resolve(request(header))).toBeNull();
  }
  expect(verify).not.toHaveBeenCalled();
  expect(await resolve(request("bearer expired"))).toBeNull();
  expect(await resolve(request("Bearer live"))).toEqual(alice);
  const unbound = createBearerContext(() => ({ ...alice, sessionId: "" }));
  expect(await unbound(request("Bearer live"))).toBeNull();
});
