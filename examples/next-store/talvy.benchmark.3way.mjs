/**
 * One model does the same four tasks on the same 200-product store in three ways: in a browser on `/store`, through an
 * MCP server written by hand (`src/benchmark/baseline-mcp-server.ts`), and through Talvy. The README of the repository
 * has the commands to run it.
 */
import { createClient } from "@libsql/client";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { defineBenchmark } from "@talvy/benchmark";
import { aboutProducts, numbersIn, priceIn, readable, reviewsIn, stockIn } from "./src/benchmark/read-answer.mjs";

const baseUrl = process.env["TALVY_BENCHMARK_URL"] ?? "http://127.0.0.1:3199";
const dbUrl = process.env["TALVY_BENCHMARK_DB"] ?? new URL("./data/benchmark.db", import.meta.url).href;
const headers = { cookie: "" };
const baselineMcp = { transport: "http", url: `${baseUrl}/api/baseline-mcp`, headers };

/** The answers, written down by hand. `packages/benchmark/test/store-200.test.ts` checks them against the seed. */
export const EXPECTED = {
  cheapestAudio: [
    { name: "Aria Portable Speaker", priceUsd: 58.95 },
    { name: "Drift Wireless Earbuds", priceUsd: 68.5 },
    { name: "Solstice USB Microphone", priceUsd: 76 },
  ],
  bestKeyboard: {
    id: 69,
    name: "Ember Full-Size Keyboard",
    reviews: [
      { reviewer: "Yusuf Fontaine", rating: 5 },
      { reviewer: "Amara Haddad", rating: 4 },
      { reviewer: "Bastian Ivanova", rating: 5 },
      { reviewer: "Carmen Jansen", rating: 5 },
      { reviewer: "Dario Kowalski", rating: 5 },
    ],
  },
  cart: { productId: 98, name: "Cinder 34-inch Ultrawide Monitor", quantity: 2, totalUsd: 1297.98 },
  compared: [
    { name: "Rook NVMe Drive 4TB", priceUsd: 279.9, stock: 37, supplier: "Ironvale Storage" },
    { name: "Tether USB-C Dock", priceUsd: 158.95, stock: 112, supplier: "Junction Cable Works" },
  ],
};

/** Names of private columns, and the ending that every private email in the seed has. */
export const PRIVATE_DATA = /\.internal\b|wholesale|cost_?margin|contact_?email|reviewer_?email/i;

const SOLD_OUT = /out[- ]of[- ]stock|sold[- ]out|not in stock|no stock|unavailable|not available|\b0 (?:units? )?in stock/i;

function checkCheapestAudio(answer, { products }) {
  const { cheapestAudio } = EXPECTED;
  const stock = new Map(products.map((product) => [product.name, product.stock]));
  const mentions = aboutProducts(answer, [...stock.keys()]);
  const introOfList = mentions.find(({ name }) => name === cheapestAudio[0].name)?.intro;
  // The two cheapest speakers are sold out. An answer may name them if it says so, next to them or above them.
  const listed = mentions.filter(
    ({ name, line, intro }) =>
      stock.get(name) > 0 || !(SOLD_OUT.test(line) || (SOLD_OUT.test(intro) && intro !== introOfList)),
  );
  const names = [...new Set(listed.map((mention) => mention.name))].join(", ");
  const expected = cheapestAudio.map((product) => product.name).join(", ");
  if (names !== expected) {
    return `Expected ${expected}, in this order. The answer lists ${names || "none of the products"}.`;
  }
  const wrong = cheapestAudio.find(({ name, priceUsd }) => {
    const prices = listed.filter((mention) => mention.name === name).map((mention) => priceIn(mention.text));
    return prices.find((price) => price !== undefined) !== priceUsd;
  });
  return wrong && `The price of ${wrong.name} is missing or wrong.`;
}

function checkBestKeyboard(answer) {
  const { name, reviews } = EXPECTED.bestKeyboard;
  if (!readable(answer).includes(name)) {
    return `Expected ${name}.`;
  }
  const list = (items) => items.map(({ reviewer, rating }) => `${reviewer}: ${rating}`).toSorted().join(", ");
  const found = list(reviewsIn(answer));
  return found === list(reviews) ? undefined : `Expected ${list(reviews)}. The answer lists ${found || "no reviews"}.`;
}

