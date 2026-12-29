import { defineAction } from "@talvy/core";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { z } from "zod";
import { describeSessionStore } from "../../core/test/helpers/session-store-contract.js";
import { checkConcurrentPruning, raceDecisions, races } from "../../drizzle/test/helpers/session-races.js";
import { createPrismaEntity, createPrismaSessionStore } from "../src/index.js";
import { openRealPrisma, type RealPrisma } from "./helpers/real-client.js";

let real: RealPrisma;

beforeAll(async () => {
  real = await openRealPrisma(`
model Item {
  id Int @id
  tenant String
  stock Int
}
`);
  await real.client.$executeRawUnsafe("INSERT INTO Item VALUES (1, 'acme', 5)");
}, 60_000);
afterAll(() => real?.close());

describeSessionStore("prisma", (options) => createPrismaSessionStore(real.client, options));

it("retains live decisions and ref sequences across pruning and reopen", async () => {
  await checkConcurrentPruning((options) => createPrismaSessionStore(real.client, options));
}, 30_000);

it.each(races)("decides once across $approvals approvals and $cancellations cancellations", async (race) => {
  const execute = vi.fn(async () => ({ updated: 1 }));
  const items = createPrismaEntity({
    name: "items", model: "item", prisma: real.client,
    schema: z.object({ id: z.number(), stock: z.number() }),
    expose: ["id", "stock"], scope: (ctx) => ({ tenant: ctx.tenantId }),
    actions: {
      restock: defineAction({
        risk: "irreversible", params: { stock: z.number() }, authorize: () => true, execute,
      }),
    },
  });
  const start = real.queries.length;
  const approved = await raceDecisions({
    ...race, items, openStore: () => createPrismaSessionStore(real.client),
  });
  expect(execute).toHaveBeenCalledTimes(approved ? 1 : 0);
  const updates = real.queries.slice(start).filter((sql) => /^UPDATE .*talvy_confirmations/.test(sql));
  expect(updates).toHaveLength(race.approvals + race.cancellations);
  for (const sql of updates) {
    const where = sql.split(" WHERE ")[1];
    for (const column of ["confirmation_id", "tenant_id", "user_id", "session_id", "status", "expires_at"]) {
      expect(where).toContain(column);
    }
  }
}, 30_000);
