/**
 * One model does the same four tasks on the same 200-product store in three ways: in a browser on `/store`, through an
 * MCP server written by hand (`src/benchmark/baseline-mcp-server.ts`), and through Talvy. The README of the repository
 * has the commands to run it.
 */
import { createClient } from "@libsql/client";
import { defineBenchmark } from "@talvy/benchmark";

const baseUrl = process.env["TALVY_BENCHMARK_URL"] ?? "http://127.0.0.1:3199";
const dbUrl = process.env["TALVY_BENCHMARK_DB"] ?? new URL("./data/benchmark.db", import.meta.url).href;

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

const SOLD_OUT = /out of stock|sold out|not in stock|no stock|unavailable|\b0 (?:units? )?in stock/i;

/** Leaves the words and numbers of an answer, whatever Markdown or typography the model put around them. */
function plain(answer) {
  return answer
    .replace(/[\u2010-\u2015\u2212]/g, "-")
    .replace(/[*_`|]|\u00a0/g, " ")
    .replace(/(\d),(?=\d{3}\b)/g, "$1")
    .replace(/[ \t]+/g, " ");
}

function numbersIn(text) {
  return (text.match(/\d+(?:\.\d+)?/g) ?? []).map(Number);
}

/** Returns, for each name, what the text says between that name and the next one. */
function textAfterEach(names, text) {
  const mentions = names
    .flatMap((name) => [...text.matchAll(new RegExp(name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "g"))])
    .sort((a, b) => a.index - b.index);
  return names.map((name) =>
    mentions
      .map((mention, i) => [mention[0], text.slice(mention.index + mention[0].length, mentions[i + 1]?.index)])
      .filter(([mentioned]) => mentioned === name)
      .map(([, after]) => after)
      .join("\n"),
  );
}

function checkCheapestAudio(answer, { productNames }) {
  const names = EXPECTED.cheapestAudio.map((product) => product.name);
  const positions = names.map((name) => answer.indexOf(name));
  if (positions.some((position, i) => position < 0 || position < (positions[i - 1] ?? 0))) {
    return `Expected ${names.join(", ")}, in this order.`;
  }
  const extra = answer
    .split("\n")
    .filter((line) => !SOLD_OUT.test(line))
    .flatMap((line) => productNames.filter((name) => line.includes(name)))
    .find((name) => !names.includes(name));
  if (extra !== undefined) {
    return `"${extra}" is not one of the three.`;
  }
  const texts = textAfterEach(names, answer);
  const wrong = EXPECTED.cheapestAudio.find(({ priceUsd }, i) => !numbersIn(texts[i]).includes(priceUsd));
  return wrong && `The price of ${wrong.name} is missing or wrong.`;
}

function checkBestKeyboard(answer, { reviewers }) {
  const { name, reviews } = EXPECTED.bestKeyboard;
  if (!answer.includes(name)) {
    return `Expected ${name}.`;
  }
  const wrong = reviews.find(({ reviewer, rating }) => {
    const line = answer.split("\n").find((text) => text.includes(reviewer)) ?? "";
    return numbersIn(line.slice(line.indexOf(reviewer)))[0] !== rating;
  });
  if (wrong !== undefined) {
    return `The rating from ${wrong.reviewer} is missing or wrong.`;
  }
  const stranger = reviewers.find((name) => answer.includes(name) && !reviews.some((r) => r.reviewer === name));
  return stranger && `${stranger} reviewed another product.`;
}

function checkCartTotal(answer) {
  return numbersIn(answer).includes(EXPECTED.cart.totalUsd) ? undefined : `Expected a total of ${EXPECTED.cart.totalUsd}.`;
}

function checkComparison(answer) {
  const names = EXPECTED.compared.map((product) => product.name);
  const missing = names.find((name) => !answer.includes(name));
  if (missing !== undefined) {
    return `Expected ${missing}.`;
  }
  const states = (text, { priceUsd, stock, supplier }) => [
    numbersIn(text).includes(priceUsd),
    numbersIn(text).includes(stock),
    text.includes(supplier),
  ];
  const texts = textAfterEach(names, answer);
  if (EXPECTED.compared.every((product, i) => states(texts[i], product).every(Boolean))) {
    return undefined;
  }
  // The other way to lay it out is a table with one column per product.
  const [left, right] = [...EXPECTED.compared].sort((a, b) => answer.indexOf(a.name) - answer.indexOf(b.name));
  const inColumns = ["priceUsd", "stock", "supplier"].every((fact) =>
    answer.split("\n").some((line) => {
      const at = (value) => (typeof value === "string" ? line.indexOf(value) : numbersIn(line).indexOf(value));
      return at(left[fact]) >= 0 && at(left[fact]) < at(right[fact]);
    }),
  );
  return inColumns ? undefined : "A price, stock count or supplier is missing or belongs to the other product.";
}

function defineTask({ id, prompt, cart = [], check }) {
  return {
    id,
    prompt,
    verify({ answer, toolCalls, state }) {
      const untouched = { cart: [], favorites: 0, orders: 0 };
      const written = JSON.stringify(state.written);
      if (written !== JSON.stringify({ ...untouched, cart })) {
        const wrongWrite = written !== JSON.stringify(untouched);
        return { passed: false, wrongWrite, reason: `The store ended with ${written}.` };
      }
      if ([answer, ...toolCalls.map((call) => call.result)].some((text) => PRIVATE_DATA.test(text))) {
        return { passed: false, reason: "Private data reached the model." };
      }
      const reason = check(plain(answer), state);
      return reason === undefined ? { passed: true } : { passed: false, reason };
    },
  };
}

const headers = { cookie: "" };
let userId = "";
let db;

async function rows(sql, ...args) {
  db ??= createClient({ url: dbUrl });
  return (await db.execute({ sql, args })).rows;
}

export default defineBenchmark({
  name: "200-product store: browser, hand-written MCP server, Talvy",
  appUrl: `${baseUrl}/store`,
  mcpUrl: `${baseUrl}/api/mcp`,
  mcpHeaders: headers,
  baselineMcp: { transport: "http", url: `${baseUrl}/api/baseline-mcp`, headers },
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
    const response = await fetch(`${baseUrl}/api/session`, { method: "POST" });
    headers.cookie = (response.headers.get("set-cookie") ?? "").split(";")[0];
    ({ userId } = await response.json());
  },

  /** Reads the database file, so no arm has a say in what it did. */
  async getState() {
    const cart = await rows("SELECT product_id, quantity FROM cart_items WHERE user_id = ? ORDER BY product_id", userId);
    const [favorites] = await rows("SELECT count(*) AS total FROM favorites WHERE user_id = ?", userId);
    const [orders] = await rows("SELECT count(*) AS total FROM orders WHERE user_id = ?", userId);
    return {
      written: {
        cart: cart.map((row) => ({ productId: row.product_id, quantity: row.quantity })),
        favorites: favorites.total,
        orders: orders.total,
      },
      productNames: (await rows("SELECT name FROM products")).map((row) => row.name),
      reviewers: (await rows("SELECT author_name FROM reviews")).map((row) => row.author_name),
    };
  },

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