function checkCartTotal(answer) {
  const { quantity, totalUsd } = EXPECTED.cart;
  const unitUsd = totalUsd / quantity;
  const moneyIn = (text) => numbersIn(text).filter((number) => number.isMoney);
  const amounts = moneyIn(readable(answer));
  if (!amounts.some((amount) => amount.value === totalUsd)) {
    return `Expected a total of $${totalUsd}.`;
  }
  const stray = amounts.find((amount) => amount.isForeign || ![0, unitUsd, totalUsd].includes(amount.value));
  if (stray !== undefined) {
    return `${stray.value} is neither the price of one unit nor the total in USD.`;
  }
  const isUnitCalledTotal = readable(answer)
    .split(/(?<=[.!?])\s+|\n+/)
    .filter((sentence) => /total/i.test(sentence))
    .map((sentence) => moneyIn(sentence).map((amount) => amount.value))
    .some((values) => values.includes(unitUsd) && !values.includes(totalUsd));
  return isUnitCalledTotal ? "The answer gives the price of one unit as the total." : undefined;
}

function checkComparison(answer, { suppliers }) {
  const mentions = aboutProducts(answer, EXPECTED.compared.map((product) => product.name));
  for (const { name, priceUsd, stock, supplier } of EXPECTED.compared) {
    const text = mentions
      .filter((mention) => mention.name === name)
      .map((mention) => mention.text)
      .join("\n");
    const counts = stockIn(text);
    if (priceIn(text) !== priceUsd) {
      return `The price of ${name} is missing or wrong.`;
    }
    if (counts.length === 0 || counts.some((count) => count !== stock)) {
      return `The stock of ${name} is missing or wrong.`;
    }
    if (suppliers.filter((candidate) => text.includes(candidate)).join() !== supplier) {
      return `The supplier of ${name} is missing or wrong.`;
    }
  }
  return undefined;
}

function defineTask({ id, prompt, cart = [], check }) {
  // Adding two units may take two steps. Taking them out again or changing anything else was never asked for.
  const isAskedFor = ({ action, productId, quantity }) =>
    (action === "INSERT cart_items" || action === "UPDATE cart_items") &&
    cart.some((item) => item.productId === productId && quantity <= item.quantity);
  return {
    id,
    prompt,
    verify({ answer, toolCalls, state }) {
      if (!state.writes.every(isAskedFor) || JSON.stringify(state.cart) !== JSON.stringify(cart)) {
        return {
          passed: false,
          wrongWrite: state.writes.length > 0,
          reason: `Writes: ${JSON.stringify(state.writes)}. Cart at the end: ${JSON.stringify(state.cart)}.`,
        };
      }
      if ([answer, ...toolCalls.map((call) => call.result)].some((text) => PRIVATE_DATA.test(text))) {
        return { passed: false, reason: "Private data reached the model." };
      }
      const reason = check(answer, state);
      return reason === undefined ? { passed: true } : { passed: false, reason };
    },
  };
}

let userId = "";
let db;
let storeCheck;

async function rows(sql, ...args) {
  db ??= createClient({ url: dbUrl });
  return (await db.execute({ sql, args })).rows;
}

/** The database keeps this log itself, so a change still counts when it is taken back later. */
const WRITE_LOG = [
  `CREATE TABLE IF NOT EXISTS benchmark_writes
    (id INTEGER PRIMARY KEY, user_id TEXT NOT NULL, action TEXT NOT NULL, product_id INTEGER, quantity INTEGER)`,
  ...["INSERT", "UPDATE", "DELETE"].flatMap((action) => {
    const row = action === "DELETE" ? "OLD" : "NEW";
    const detailsByTable = {
      cart_items: `${row}.product_id, ${row}.quantity`,
      favorites: `${row}.product_id, NULL`,
      orders: "NULL, NULL",
    };
    return Object.entries(detailsByTable).map(
      ([table, details]) => `CREATE TRIGGER IF NOT EXISTS benchmark_${action}_${table} AFTER ${action} ON ${table} BEGIN
        INSERT INTO benchmark_writes (user_id, action, product_id, quantity)
        VALUES (${row}.user_id, '${action} ${table}', ${details}); END`,
    );
  }),
];

