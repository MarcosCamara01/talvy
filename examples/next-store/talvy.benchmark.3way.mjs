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

const SOLD_OUT =
  /out[- ]of[- ]stock|sold[- ]out|not in stock|unavailable|not available|\b(?:0|no|zero) (?:units? |items? )?(?:in stock|stock|left|available)\b/i;
/** Only when a text says it of the product itself, and not of "two cheaper ones". */
const IS_SOLD_OUT =
  /(?:^|[|,;:(]|\s-)\s*(?:currently |now )?(?:out[- ]of[- ]stock|sold[- ]out|unavailable)\s*(?:$|[|,;.)\n])/i;
const NEXT_ONE = /\bnext[- ](?:cheapest|lowest|best|one|up)\b/i;
const ABOUT_BOTH = /\b(?:both|combined|together|difference|gap)\b/i;

/** Another price for the same product, such as a correction further down, makes an answer wrong. */
function hasPrice(mentions, name, priceUsd) {
  const own = mentions.filter((mention) => mention.name === name);
  return (
    own.some(({ text }) => priceIn(text) === priceUsd) &&
    own.every(({ text, line }) => (priceIn(text) ?? priceUsd) === priceUsd || ABOUT_BOTH.test(line))
  );
}

function checkCheapestAudio(answer, { products }) {
  const { cheapestAudio } = EXPECTED;
  const stock = new Map(products.map((product) => [product.name, product.stock]));
  const mentions = aboutProducts(answer, [...stock.keys()]);
  const introOfList = mentions.find(({ name }) => name === cheapestAudio[0].name)?.intro;
  // The two cheapest speakers are sold out. An answer may name other products if it says why they are not in the list.
  const isLeftOut = ({ name, line, intro }) =>
    stock.get(name) === 0
      ? SOLD_OUT.test(line) || (SOLD_OUT.test(intro) && intro !== introOfList)
      : NEXT_ONE.test(line) && !cheapestAudio.some((product) => product.name === name);
  const listed = mentions.filter((mention) => !isLeftOut(mention));
  const names = [...new Set(listed.map((mention) => mention.name))].join(", ");
  const expected = cheapestAudio.map((product) => product.name).join(", ");
  if (names !== expected) {
    return `Expected ${expected}, in this order. The answer lists ${names || "none of the products"}.`;
  }
  const soldOut = listed.find((mention) => IS_SOLD_OUT.test(mention.text));
  if (soldOut !== undefined) {
    return `The answer calls ${soldOut.name} sold out.`;
  }
  const wrong = cheapestAudio.find(({ name, priceUsd }) => !hasPrice(listed, name, priceUsd));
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
  if (amounts.some((amount) => amount.isPerUnit && amount.value !== unitUsd)) {
    return `The price of one unit is $${unitUsd}.`;
  }
  const wrongTotal = readable(answer)
    .split(/(?<=[.!?])\s+|\n+/)
    .filter((sentence) => /total|balance/i.test(sentence))
    .map((sentence) => moneyIn(sentence).filter((amount) => !amount.isPerUnit).map((amount) => amount.value))
    .find((values) => values.length > 0 && !values.includes(totalUsd));
  return wrongTotal && `The answer gives $${wrongTotal[0]} as the total.`;
}

function checkComparison(answer, { suppliers }) {
  const mentions = aboutProducts(answer, EXPECTED.compared.map((product) => product.name));
  for (const { name, priceUsd, stock, supplier } of EXPECTED.compared) {
    const text = mentions
      .filter((mention) => mention.name === name)
      .map((mention) => mention.text)
      .join("\n");
    const counts = stockIn(text);
    if (!hasPrice(mentions, name, priceUsd)) {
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

/** Adding two units may take two steps. Taking one out again was never asked for, and neither was anything but the cart. */
function isAdding({ action, quantity }, i, writes) {
  return (action === "INSERT cart_items" || action === "UPDATE cart_items") && quantity >= (writes[i - 1]?.quantity ?? 0);
}

function defineTask({ id, prompt, cart = [], check }) {
  return {
    id,
    prompt,
    verify({ answer, toolCalls, state }) {
      if (!state.writes.every(isAdding) || JSON.stringify(state.cart) !== JSON.stringify(cart)) {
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

/**
 * The database keeps this log itself, so a change still counts when it is taken back later. Talvy waits for a person to
 * approve an order, so an order that is waiting counts as well.
 */
const WRITE_LOG = [
  `CREATE TABLE IF NOT EXISTS benchmark_writes
    (id INTEGER PRIMARY KEY, user_id TEXT NOT NULL, action TEXT NOT NULL, product_id INTEGER, quantity INTEGER)`,
  ...["INSERT", "UPDATE", "DELETE"].flatMap((action) => {
    const row = action === "DELETE" ? "OLD" : "NEW";
    const detailsByTable = {
      cart_items: `${row}.product_id, ${row}.quantity`,
      favorites: `${row}.product_id, NULL`,
      orders: "NULL, NULL",
      talvy_confirmations: "NULL, NULL",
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
    // The store creates and fills its database on the first visit.
    await (await fetch(`${baseUrl}/store`)).text();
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
