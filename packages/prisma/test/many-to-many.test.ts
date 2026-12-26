import { createMemorySessionStore, createTalvyRuntime, type TalvyContext } from "@talvy/core";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { createPrismaEntity } from "../src/index.js";
import { openRealPrisma, type RealPrisma } from "./helpers/real-client.js";

const ctx: TalvyContext = { tenantId: "a", userId: "u", sessionId: "s", roles: [] };
let db: RealPrisma;

beforeAll(async () => {
  db = await openRealPrisma(`
model Document {
  id Int @id
  tenant String
  category String
  tags Tag[]
  links DocumentTag[]
}

model Tag {
  id Int @id
  name String
  tenant String
  secret String
  documents Document[]
  links DocumentTag[]
}

model DocumentTag {
  documentId Int
  tagId Int
  tenant String
  secret String
  document Document @relation(fields: [documentId], references: [id])
  tag Tag @relation(fields: [tagId], references: [id])
  @@id([documentId, tagId])
}
`);
  for (const statement of [
    "INSERT INTO Document VALUES (1,'a','x'), (2,'a','x'), (3,'a','y'), (4,'b','x')",
    "INSERT INTO Tag VALUES (1,'foreign','b','secret'), (2,'first','a','secret'), (3,'urgent','a','secret'), (4,'blocked','a','secret'), (5,'50%_off','a','secret')",
    "INSERT INTO _DocumentToTag (A,B) VALUES (1,1), (1,2), (1,3), (2,3), (4,3), (2,5)",
    "INSERT INTO DocumentTag VALUES (1,1,'a','s'), (1,2,'a','s'), (1,3,'a','s'), (2,3,'a','s'), (2,4,'b','s'), (4,3,'a','s'), (2,5,'a','s')",
  ]) await db.client.$executeRawUnsafe(statement);
}, 60000);

afterAll(async () => db?.close());

function fixture(explicit: boolean, deny?: "target" | "link" | "read") {
  const prisma = db.client;
  const authorizeRead = vi.fn(() => deny !== "read");
  const target = createPrismaEntity({
    name: "tags", model: "tag", prisma, schema: z.object({ id: z.number(), name: z.string() }),
    expose: ["id", "name"], privateColumns: ["secret"], authorizeRead,
    filters: { name: ["eq", "contains"], id: ["eq"] },
    scope: (caller) => ({ tenant: deny === "target" ? undefined : caller.tenantId }),
  });
  const entity = createPrismaEntity({
    name: "docs", model: "document", prisma, schema: z.object({ id: z.number(), category: z.string() }),
    expose: ["id", "category"], scope: (caller) => ({ tenant: caller.tenantId }),
    relations: {
      tags: {
        kind: "manyToMany", target, maxItemsPerParent: 1,
        ...(explicit ? { through: {
          relation: "links", target: "tag",
          scope: (caller: TalvyContext) => ({ tenant: deny === "link" ? undefined : caller.tenantId }),
        } } : {}),
      },
    },
  });
  const runtime = createTalvyRuntime({ entities: [entity], store: createMemorySessionStore() });
  const query = async (input: Record<string, unknown>) => (await runtime.query(ctx, entity.name, input)).card;
  return { query, authorizeRead };
}

describe.each([false, true])("Prisma many-to-many with explicit join model %s", (explicit) => {
  it("loads only the first visible tag per parent and never selects secret fields", async () => {
    const { query } = fixture(explicit);
    const start = db.queries.length;
    expect((await query({})).rows[0]).toEqual({ id: 1, category: "x" });
    expect(db.queries.slice(start).join(" ")).not.toContain("Tag");
    const card = await query({ include: ["tags"], limitPerParent: 5 });
    expect(card.rows.map((row) => row["tags"])).toEqual([[{ id: 2, name: "first" }], [{ id: 3, name: "urgent" }], []]);
    expect(db.queries.slice(start).join(" ")).not.toContain("secret");
    expect((await query({ fields: ["id", "tags.name"], limit: 1 })).rows).toEqual([{ id: 1, tags: [{ name: "first" }] }]);
  });

  it("requires one visible target to match every condition before paging or grouping", async () => {
    const { query, authorizeRead } = fixture(explicit);
    const page = await query({ where: { tags: { name: "urgent" } }, limit: 1, offset: 1, include: ["tags"] });
    expect(page).toMatchObject({ ids: [2], totalCount: 2 });
    expect(authorizeRead).toHaveBeenCalledTimes(1);
    for (const name of ["foreign", "blocked"]) {
      expect((await query({ where: { "tags.name": name } })).ids).toEqual([]);
    }
    expect((await query({ where: { tags: { name: "urgent", id: 2 } } })).ids).toEqual([]);
    expect((await query({ where: { "tags.name": { contains: "%_" } } })).ids).toEqual([2]);
    const grouped = await query({ where: { "tags.name": { contains: "r" } }, groupBy: ["category"] });
    expect(grouped.rows).toEqual([{ category: "x", count: 2 }]);
    expect(grouped.ids).toEqual([]);
    await expect(query({ where: { "tags.secret": "secret" } })).rejects.toMatchObject({ code: "INVALID_INPUT" });
    await expect(query({ where: { "tags.id": { gt: 1 } } })).rejects.toMatchObject({ code: "INVALID_INPUT" });
  });

  it("denies missing scopes and forbidden reads on both paths", async () => {
    for (const deny of ["target", "link", "read"] as const) {
      if (deny === "link" && !explicit) continue;
      const { query } = fixture(explicit, deny);
      await expect(query({ include: ["tags"] })).rejects.toMatchObject({ code: "FORBIDDEN" });
      await expect(query({ where: { tags: { name: "urgent" } } })).rejects.toMatchObject({ code: "FORBIDDEN" });
    }
  });
});
