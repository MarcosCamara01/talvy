import { afterAll, beforeAll, expect, it } from "vitest";
import { z } from "zod";
import { createMemorySessionStore, createTalvyRuntime, defineAction, type TalvyContext } from "@talvy/core";
import { createPrismaEntity } from "../src/index.js";
import { openRealPrisma, type RealPrisma } from "./helpers/real-client.js";

const acme: TalvyContext = { tenantId: "acme", userId: "alice", sessionId: "s1", roles: [] };
const byTenant = (ctx: TalvyContext) => ({ tenantId: ctx.tenantId });

const MODELS = `
model Supplier {
  id Int @id
  tenantId String
  name String
  items Item[]
}
model Item {
  id Int @id
  tenantId String
  name String
  stock Int
  supplierId Int?
  supplier Supplier? @relation(fields: [supplierId], references: [id])
  notes Note[]
}
model Note {
  id Int @id
  tenantId String
  itemId Int
  body String
  item Item @relation(fields: [itemId], references: [id])
}
`;

/** Both databases look the same to acme. Only rows of globex differ, and acme items point at some of them. */
const seed = (supplier: string, note: string): readonly string[] => [
  `INSERT INTO "Supplier" VALUES (1, 'acme', 'Mid'), (2, 'globex', '${supplier}')`,
  `INSERT INTO "Item" VALUES (1, 'acme', 'Desk_1', 5, 1), (2, 'acme', 'Lamp', 3, 2), (3, 'acme', 'Cup', 3, NULL), (4, 'globex', '${supplier}', 9, 1)`,
  `INSERT INTO "Note" VALUES (1, 'globex', 1, '${note}'), (2, 'acme', 1, 'Mine'), (3, 'globex', 2, '${note}')`,
];

let left: RealPrisma;
let right: RealPrisma;

beforeAll(async () => {
  [left, right] = await Promise.all([openRealPrisma(MODELS), openRealPrisma(MODELS)]);
  for (const statement of seed("AAA_", "one")) await left.client.$executeRawUnsafe(statement);
  for (const statement of seed("ZZZ", "two, longer")) await right.client.$executeRawUnsafe(statement);
}, 60_000);

afterAll(() => Promise.all([left?.close(), right?.close()]));

const QUERIES: readonly Readonly<Record<string, unknown>>[] = [
  ...[{ isNull: true }, { isNull: false }, { contains: "_" }, { contains: "A" }, { in: ["AAA_", "ZZZ"] }].map(
    (condition) => ({ where: { "supplier.name": condition } }),
  ),
  { where: { "supplier.id": 2 } },
  { where: { name: { contains: "_" } }, fields: ["id"] },
  ...["supplier.name:asc", "supplier.name:desc", "name:asc"].flatMap((orderBy) => [
    { orderBy },
    { orderBy, limit: 1, offset: 1, fields: ["id"], aggregate: "max_supplier.id" },
  ]),
  { aggregate: "sum_supplier.id" },
  { include: ["supplier", "notes"], limitPerParent: 1 },
  { fields: ["name", "supplier.name", "notes.body"] },
];

it.each([true, false])("gives the same answers whatever another tenant holds, lazy supplier %s", async (lazy) => {
  const answers = async ({ client }: RealPrisma) => {
    const items = createPrismaEntity({
      name: "items",
      prisma: client,
      model: "item",
      schema: z.object({
        id: z.number().int(),
        name: z.string(),
        stock: z.number().int(),
        supplier: z.object({ id: z.number().int(), name: z.string() }).nullable(),
        notes: z.array(z.object({ id: z.number().int(), body: z.string() })),
      }),
      expose: ["id", "name", "stock"],
      scope: byTenant,
      relations: {
        supplier: { model: "supplier", localKey: "supplierId", lazy, expose: ["id", "name"], scope: byTenant },
        notes: {
          model: "note",
          localKey: "id",
          targetKey: "itemId",
          cardinality: "many",
          expose: ["id", "body"],
          scope: byTenant,
        },
      },
      actions: {
        touch: defineAction({ risk: "reversible", params: {}, authorize: () => true, execute: async () => ({}) }),
      },
    });
    const runtime = createTalvyRuntime({ entities: [items], store: createMemorySessionStore() });
    const out: string[] = [];
    const call = async (tool: string, args: unknown) => {
      const answer = await runtime
        .callTool(acme, tool, args)
        .catch((error: unknown) => ({ error: String(error).replace(/"(4|999)"/, '"id"') }));
      out.push(JSON.stringify(answer));
    };
    for (const query of QUERIES) await call("talvy_query", { entity: "items", ...query });
    for (const ids of [[4], [1, 4], [999]]) await call("talvy_act", { entity: "items", action: "touch", ids });
    return out;
  };
  const [a, b] = [await answers(left), await answers(right)];
  expect(a).toEqual(b);
  expect(a.filter((answer) => !answer.includes('"error"')).length).toBeGreaterThan(10);
});
