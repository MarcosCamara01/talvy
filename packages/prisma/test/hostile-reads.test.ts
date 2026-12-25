import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { createMemorySessionStore, createTalvyRuntime, type TalvyContext } from "@talvy/core";
import { createPrismaEntity, definePrismaAction, type PrismaModelDelegate } from "../src/index.js";
import { openRealPrisma, type RealPrisma } from "./helpers/real-client.js";

const alice: TalvyContext = { tenantId: "acme", userId: "alice", sessionId: "s1", roles: ["admin"] };

const MODELS = `
model Invoice {
  id       Int    @id
  tenantId String @map("tenant_id")
  number   String
  state    Int
  @@map("invoices")
}
`;

const STATES: Readonly<Record<string, number>> = { open: 0, paid: 1 };
const ROW_COUNT = 10_500;

let real: RealPrisma;

beforeAll(async () => {
  real = await openRealPrisma(MODELS);
  await real.client.$executeRawUnsafe(
    `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ${ROW_COUNT})
     INSERT INTO invoices (id, tenant_id, number, state) SELECT i, 'acme', 'INV-' || i, 0 FROM n`,
  );
}, 30_000);

beforeEach(() => {
  real.queries.length = 0;
});

afterAll(() => real?.close());

function createRuntime(executed: unknown[] = []) {
  const invoices = createPrismaEntity({
    name: "invoices",
    prisma: real.client,
    model: "invoice",
    schema: z.object({ id: z.number().int(), number: z.string() }),
    expose: ["id", "number"],
    scope: (ctx) => ({ tenantId: ctx.tenantId }),
    computed: {
      status: {
        schema: z.string(),
        from: ["state"],
        compute: (row) => (row["state"] === 1 ? "paid" : "open"),
        mapFilter: { column: "state", toSourceValue: (value) => STATES[String(value)] },
      },
    },
    actions: {
      archive: definePrismaAction(real.client, {
        risk: "reversible",
        params: {},
        authorize: () => true,
        execute: async ({ ids }) => {
          executed.push(...ids);
        },
      }),
    },
  });
  return createTalvyRuntime({ entities: [invoices], store: createMemorySessionStore() });
}

describe("a computed filter whose value has no source value", () => {
  const refused = { code: "INVALID_INPUT", message: expect.stringContaining('"refunded"') };

  it.each([{ status: "refunded" }, { status: { in: ["open", "refunded"] } }])("refuses %j", async (where) => {
    await expect(createRuntime().query(alice, "invoices", { where })).rejects.toMatchObject(refused);
  });

  it("does not run an action on a row that fails the condition", async () => {
    const executed: unknown[] = [];
    const call = createRuntime(executed).executeAction(alice, "invoices", "archive", {
      where: { number: "INV-7", status: "refunded" },
      expect: "unique",
    });
    await expect(call).rejects.toMatchObject(refused);
    expect(executed).toEqual([]);
  });
});

describe("a search with a wildcard character", () => {
  it("does not load a whole table to compare it row by row", async () => {
    await expect(createRuntime().query(alice, "invoices", { number_contains: "_", limit: 1 })).rejects.toMatchObject({
      code: "INVALID_INPUT",
      hint: expect.stringContaining("Add a filter"),
    });
    expect(real.queries.join()).toMatch(/LIMIT/i);
  });

  it("still finds the rows that have the character", async () => {
    await real.client.$executeRawUnsafe("UPDATE invoices SET number = 'A_1' WHERE id = 3");
    const { card } = await createRuntime().query(alice, "invoices", { number_contains: "A_1" });
    expect(card).toMatchObject({ ids: [3], totalCount: 1 });
  });
});

describe("a model passed as a delegate", () => {
  const readInTransaction = (model: PrismaModelDelegate) => {
    const entity = createPrismaEntity({
      name: "invoices",
      prisma: real.client,
      model,
      schema: z.object({ id: z.number().int(), number: z.string() }),
      expose: ["id", "number"],
      scope: (ctx) => ({ tenantId: ctx.tenantId }),
    });
    return entity.adapter.transaction(async (tx) => {
      await Reflect.get(tx, "invoice").updateMany({ where: { id: 1 }, data: { number: "CHANGED" } });
      return entity.adapter.loadByIds({ ctx: alice, ids: [1], tx });
    });
  };

  it("is read through the transaction", async () => {
    expect(await readInTransaction(Reflect.get(real.client, "invoice"))).toEqual([{ id: 1, number: "CHANGED" }]);
  });

  it("is refused there when it can't be found on the transaction", async () => {
    const { findMany, count } = Reflect.get(real.client, "invoice");
    await expect(readInTransaction({ findMany, count })).rejects.toMatchObject({ code: "INVALID_ENTITY" });
  });
});
