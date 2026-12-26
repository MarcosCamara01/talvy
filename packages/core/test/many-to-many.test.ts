import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { createMemorySessionStore, createSourceEntity, createTalvyRuntime, formatEntityCatalogLine, type TalvyContext } from "../src/index.js";

const ctx: TalvyContext = { tenantId: "a", userId: "u", sessionId: "s", roles: [] };
const tags = [
  { id: 1, tenant: "b", name: "foreign", color: "red", secret: "hidden" },
  { id: 2, tenant: "a", name: "first", color: "blue", secret: "hidden" },
  { id: 3, tenant: "a", name: "urgent", color: "red", secret: "hidden" },
  { id: 4, tenant: "a", name: "unlinked", color: "red", secret: "hidden" },
];
const links = [
  { sourceId: 1, targetId: 1, tenant: "a" },
  { sourceId: 1, targetId: 2, tenant: "a" },
  { sourceId: 1, targetId: 3, tenant: "a" },
  { sourceId: 2, targetId: 3, tenant: "a" },
  { sourceId: 2, targetId: 4, tenant: "b" },
];
const docs = [{ id: 1, category: "x", tags }, { id: 2, category: "x" }, { id: 3, category: "y" }];

function fixture(allowed = true, expose = ["id", "name", "color"], paged = false) {
  const authorizeRead = vi.fn(() => allowed);
  const through = vi.fn(async () => links);
  const target = createSourceEntity({
    name: "tags",
    schema: z.object({ id: z.number(), name: z.string(), color: z.string(), secret: z.string() }),
    expose: ["id", "name", "color"],
    privateColumns: ["secret"],
    filters: { name: ["eq"], id: ["eq"] },
    authorizeRead,
    scope: (caller) => caller.tenantId,
    source: { list: async ({ scope }) => tags.filter((tag) => tag.tenant === scope) },
  });
  const entity = createSourceEntity({
    name: "documents",
    schema: z.object({ id: z.number(), category: z.string() }),
    expose: ["id", "category"],
    relations: {
      tags: {
        kind: "manyToMany", target, expose, maxItemsPerParent: 1, through,
        scope: (caller, link) => link["tenant"] === caller.tenantId,
      },
    },
    source: paged
      ? { query: async () => ({ rows: docs, totalCount: 3 }), byIds: async () => docs }
      : { list: async () => docs },
  });
  const runtime = createTalvyRuntime({ entities: [entity], store: createMemorySessionStore() });
  const query = async (input: Record<string, unknown>) => (await runtime.query(ctx, entity.name, input)).card;
  return { query, through, authorizeRead, entity, runtime, target };
}

