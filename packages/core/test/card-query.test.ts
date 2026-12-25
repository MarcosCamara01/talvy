import { expect, it } from "vitest";
import { z } from "zod";
import { createMemorySessionStore, createSourceEntity, createTalvyRuntime } from "../src/index.js";
import { ana } from "./helpers/shop.js";

function openItems() {
  const items = createSourceEntity({
    name: "items",
    schema: z.object({ id: z.number().int(), name: z.string(), stock: z.number(), note: z.string().nullable() }),
    expose: ["id", "name", "stock", "note"],
    computed: {
      missing: {
        schema: z.number(),
        from: ["stock"],
        compute: (row) => 10 - Number(row["stock"]),
        mapFilter: { column: "stock", toSourceValue: (value) => 10 - Number(value), ascending: false },
      },
    },
    source: {
      list: async () => [
        { id: 1, name: "Desk", stock: 9, note: null },
        { id: 2, name: "Lamp", stock: 1, note: "Fragile" },
      ],
    },
  });
  return createTalvyRuntime({ entities: [items], store: createMemorySessionStore() });
}

it.each([
  { where: { stock: { gt: 5 } } },
  { where: { stock: { lt: 5 } } },
  { where: { name: { in: ["Desk"] } } },
  { where: { note: { isNull: true } } },
  { where: { missing: { gte: 5 } } },
  { stock_gte: 1, where: { stock: { gte: 5 } } },
  { where: { stock: { gt: 0, lte: 1 }, name: "Lamp" } },
])("keeps the filter %j in the query that a card repeats and in the ledger", async (query) => {
  const runtime = openItems();
  const { card } = await runtime.query(ana, "items", query);
  expect(card.count).toBe(1);

  const repeated = await runtime.query(ana, "items", card.query);
  const [, last] = (await runtime.ledger.getSnapshot(ana)).recentSelections;

  expect(repeated.card.ids).toEqual(card.ids);
  expect((await runtime.query(ana, "items", last?.filters)).card.ids).toEqual(card.ids);
});

it("lets a page replace the filters that have a flat name", async () => {
  const { card } = await openItems().query(ana, "items", { where: { name: "Desk", stock: { gt: 0 } } });
  expect(card.query).toMatchObject({ name: "Desk", where: { stock: { gt: 0 } } });
});
