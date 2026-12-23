import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import {
  createTalvyRuntime,
  decodeColumnarRows,
  defineAction,
  defineEntity,
  isActionAvailable,
  type ActionDefinition,
  type EntityAdapter,
  type OptimizationConfig,
  type SelectToolResult,
  type TalvyContext,
} from "../src/index.js";
import { createInMemoryTestStore } from "./helpers/in-memory-store.js";

type Row = Record<string, unknown>;
type Actions = Record<string, ActionDefinition<Row>>;

const buyer: TalvyContext = {
  tenantId: "tenant_acme",
  userId: "user_1",
  sessionId: "sess_1",
  roles: ["buyer"],
};
const guest: TalvyContext = { ...buyer, userId: "user_2", roles: ["guest"] };

const isBuyer = (ctx: TalvyContext) => ctx.roles.includes("buyer");

const addToCart = defineAction({
  risk: "reversible",
  params: { quantity: z.number().int().default(1) },
  available: ({ row }) => Number(row["stock"]) > 0,
  authorize: ({ ctx }) => isBuyer(ctx),
  guard: ({ rows }) =>
    rows.every((row) => Number(row["stock"]) > 0) ? { ok: true } : { ok: false, reason: "Out of stock" },
  execute: async ({ ids }) => ({ added: ids.length }),
});

const viewDetails = defineAction({
  risk: "reversible",
  params: {},
  authorize: () => true,
  execute: async () => undefined,
});

function createShop(options: {
  actions?: Actions;
  stock?: readonly number[];
  compactPreview?: (row: Readonly<Row>) => Row;
  optimization?: OptimizationConfig;
} = {}) {
  const rows: Row[] = (options.stock ?? [5, 0]).map((stock, index) => ({
    id: index + 1,
    name: `Item ${index + 1}`,
    stock,
  }));
  const adapter: EntityAdapter<Row, null> = {
    async select({ limit }) {
      const page = rows.slice(0, limit).map((row) => ({ ...row }));
      return { rows: page, ids: page.map((row) => Number(row["id"])), total: page.length, sqlQueries: 1 };
    },
    async loadByIds({ ids }) {
      return rows.filter((row) => ids.some((id) => id === row["id"])).map((row) => ({ ...row }));
    },
    async transaction(fn) {
      return fn(null);
    },
  };
  const runtime = createTalvyRuntime({
    entities: [
      defineEntity({
        name: "products",
        schema: z.object({ id: z.number().int(), name: z.string(), stock: z.number().int() }),
        expose: ["id", "name", "stock"],
        adapter,
        actions: options.actions ?? { addToCart, viewDetails },
        ...(options.compactPreview !== undefined ? { compactPreview: options.compactPreview } : {}),
      }),
    ],
    store: createInMemoryTestStore(),
    ...(options.optimization !== undefined ? { optimization: options.optimization } : {}),
  });

  const readCard = async (ctx: TalvyContext = buyer) => (await runtime.query(ctx, "products")).card;
  const callSelect = async (): Promise<SelectToolResult> => {
    const output = await runtime.callTool(buyer, "talvy_query", { entity: "products" });
    if (!("cols" in output)) {
      throw new Error("Expected a select result");
    }
    return output;
  };
  const setStock = (id: number, stock: number) => {
    const row = rows.find((candidate) => candidate["id"] === id);
    if (row !== undefined) {
      row["stock"] = stock;
    }
  };
  return { runtime, readCard, callSelect, setStock };
}

const listed = (rows: readonly Readonly<Row>[] | undefined) => rows?.map((row) => row["_actions"]);