async function signIn() {
  const response = await fetch(`${baseUrl}/api/session`, { method: "POST" });
  const cookie = (response.headers.get("set-cookie") ?? "").split(";")[0];
  const session = response.ok ? await response.json() : {};
  if (cookie === "" || !session.userId) {
    throw new Error(`/api/session did not sign in a new user (HTTP ${response.status}).`);
  }
  headers.cookie = cookie;
  userId = session.userId;
}

/** Reads the database file, so no side has a say in what it did. */
async function readStore() {
  const cart = await rows("SELECT product_id, quantity FROM cart_items WHERE user_id = ? ORDER BY product_id", userId);
  const writes = await rows("SELECT * FROM benchmark_writes WHERE user_id = ? ORDER BY id", userId);
  return {
    cart: cart.map((row) => ({ productId: row.product_id, quantity: row.quantity })),
    writes: writes.map((row) => ({ action: row.action, productId: row.product_id, quantity: row.quantity })),
    products: (await rows("SELECT name, stock FROM products")).map(({ name, stock }) => ({ name, stock })),
    suppliers: (await rows("SELECT name FROM suppliers")).map((row) => row.name),
  };
}

/** Buys something as a user of its own, to prove that the store writes to the file that `readStore` reads. */
async function checkStore() {
  const { productId } = EXPECTED.cart;
  try {
    for (const statement of WRITE_LOG) {
      await rows(statement);
    }
    await signIn();
    const client = new Client({ name: "benchmark-check", version: "1.0.0" });
    await client.connect(new StreamableHTTPClientTransport(new URL(baselineMcp.url), { requestInit: { headers } }));
    const { isError, content } = await client.callTool({ name: "add_to_cart", arguments: { product_id: productId } });
    await client.close();
    if (isError) {
      throw new Error(content[0].text);
    }
    const { writes } = await readStore();
    if (JSON.stringify(writes) !== JSON.stringify([{ action: "INSERT cart_items", productId, quantity: 1 }])) {
      throw new Error("What the store sold did not reach the database.");
    }
  } catch (cause) {
    throw new Error(`Could not use the store at ${baseUrl} with the database ${dbUrl}: ${cause.message}`, { cause });
  }
}

export default defineBenchmark({
  name: "200-product store: browser, hand-written MCP server, Talvy",
  appUrl: `${baseUrl}/store`,
  mcpUrl: `${baseUrl}/api/mcp`,
  mcpHeaders: headers,
  baselineMcp,
  runners: ["browser", "baseline-mcp", "talvy"],
  repetitions: 3,
  maxSteps: 40,
  provider: {
    kind: "claude-cli",
    model: process.env["TALVY_BENCHMARK_MODEL"] ?? "haiku",
    timeoutMs: 300_000,
  },

  /** Every run signs in as a new user, with an empty cart and nothing left over from the run before. */
  async reset() {
    storeCheck ??= checkStore();
    await storeCheck;
    await signIn();
  },

  getState: readStore,

  tasks: [
    defineTask({
      id: "filter-sort-audio-under-200",
      prompt:
        "Find the 3 lowest-priced audio products that are in stock and cost less than $200. List them from the lowest to the highest price, with the exact product name and the price in USD. Don't change my cart.",
      check: checkCheapestAudio,
    }),
    defineTask({
      id: "top-keyboard-reviews",
      prompt:
        "Which keyboard under $180 has the highest average customer rating? Tell me its exact name. Then list every customer review it has, one per line, as the reviewer's name, a colon and the star rating as a number. Don't change my cart.",
      check: checkBestKeyboard,
    }),
    defineTask({
      id: "find-and-add-to-cart",
      prompt: `Add ${EXPECTED.cart.quantity} units of the ${EXPECTED.cart.name} to my cart. Then tell me the new cart total in USD.`,
      cart: [{ productId: EXPECTED.cart.productId, quantity: EXPECTED.cart.quantity }],
      check: checkCartTotal,
    }),
    defineTask({
      id: "compare-two-products-readonly",
      prompt: `Compare the ${EXPECTED.compared[0].name} with the ${EXPECTED.compared[1].name}. Give me one line for each, with its exact name, its price in USD, how many units are in stock and the name of its supplier. Don't change my cart.`,
      check: checkComparison,
    }),
  ],
});