describe("source many-to-many relations", () => {
  it("describes only allowed fields and keeps embedded arrays out of parent reads", () => {
    const { entity } = fixture();
    expect(formatEntityCatalogLine(entity)).toContain("tags[]{id,name,color(output only)}");
    expect(entity.parseRow(docs[0])).toEqual({ id: 1, category: "x" });
    expect(() => createSourceEntity({
      name: "tags", schema: z.object({ id: z.number() }), expose: ["id"], privateColumns: ["id"],
      source: { list: async () => [] },
    })).toThrow(/private column/);
  });

  it("checks target access on empty pages and again when expanding a reference", async () => {
    const { query, runtime, authorizeRead } = fixture();
    const { ref } = await query({ limit: 1 });
    if (!ref) throw new Error("Missing document reference");
    const request = { ref, relations: ["tags"], relationFields: { tags: ["name"] } };
    expect((await runtime.expand(ctx, "documents", request)).items).toEqual([
      { id: 1, data: { tags: [{ name: "first" }] } },
    ]);
    authorizeRead.mockReturnValue(false);
    await expect(runtime.expand(ctx, "documents", request)).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(query({ where: { id: 999 }, include: ["tags"] })).rejects.toMatchObject({ code: "FORBIDDEN" });
  });

  it("allows the parent to narrow the target filters but never widen them", async () => {
    const { target, through } = fixture();
    const define = (filters: Record<string, ("eq" | "contains")[]>) => createSourceEntity({
      name: "documents", schema: z.object({ id: z.number() }), expose: ["id"], filters,
      relations: { tags: { kind: "manyToMany", target, through } },
      source: { list: async () => docs },
    });
    expect(() => define({ "tags.color": ["eq"] })).toThrow(/not allowed/);
    expect(() => define({ "tags.name": ["contains"] })).toThrow(/not allowed/);
    const entity = define({ "tags.name": ["eq"] });
    expect(() => entity.parseWhere({ tags: { id: 1 } })).toThrow(/cannot be filtered/);
    expect(entity.parseWhere({ tags: { name: "first" } })).toMatchObject([{ path: "tags.name", value: "first" }]);
  });

  it("rejects a condition copied from an entity with wider filter permissions", async () => {
    const { entity, through } = fixture();
    await expect(entity.adapter.select({
      ctx, filters: {}, orderBy: entity.defaultOrderBy, limit: 1, aggregate: { kind: "count" },
      conditions: [{
        relationName: "tags", path: "tags.color", column: "color", kind: "string", operator: "eq", value: "red",
      }],
    })).rejects.toMatchObject({ code: "INVALID_INPUT" });
    expect(through).not.toHaveBeenCalled();
  });

  it("returns groups through the tool without refs or target data", async () => {
    const { runtime } = fixture();
    const result = await runtime.callTool(ctx, "talvy_query", {
      entity: "documents", where: { tags: { name: "urgent" } }, groupBy: ["category"],
    });
    expect(result).toMatchObject({ cols: ["category", "count"], rows: [["x", 2]] });
    expect(result).not.toHaveProperty("ref");
    expect(result).not.toHaveProperty("_talvyCard.ref");
  });

  it("loads scoped targets in a batch, projects them and caps each parent", async () => {
    const { query, through, authorizeRead } = fixture();
    expect((await query({})).rows[0]).toEqual({ id: 1, category: "x" });
    expect(through).not.toHaveBeenCalled();
    const card = await query({ include: ["tags"], limitPerParent: 9 });
    expect(card.rows.map((row) => row["tags"])).toEqual([
      [{ id: 2, name: "first", color: "blue" }], [{ id: 3, name: "urgent", color: "red" }], [],
    ]);
    expect(through).toHaveBeenCalledTimes(1);
    expect(authorizeRead).toHaveBeenCalledTimes(1);
    expect((await query({ fields: ["id", "tags.name"] })).rows[0]).toEqual({ id: 1, tags: [{ name: "first" }] });
  });

  it("matches the same visible target before pagination, grouping and expansion limits", async () => {
    const { query } = fixture();
    expect((await query({ where: { "tags.name": "urgent" }, limit: 1, offset: 1 })).ids).toEqual([2]);
    expect((await query({ where: { tags: { name: "urgent", id: 2 } } })).ids).toEqual([]);
    for (const name of ["foreign", "unlinked"]) {
      expect((await query({ where: { tags: { name } } })).ids).toEqual([]);
    }
    const group = await query({ where: { tags: { name: "urgent" } }, groupBy: ["category"] });
    expect(group.rows).toEqual([{ category: "x", count: 2 }]);
    expect(group.ids).toEqual([]);
  });

  it.each([
    { where: { "tags.secret": "hidden" } }, { where: { tags: { color: "red" } } },
    { where: { tags: { name: { contains: "u" } } } }, { fields: ["tags.secret"] },
    { where: { tags: { name: "urgent" }, "tags.name": "first" } },
    { orderBy: "tags.id:asc" }, { groupBy: ["tags.id"] }, { groupBy: ["category"], include: ["tags"] },
  ])("rejects forbidden fields and invalid query shapes %j", async (params) => {
    await expect(fixture().query(params)).rejects.toMatchObject({ code: "INVALID_INPUT" });
  });

  it("denies reads and filters before loading links and rejects a wider expose list", async () => {
    const { query, through } = fixture(false);
    await expect(query({ where: { tags: { name: "first" } } })).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(query({ include: ["tags"] })).rejects.toMatchObject({ code: "FORBIDDEN" });
    expect(through).not.toHaveBeenCalled();
    expect(() => fixture(true, ["secret"])).toThrow();
    await expect(fixture(true, undefined, true).query({ where: { "tags.name": "first" } }))
      .rejects.toMatchObject({ code: "INVALID_INPUT" });
  });
});
