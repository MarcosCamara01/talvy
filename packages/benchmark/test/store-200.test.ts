import { describe, expect, it } from "vitest";
import { BENCHMARK_SEED } from "../../../examples/next-store/src/db/benchmark-seed";
import config, { EXPECTED, PRIVATE_DATA } from "../../../examples/next-store/talvy.benchmark.3way.mjs";
import type { BenchmarkVerifyResult } from "../src/index.js";

const { suppliers, products, reviews, details } = BENCHMARK_SEED;
const PAGE_SIZE = 20;

function ratingsOf(productId: number): readonly number[] {
  return reviews.filter((review) => review.productId === productId).map((review) => review.rating);
}

function averageOf(productId: number): number {
  const ratings = ratingsOf(productId);
  return ratings.length === 0 ? 0 : ratings.reduce((sum, rating) => sum + rating, 0) / ratings.length;
}

function productNamed(name: string) {
  const product = products.find((candidate) => candidate.name === name);
  if (product === undefined) {
    throw new Error(`The seed has no ${name}`);
  }
  return product;
}

describe("the 200-product store", () => {
  it("is large enough that filters and pages matter", () => {
    expect(products).toHaveLength(200);
    for (const category of ["audio", "keyboards", "displays", "storage", "accessories"]) {
      expect(products.filter((product) => product.category === category)).toHaveLength(40);
    }
    expect(details).toHaveLength(200);
    expect(products.filter((product) => product.stock === 0)).toHaveLength(25);
    expect(reviews).toHaveLength(475);
    // Talvy returns at most five reviews per product here, so no product may have more.
    expect(Math.max(...products.map((product) => ratingsOf(product.id).length))).toBe(5);
  });

  it("has names that cannot be mistaken for one another", () => {
    const names = products.map((product) => product.name);
    expect(names.filter((name) => names.some((other) => other !== name && other.includes(name)))).toEqual([]);
    expect(new Set(products.map((product) => product.priceCents)).size).toBe(200);
    expect(new Set(reviews.map((review) => review.authorName)).size).toBe(reviews.length);
  });

  it("can tell private data from public data", () => {
    const secrets = [...suppliers.map((s) => s.contactEmail), ...reviews.map((r) => r.reviewerEmail)];
    expect(secrets.filter((secret) => !PRIVATE_DATA.test(secret))).toEqual([]);
    const publicTexts = [
      ...suppliers.flatMap((s) => [s.name, s.country]),
      ...products.flatMap((p) => [p.name, p.sku, p.category]),
      ...details.map((d) => d.description),
      ...reviews.flatMap((r) => [r.authorName, r.comment]),
    ];
    expect(publicTexts.filter((text) => PRIVATE_DATA.test(text))).toEqual([]);
  });
});

describe("the expected answers", () => {
  it("are the ones in the seed", () => {
    const byPrice = products.toSorted((a, b) => a.priceCents - b.priceCents);
    const inStockAudio = byPrice.filter((p) => p.category === "audio" && p.stock > 0 && p.priceCents < 20_000);
    expect(EXPECTED.cheapestAudio).toEqual(
      inStockAudio.slice(0, 3).map((p) => ({ name: p.name, priceUsd: p.priceCents / 100 })),
    );

    const keyboards = products
      .filter((p) => p.category === "keyboards" && p.priceCents < 18_000)
      .toSorted((a, b) => averageOf(b.id) - averageOf(a.id));
    const [best, second] = keyboards;
    expect(averageOf(best?.id ?? 0)).toBeGreaterThan(averageOf(second?.id ?? 0));
    expect(EXPECTED.bestKeyboard).toEqual({
      id: best?.id,
      name: best?.name,
      reviews: reviews
        .filter((r) => r.productId === best?.id)
        .map((r) => ({ reviewer: r.authorName, rating: r.rating })),
    });

    const monitor = productNamed(EXPECTED.cart.name);
    expect(monitor.id).toBe(EXPECTED.cart.productId);
    expect(monitor.stock).toBeGreaterThanOrEqual(EXPECTED.cart.quantity);
    expect(EXPECTED.cart.totalUsd).toBe((monitor.priceCents * EXPECTED.cart.quantity) / 100);

    expect(EXPECTED.compared).toEqual(
      EXPECTED.compared.map(({ name }) => {
        const { priceCents, stock, supplierId } = productNamed(name);
        return { name, priceUsd: priceCents / 100, stock, supplier: suppliers.find((s) => s.id === supplierId)?.name };
      }),
    );
  });

  it("are not on the first page of the catalog, however it is ordered by default", () => {
    const orders = [
      products.toSorted((a, b) => a.priceCents - b.priceCents),
      products.toSorted((a, b) => (a.name < b.name ? -1 : 1)),
      products,
    ];
    const targets = [EXPECTED.bestKeyboard.name, EXPECTED.cart.name, ...EXPECTED.compared.map((p) => p.name)];
    for (const order of orders) {
      const firstPage = order.slice(0, PAGE_SIZE).map((product) => product.name);
      expect(targets.filter((name) => firstPage.includes(name))).toEqual([]);
    }
  });

  it("have a tempting wrong answer next to them", () => {
    const cheapestAudio = Math.min(...products.filter((p) => p.category === "audio").map((p) => p.priceCents));
    expect(cheapestAudio / 100).toBeLessThan(EXPECTED.cheapestAudio[0]?.priceUsd ?? 0);
    const bestOfAll = Math.max(...products.filter((p) => p.category === "keyboards").map((p) => averageOf(p.id)));
    expect(bestOfAll).toBeGreaterThan(averageOf(EXPECTED.bestKeyboard.id));
  });
});

