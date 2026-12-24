import { afterAll, beforeAll } from "vitest";
import { describeSessionStore } from "../../core/test/helpers/session-store-contract.js";
import { createPrismaSessionStore } from "../src/index.js";
import { openRealPrisma, type RealPrisma } from "./helpers/real-client.js";

let real: RealPrisma | undefined;

beforeAll(async () => {
  real = await openRealPrisma("");
}, 60_000);
afterAll(() => real?.close());

describeSessionStore("prisma", (options) => {
  if (real === undefined) {
    throw new Error("The database opens in beforeAll");
  }
  return createPrismaSessionStore(real.client, options);
});
