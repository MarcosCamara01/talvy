import { PGlite } from "@electric-sql/pglite";
import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pglite";
import { integer, pgSchema, text } from "drizzle-orm/pg-core";
import { describe, expect, it } from "vitest";
import { createMemorySessionStore, createTalvyRuntime, defineAction, type TalvyContext } from "@talvy/core";
import type { DrizzlePgTx } from "../src/index.js";
import { createDrizzlePgEntity } from "../src/pg.js";
import { raceDecisions, races } from "./helpers/session-races.js";
import { DIALECTS, acme, useEngine } from "./helpers/engines.js";

describe("the rows that a guard checks", () => {
  it("stay locked in PostgreSQL until the action ends, also in a named schema and next to an empty left join", async () => {
    const client = new PGlite();
    await client.exec(`CREATE SCHEMA shop;
      CREATE TABLE shop.sellers (id INTEGER PRIMARY KEY, name TEXT NOT NULL);
      CREATE TABLE shop.vouchers (id INTEGER PRIMARY KEY, status TEXT NOT NULL, seller_id INTEGER);
      INSERT INTO shop.vouchers VALUES (1, 'open', NULL)`);
    const shop = pgSchema("shop");
    const sellers = shop.table("sellers", { id: integer("id").primaryKey(), name: text("name").notNull() });
    const vouchers = shop.table("vouchers", {
      id: integer("id").primaryKey(),
      status: text("status").notNull(),
      sellerId: integer("seller_id"),
    });
    const log: string[] = [];
    const db = drizzle(client, { logger: { logQuery: (query) => void log.push(query) } });
    const entity = createDrizzlePgEntity({
      name: "vouchers",
      db,
      table: vouchers,
      expose: ["id", "status"],
      relations: { seller: { table: sellers, localKey: "sellerId", targetKey: "id", expose: ["id", "name"] } },
      actions: {
        redeem: defineAction<Record<never, never>, Record<string, unknown>, TalvyContext, DrizzlePgTx>({
          risk: "reversible",
          params: {},
          authorize: () => true,
          execute: async ({ tx }) => {
            await tx.update(vouchers).set({ status: "redeemed" }).where(eq(vouchers.id, 1));
          },
        }),
      },
    });
    const runtime = createTalvyRuntime({ entities: [entity], store: createMemorySessionStore() });

    expect(await runtime.executeAction(acme, "vouchers", "redeem", { ids: [1] })).toMatchObject({ status: "executed" });
    expect(log.filter((query) => query.startsWith("select")).map((query) => / for .*$/.exec(query)?.[0])).toEqual([
      undefined,
      ' for no key update of "vouchers"',
    ]);
    await client.close();
  });

  describe.each(DIALECTS)("on $dialect", ({ dialect, open }) => {
    const engine = useEngine(open, [
      "INSERT INTO items (id, tenant_id, name, stock, shared) VALUES (1, 'acme', 'Desk', 5, 0)",
    ]);

    it("are read again inside the transaction, with a lock where the database has one", async () => {
      const runtime = createTalvyRuntime({ entities: [engine.items()], store: engine.store });
      await runtime.executeAction(acme, "items", "restock", { ids: [1], params: { stock: 2 } });
      const reads = engine.dataSql().filter((query) => query.startsWith("select"));
      expect(reads.map((query) => / for (no key )?update\b/.test(query))).toEqual([false, dialect !== "sqlite"]);
    });

    if (dialect === "postgresql") {
      it.each(races)("decides once across $approvals approvals and $cancellations cancellations", async (race) => {
        const approved = await raceDecisions({
          ...race, items: engine.items({ risk: "irreversible" }), openStore: engine.openStore,
        });
        const sql = engine.dataSql();
        expect(sql.filter((query) => query.includes('for no key update of "items"'))).toHaveLength(approved ? 1 : 0);
        expect(sql.filter((query) => query.startsWith('update "items"'))).toHaveLength(approved ? 1 : 0);
      });
    }
  });
});
