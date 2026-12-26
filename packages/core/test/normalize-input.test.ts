import { expect, it } from "vitest";
import { z } from "zod";
import { parseActionParams } from "../src/action-params.js";
import { normalizeOrderByInput } from "../src/normalize-input.js";
import { ana, openShop } from "./helpers/shop.js";

it.each(["-price", "price DESC", ["price:desc"], { price: "descending" }, { field: "price", dir: "DESC" }])(
  "normalizes an unambiguous sort %j", (order) => {
    expect(normalizeOrderByInput(order)).toBe("price:desc");
  },
);

it("uses the declared types and preserves nullable values and literal text", () => {
  const schema = z.strictObject({
    active: z.boolean(), amount: z.number(), label: z.string(), memo: z.string().optional(), cleared: z.string().nullish(),
  });
  const params = { active: "false", amount: "50", label: "true", memo: null, cleared: null };
  expect(parseActionParams(schema, params)).toEqual({ active: false, amount: 50, label: "true", cleared: null });
  for (const extra of [{ admin: true }, { amount: " " }, { active: "yes" }, { amount: "9007199254740993" }]) {
    expect(() => parseActionParams(schema, { ...params, ...extra })).toThrow();
  }
});

it("validates the normalized request and keeps ID and session checks strict", async () => {
  const { runtime, refunds } = openShop();
  const args = { entity: "orders", action: "refund", ids: '["o1"]', params: '{"cents":"50"}' };
  const result = await runtime.callTool(ana, "talvy_act", args);
  if (!("confirmation" in result)) throw new Error("Missing confirmation");
  const { confirmationId } = result.confirmation;
  await expect(runtime.confirmAction({ ...ana, userId: "eve" }, confirmationId)).rejects.toThrow();
  await expect(runtime.callTool(ana, "talvy_act", { ...args, ids: [1] })).rejects.toThrow();
  await runtime.confirmAction(ana, confirmationId);
  expect(refunds).toEqual([50]);
});

it.each(['"startsAt:asc"', "'startsAt:asc'", ' "startsAt ASC" '])("strips matched quotes from %s", (raw) => {
  expect(normalizeOrderByInput(raw)).toBe("startsAt:asc");
});

it.each(["__proto__", "constructor", "prototype"])("rejects reserved key %s before object parsing", async (key) => {
  const { runtime } = openShop();
  const where = { [key]: "x" };
  for (const input of [where, JSON.stringify(where)]) {
    await expect(runtime.callTool(ana, "talvy_query", { entity: "orders", where: input }))
      .rejects.toMatchObject({ code: "INVALID_INPUT" });
  }
  expect(() => parseActionParams(z.object({ data: z.unknown() }), { data: where }))
    .toThrow(expect.objectContaining({ code: "INVALID_INPUT" }));
});

it("bounds nested action values, including decoded JSON fields", () => {
  const schema = z.object({ data: z.array(z.unknown()) });
  let nested: unknown = "leaf";
  for (let i = 0; i < 100; i++) nested = [nested];
  for (const data of [nested, JSON.stringify(nested), [NaN], [Infinity], [-Infinity], Array(1_100_000), ["x".repeat(1_100_000)]]) {
    expect(() => parseActionParams(schema, { data })).toThrow(expect.objectContaining({ code: "INVALID_INPUT" }));
  }
});

it.each([
  { customer: undefined }, { customer: { gt: "A", gte: "B" } }, { customer: { lt: "Z", lte: "Y" } },
  { customer: { gt: undefined, lt: "Z" } }, { customer: { gt: null } }, { customer: { in: Array(201).fill("a") } },
  { customer: "a".repeat(1_100_000) },
].map((where, index) => ({ index, where })))("rejects invalid text predicate $index", async ({ where }) => {
  await expect(openShop().runtime.query(ana, "orders", { where })).rejects.toMatchObject({ code: "INVALID_INPUT" });
});