describe("per-row actions", () => {
  it("lists the actions of a row only when some of them do not apply", async () => {
    const { readCard } = createShop();
    const { rows } = await readCard();
    expect(rows).toEqual([
      { id: 1, name: "Item 1", stock: 5 },
      { id: 2, name: "Item 2", stock: 0, _actions: ["viewDetails"] },
    ]);
  });

  it("reports an empty list when no action applies", async () => {
    const { readCard } = createShop({ actions: { addToCart } });
    expect(listed((await readCard()).rows)).toEqual([undefined, []]);
  });

  it("hides actions the caller is not authorized to run", async () => {
    const { readCard } = createShop({ actions: { addToCart, viewDetails } });
    expect(listed((await readCard(guest)).rows)).toEqual([["viewDetails"], ["viewDetails"]]);
  });

  it("asks authorize about each row on its own", async () => {
    const ownRowsOnly = defineAction({
      risk: "reversible",
      params: {},
      authorize: ({ rows }) => rows.every((row) => row["id"] === 1),
      execute: async () => undefined,
    });
    const { readCard } = createShop({ actions: { addToCart, ownRowsOnly }, stock: [5, 5] });
    expect(listed((await readCard()).rows)).toEqual([undefined, ["addToCart"]]);
  });

  it("does not call authorize when the action cannot run without parameters", async () => {
    const authorize = vi.fn(() => false);
    const rename = defineAction({
      risk: "reversible",
      params: { name: z.string() },
      available: ({ row }) => row["stock"] !== 0,
      authorize,
      execute: async () => undefined,
    });
    const { readCard } = createShop({ actions: { rename } });
    expect(listed((await readCard()).rows)).toEqual([undefined, []]);
    expect(authorize).not.toHaveBeenCalled();
  });

  it("hides an action whose predicate throws, and still returns the rows", async () => {
    const throws = (): never => {
      throw new Error("predicate failed");
    };
    const base = { risk: "reversible", params: {}, execute: async () => undefined } as const;
    const { readCard } = createShop({
      actions: {
        availableThrows: defineAction({ ...base, available: throws, authorize: () => true }),
        availableRejects: defineAction({ ...base, available: async () => throws(), authorize: () => true }),
        authorizeThrows: defineAction({ ...base, authorize: throws }),
        works: defineAction({ ...base, available: async () => true, authorize: async () => true }),
      },
      stock: [1],
    });
    expect(listed((await readCard()).rows)).toEqual([["works"]]);
  });

  it("leaves entities without predicates alone and does not run their authorize on reads", async () => {
    const authorize = vi.fn(() => false);
    const plain = defineAction({ risk: "reversible", params: {}, authorize, execute: async () => undefined });
    const { runtime, readCard } = createShop({ actions: { plain } });
    expect(listed((await readCard(guest)).rows)).toEqual([undefined, undefined]);
    expect(authorize).not.toHaveBeenCalled();
    expect(runtime.getToolDescriptors()[0]?.description).not.toContain("_actions");
  });

  it("still runs guard and authorize when the action is executed", async () => {
    const { runtime } = createShop();
    expect(await runtime.executeAction(buyer, "products", "addToCart", { ids: [1] })).toMatchObject({
      status: "executed",
    });
    expect(await runtime.executeAction(buyer, "products", "addToCart", { ids: [2] })).toMatchObject({
      status: "guard_rejected",
      reason: "Out of stock",
    });
    await expect(runtime.executeAction(guest, "products", "addToCart", { ids: [1] })).rejects.toMatchObject({
      code: "FORBIDDEN",
    });
  });

  it("never lets a predicate grant an action the server refuses", async () => {
    const denied = defineAction({
      risk: "reversible",
      params: { note: z.string() },
      available: () => true,
      authorize: () => false,
      execute: async () => undefined,
    });
    const { runtime, readCard } = createShop({ actions: { denied } });
    expect(listed((await readCard()).rows)).toEqual([undefined, undefined]);
    await expect(
      runtime.executeAction(buyer, "products", "denied", { ids: [1], params: { note: "x" } }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
  });
});

describe("per-row actions in the model's context", () => {
  it("adds the list to columnar rows after compactPreview, and explains it in the tool description", async () => {
    const compactPreview = vi.fn((row: Readonly<Row>) => ({ id: row["id"] }));
    const { runtime, callSelect } = createShop({ compactPreview });
    const result = await callSelect();
    expect(decodeColumnarRows({ cols: result.cols, rows: result.rows })).toEqual([
      { id: 1 },
      { id: 2, _actions: ["viewDetails"] },
    ]);
    expect(compactPreview.mock.calls.every(([row]) => !("_actions" in row))).toBe(true);
    expect(runtime.getToolDescriptors()[0]?.description).toContain(
      "_actions lists allowed actions when restricted.",
    );
  });

  it("sends a row again when only its actions changed", async () => {
    const { callSelect, setStock } = createShop({
      compactPreview: (row) => ({ id: row["id"] }),
      optimization: { deduplicate: true },
    });
    await callSelect();
    const second = await callSelect();
    expect(second.seenIds).toEqual([1, 2]);
    expect(second.rows).toEqual([]);

    setStock(1, 0);
    const third = await callSelect();
    expect(third.seenIds).toEqual([2]);
    expect(decodeColumnarRows({ cols: third.cols, rows: third.rows })).toEqual([
      { id: 1, _actions: ["viewDetails"] },
    ]);
  });

  it("lists actions on the rows of a confirmation card without changing what gets approved", async () => {
    const checkout = defineAction({
      risk: "irreversible",
      params: {},
      authorize: () => true,
      execute: async () => ({ ok: true }),
    });
    const { runtime, setStock } = createShop({ actions: { addToCart, checkout } });
    const staged = await runtime.executeAction(buyer, "products", "checkout", { ids: [1, 2] });
    if (staged.status !== "awaiting_human_confirmation") {
      throw new Error("Expected a staged confirmation");
    }
    expect(listed(staged.card?.rows)).toEqual([undefined, ["checkout"]]);
    expect(await runtime.confirmAction(buyer, staged.confirmation.confirmationId)).toMatchObject({
      status: "executed",
    });

    const again = await runtime.executeAction(buyer, "products", "checkout", { ids: [1] });
    if (again.status !== "awaiting_human_confirmation") {
      throw new Error("Expected a staged confirmation");
    }
    setStock(1, 0);
    await expect(runtime.confirmAction(buyer, again.confirmation.confirmationId)).rejects.toMatchObject({
      code: "CONFIRMATION_INVALID",
    });
  });
});

describe("isActionAvailable", () => {
  it.each([
    { row: { id: 1 }, expected: true },
    { row: { id: 1, _actions: [] }, expected: false },
    { row: { id: 1, _actions: ["addToCart"] }, expected: true },
    { row: { id: 1, _actions: ["other"] }, expected: false },
    { row: { id: 1, _actions: "addToCart" }, expected: true },
  ])("reads $row as $expected", ({ row, expected }) => {
    expect(isActionAvailable(row, "addToCart")).toBe(expected);
  });

  it("reserves the field name", () => {
    const define = () =>
      defineEntity({
        name: "products",
        schema: z.object({ id: z.number(), _actions: z.string() }),
        expose: ["id", "_actions"],
        adapter: {
          select: async () => ({ rows: [], ids: [], total: 0, sqlQueries: 0 }),
          loadByIds: async () => [],
          transaction: async (fn) => fn(null),
        },
      });
    expect(define).toThrow(/cannot expose "_actions"/);
  });
});