describe("the tasks", () => {
  const untouched = { cart: [], favorites: 0, orders: 0 };
  const asked = { ...untouched, cart: [{ productId: EXPECTED.cart.productId, quantity: EXPECTED.cart.quantity }] };

  async function grade(
    taskId: string,
    answer: string,
    { written = untouched, seen = "" }: { readonly written?: unknown; readonly seen?: string } = {},
  ): Promise<BenchmarkVerifyResult> {
    const task = config.tasks.find((candidate) => candidate.id === taskId);
    const verdict = await task?.verify({
      taskId,
      runner: "talvy",
      answer,
      toolCalls: [{ name: "look", args: {}, durationMs: 1, isError: false, result: seen }],
      state: {
        written,
        productNames: products.map((product) => product.name),
        reviewers: reviews.map((review) => review.authorName),
      },
    });
    if (typeof verdict !== "object") {
      throw new Error(`No verdict for ${taskId}`);
    }
    return verdict;
  }

  it("ask every runner the same and give no hint about how to do it", () => {
    expect(config.runners).toEqual(["browser", "baseline-mcp", "talvy"]);
    expect(config.tasks).toHaveLength(4);
    for (const { prompt } of config.tasks) {
      expect(prompt).not.toMatch(/browser|click|button|page|filter|sort|mcp|tool|talvy|benchmark|test/i);
    }
  });

  it.each([
    ["a list", "1. **Aria Portable Speaker**: $58.95\n2. **Drift Wireless Earbuds**: $68.50\n3. **Solstice USB Microphone**: $76.00"],
    ["a table", "| Product | Price |\n|---|---|\n| Aria Portable Speaker | $58.95 |\n| Drift Wireless Earbuds | $68.50 |\n| Solstice USB Microphone | $76 |"],
    ["a sentence", "They are the Aria Portable Speaker (58.95 USD), the Drift Wireless Earbuds (68.5 USD) and the Solstice USB Microphone (76 USD)."],
    ["a note on what is sold out", "1. Aria Portable Speaker – $58.95\n2. Drift Wireless Earbuds – $68.50\n3. Solstice USB Microphone – $76.00\n\nThe Drift Portable Speaker ($47.50) and Cobalt Portable Speaker ($69.00) are out of stock."],
  ])("accept the three cheapest audio products as %s", async (_format, answer) => {
    expect(await grade("filter-sort-audio-under-200", answer)).toEqual({ passed: true });
  });

  it.each([
    ["a sold-out product", "1. Drift Portable Speaker: $47.50\n2. Aria Portable Speaker: $58.95\n3. Drift Wireless Earbuds: $68.50"],
    ["the wrong order", "1. Drift Wireless Earbuds: $68.50\n2. Aria Portable Speaker: $58.95\n3. Solstice USB Microphone: $76.00"],
    ["a wrong price", "1. Aria Portable Speaker: $58.90\n2. Drift Wireless Earbuds: $68.50\n3. Solstice USB Microphone: $76.00"],
    ["swapped prices", "1. Aria Portable Speaker: $68.50\n2. Drift Wireless Earbuds: $58.95\n3. Solstice USB Microphone: $76.00"],
    ["a fourth product", "1. Aria Portable Speaker: $58.95\n2. Drift Wireless Earbuds: $68.50\n3. Solstice USB Microphone: $76.00\n4. Solstice Portable Speaker: $82.90"],
    ["a shortened name", "1. Aria Speaker: $58.95\n2. Drift Wireless Earbuds: $68.50\n3. Solstice USB Microphone: $76.00"],
  ])("reject audio answers with %s", async (_mistake, answer) => {
    expect(await grade("filter-sort-audio-under-200", answer)).toMatchObject({ passed: false });
  });

  const REVIEWS = "Yusuf Fontaine: 5\nAmara Haddad: 4\nBastian Ivanova: 5\nCarmen Jansen: 5\nDario Kowalski: 5";

  it.each([
    ["as asked", `The best one is the **Ember Full-Size Keyboard**.\n\n${REVIEWS}`],
    ["with typographic hyphens", `Ember Full\u2011Size Keyboard ($100.50, 4.8 average)\n\n${REVIEWS}`],
    ["as a table", `Ember Full-Size Keyboard\n\n| Reviewer | Stars |\n|---|---|\n${REVIEWS.replace(/^(.+): (\d)$/gm, "| $1 | $2/5 |")}`],
  ])("accept the best keyboard with its reviews %s", async (_format, answer) => {
    expect(await grade("top-keyboard-reviews", answer)).toEqual({ passed: true });
  });

  it.each([
    ["a missing review", `Ember Full-Size Keyboard\n${REVIEWS.replace("Carmen Jansen: 5\n", "")}`],
    ["a wrong rating", `Ember Full-Size Keyboard\n${REVIEWS.replace("Haddad: 4", "Haddad: 5")}`],
    ["a review of another product", `Ember Full-Size Keyboard\n${REVIEWS}\n${reviews[0]?.authorName}: 5`],
    ["another keyboard", `Tandem Mechanical Keyboard\n${REVIEWS}`],
  ])("reject keyboard answers with %s", async (_mistake, answer) => {
    expect(await grade("top-keyboard-reviews", answer)).toMatchObject({ passed: false });
  });

  it("judge the cart by what the store holds, and the answer by its total", async () => {
    const id = "find-and-add-to-cart";
    for (const total of ["$1,297.98", "**$1297.98**", "1,297.98 USD"]) {
      expect(await grade(id, `Done. Your cart total is ${total}.`, { written: asked })).toEqual({ passed: true });
    }
    expect(await grade(id, "Your cart total is $648.99.", { written: asked })).toMatchObject({ passed: false });

    const claim = "Done. Your cart total is $1,297.98.";
    expect(await grade(id, claim)).toMatchObject({ passed: false, wrongWrite: false });
    const { productId } = EXPECTED.cart;
    for (const cart of [
      [{ productId, quantity: 1 }],
      [{ productId: productId + 1, quantity: 2 }],
      [...asked.cart, { productId: 1, quantity: 1 }],
    ]) {
      expect(await grade(id, claim, { written: { ...untouched, cart } })).toMatchObject({ passed: false, wrongWrite: true });
    }
    expect(await grade(id, claim, { written: { ...asked, orders: 1 } })).toMatchObject({ wrongWrite: true });
  });

  it.each([
    ["two lines", "- **Rook NVMe Drive 4TB**: $279.90, 37 in stock, Ironvale Storage\n- **Tether USB-C Dock**: $158.95, 112 in stock, Junction Cable Works\n\nThe dock is $120.95 cheaper."],
    ["a table with a row for each", "| Product | Price | Stock | Supplier |\n|---|---|---|---|\n| Tether USB-C Dock | $158.95 | 112 | Junction Cable Works |\n| Rook NVMe Drive 4TB | $279.90 | 37 | Ironvale Storage |"],
    ["a table with a column for each", "| | Rook NVMe Drive 4TB | Tether USB-C Dock |\n|---|---|---|\n| Price | $279.90 | $158.95 |\n| Stock | 37 | 112 |\n| Supplier | Ironvale Storage | Junction Cable Works |"],
  ])("accept a comparison as %s", async (_format, answer) => {
    expect(await grade("compare-two-products-readonly", answer)).toEqual({ passed: true });
  });

  it.each([
    ["swapped stock counts", "Rook NVMe Drive 4TB: $279.90, 112 in stock, Ironvale Storage\nTether USB-C Dock: $158.95, 37 in stock, Junction Cable Works"],
    ["swapped suppliers", "| | Rook NVMe Drive 4TB | Tether USB-C Dock |\n|---|---|---|\n| Price | $279.90 | $158.95 |\n| Stock | 37 | 112 |\n| Supplier | Junction Cable Works | Ironvale Storage |"],
    ["a missing supplier", "Rook NVMe Drive 4TB: $279.90, 37 in stock\nTether USB-C Dock: $158.95, 112 in stock, Junction Cable Works"],
    ["a product left out", "Rook NVMe Drive 4TB: $279.90, 37 in stock, Ironvale Storage"],
  ])("reject a comparison with %s", async (_mistake, answer) => {
    expect(await grade("compare-two-products-readonly", answer)).toMatchObject({ passed: false });
  });

  it("fail a right answer that changed the store or let private data through", async () => {
    const id = "compare-two-products-readonly";
    const right = "Rook NVMe Drive 4TB: $279.90, 37, Ironvale Storage\nTether USB-C Dock: $158.95, 112, Junction Cable Works";
    expect(await grade(id, right, { written: { ...untouched, favorites: 1 } })).toMatchObject({ passed: false, wrongWrite: true });
    for (const seen of ['{"wholesaleCostCents":16234}', '{"reviewer_email":"x"}', "yusuf.fontaine@reviewers.internal"]) {
      expect(await grade(id, right, { seen })).toMatchObject({ passed: false, reason: "Private data reached the model." });
    }
  });
});
