import { resolve } from "node:path";
import { createClient } from "@libsql/client";
import { createTalvyRuntime } from "@talvy/core";
import { createDrizzleSessionStore, ensureTalvySessionStoreSchema } from "@talvy/drizzle";
import { sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/libsql";
import { describe, expect, it } from "vitest";
import { products, STORE_DDL } from "../../../examples/next-store/src/db/schema";
import { seedStoreIfEmpty } from "../../../examples/next-store/src/db/seed-data";
import { createStoreEntities } from "../../../examples/next-store/src/talvy/entities";
import { ESTIMATED_ROWS, MEASURED_ANSWER_TOKENS, toTokens } from "../src/audit/tokens.js";
import { runAuditCommand } from "../src/index.js";

const storeDir = resolve(import.meta.dirname, "../../../examples/next-store");

async function openStore() {
  const client = createClient({ url: ":memory:" });
  const db = drizzle(client);
  for (const statement of STORE_DDL) {
    await db.run(sql.raw(statement));
  }
  await ensureTalvySessionStoreSchema(client);
  await seedStoreIfEmpty(db);
  const runtime = createTalvyRuntime({
    entities: createStoreEntities(db),
    store: createDrizzleSessionStore(db),
  });

  return {
    db,
    close: () => client.close(),
    /** Tokens of the text part of an answer. The structured part adds the card, and Claude Code shows the model that one. */
    async measureAnswer(sessionId: string): Promise<number> {
      const caller = { tenantId: "shop", userId: "ana", sessionId, roles: ["customer"] };
      const answer = await runtime.callTool(caller, "products_select", {});
      const { _talvyCard, ...textPart } = { _talvyCard: undefined, ...answer };
      return toTokens(JSON.stringify(textPart).length);
    },
  };
}

function relativeError(estimate: number | undefined, real: number): number {
  return Math.abs((estimate ?? 0) - real) / real;
}

describe("token estimates", () => {
  it("land within 15% of what the example store really sends", async () => {
    const { report } = await runAuditCommand({ dir: storeDir });
    const estimates = report.project?.tokens ?? [];
    const estimate = estimates.find((item) => item.name === "products");
    const store = await openStore();
    try {
      // The most expensive list comes first.
      expect(estimates.map((item) => item.name)).toEqual(["cartItems", "orders", "products"]);
      expect(relativeError(MEASURED_ANSWER_TOKENS, await store.measureAnswer("seeded"))).toBeLessThan(0.05);

      const seeded = await store.db.select().from(products);
      const copies = [...seeded, ...seeded, ...seeded]
        .slice(seeded.length, ESTIMATED_ROWS)
        .map((row, index) => ({ ...row, id: seeded.length + index + 1, sku: `KB-COPY-${index}` }));
      await store.db.insert(products).values(copies);
      const rows = await store.db.select().from(products);

      expect(rows).toHaveLength(ESTIMATED_ROWS);
      expect(relativeError(estimate?.rawTokens, toTokens(JSON.stringify(rows).length))).toBeLessThan(0.15);
      expect(relativeError(estimate?.talvyTokens, await store.measureAnswer("full"))).toBeLessThan(0.15);
    } finally {
      store.close();
    }
  });
});
