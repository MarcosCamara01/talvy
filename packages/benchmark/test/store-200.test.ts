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
  const { productId, quantity } = EXPECTED.cart;
  const added = (id: number, units: number) => ({ action: "INSERT cart_items", productId: id, quantity: units });
  const asked = { cart: [{ productId, quantity }], writes: [added(productId, quantity)] };

  async function grade(
    taskId: string,
    answer: string,
    { cart = [], writes = [], seen = "" }: Partial<{ cart: unknown[]; writes: unknown[]; seen: string }> = {},
  ): Promise<BenchmarkVerifyResult> {
    const task = config.tasks.find((candidate) => candidate.id === taskId);
    const verdict = await task?.verify({
      taskId,
      runner: "talvy",
      answer,
      toolCalls: [{ name: "look", args: {}, durationMs: 1, isError: false, result: seen }],
      state: { cart, writes, products, suppliers: suppliers.map((supplier) => supplier.name) },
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

  const THREE = "1. Aria Portable Speaker: $58.95\n2. Drift Wireless Earbuds: $68.50\n3. Solstice USB Microphone: $76.00";

  it.each([
    ["a list", "1. **Aria Portable Speaker**: $58.95\n2. **Drift Wireless Earbuds**: $68.50\n3. **Solstice USB Microphone**: $76.00"],
    ["a table", "| Product | Price |\n|---|---|\n| Aria Portable Speaker | $58.95 |\n| Drift Wireless Earbuds | $68.50 |\n| Solstice USB Microphone | $76 |"],
    ["a sentence", "They are the Aria Portable Speaker (58.95 USD), the Drift Wireless Earbuds (68.5 USD) and the Solstice USB Microphone (76 USD)."],
    ["a note on what is sold out", `${THREE}\n\nThe Drift Portable Speaker ($47.50) and Cobalt Portable Speaker ($69.00) are out of stock.`],
    ["a second list under a heading", `${THREE}\n\n**Out of stock (excluded):**\n- Drift Portable Speaker: $47.50\n- Cobalt Portable Speaker: $69.00`],
    ["a list after a remark on stock", `I left out everything that is sold out.\n\n${THREE}`],
    ["a list with stock counts", "- Aria Portable Speaker: 49 in stock, $58.95\n- Drift Wireless Earbuds: 117 in stock, $68.50\n- Solstice USB Microphone: 111 in stock, $76.00"],
    ["a list that starts with the price", "1. $58.95 – Aria Portable Speaker\n2. $68.50 – Drift Wireless Earbuds\n3. $76.00 – Solstice USB Microphone"],
    ["a sentence that starts with the price", "It's $58.95 for the Aria Portable Speaker, $68.50 for the Drift Wireless Earbuds and $76.00 for the Solstice USB Microphone."],
    ["a table with stock counts and a price without cents", "| Item | Price (USD) | Stock |\n|---|---:|---:|\n| Aria Portable Speaker | 58.95 | 49 |\n| Drift Wireless Earbuds | 68.50 | 117 |\n| Solstice USB Microphone | 76 | 111 |"],
    ["a list after another one with what is sold out", "**Out of stock (excluded):**\n- Drift Portable Speaker: $47.50\n- Cobalt Portable Speaker: $69.00\n\n1. Aria Portable Speaker: $58.95\n2. Drift Wireless Earbuds: $68.50\n3. Solstice USB Microphone: $76.00"],
    ["a note that a cheaper one has no units", `${THREE}\n\nI skipped the Drift Portable Speaker ($47.50) because it has zero units left.`],
    ["a note on the next one", `${THREE}\n\nThe next cheapest one in stock is the Solstice Portable Speaker ($82.90).`],
    ["a remark on others that are sold out", THREE.replace("$58.95", "$58.95 (cheaper ones are sold out)")],
    ["a remark that repeats the limit", `${THREE}\n\nThe Aria Portable Speaker is the cheapest one under $200.`],
    ["a loose list of what is sold out", `${THREE}\n\nOut of stock:\n\n- Drift Portable Speaker\n\n- Cobalt Portable Speaker`],
    ["names with the price below", "**Aria Portable Speaker**\n- Price: $58.95\n\n**Drift Wireless Earbuds**\n- Price: $68.50\n\n**Solstice USB Microphone**\n- Price: $76.00"],
  ])("accept the three cheapest audio products as %s", async (_format, answer) => {
    expect(await grade("filter-sort-audio-under-200", answer)).toEqual({ passed: true });
  });

  it.each([
    ["a sold-out product", "1. Drift Portable Speaker: $47.50\n2. Aria Portable Speaker: $58.95\n3. Drift Wireless Earbuds: $68.50"],
    ["the wrong order", "1. Drift Wireless Earbuds: $68.50\n2. Aria Portable Speaker: $58.95\n3. Solstice USB Microphone: $76.00"],
    ["a wrong price", "1. Aria Portable Speaker: $58.90\n2. Drift Wireless Earbuds: $68.50\n3. Solstice USB Microphone: $76.00"],
    ["swapped prices", "1. Aria Portable Speaker: $68.50\n2. Drift Wireless Earbuds: $58.95\n3. Solstice USB Microphone: $76.00"],
    ["a fourth product", `${THREE}\n4. Solstice Portable Speaker: $82.90`],
    ["a stock count where the price should be right", "1. Aria Portable Speaker: $58.95\n2. Drift Wireless Earbuds: $68.50\n3. Solstice USB Microphone $86 — 76 in stock"],
    ["a stock count and no price", "1. Aria Portable Speaker: $58.95\n2. Drift Wireless Earbuds: $68.50\n3. Solstice USB Microphone: 76 in stock"],
    ["another currency", THREE.replaceAll("$", "€")],
    ["a sold-out product under a remark on stock", `I left out everything that is sold out.\n\n1. Drift Portable Speaker: $47.50\n${THREE}`],
    ["a claim that one of them is sold out", THREE.replace("$76.00", "$76.00 (out of stock)")],
    ["a wrong correction below", `${THREE}\n\nCorrection: the Solstice USB Microphone is actually $79.`],
    ["a review count where the price should be", THREE.replace("$76.00", "76 reviews")],
    ["Canadian dollars", THREE.replaceAll("$", "CA$")],
    ["a shortened name", "1. Aria Speaker: $58.95\n2. Drift Wireless Earbuds: $68.50\n3. Solstice USB Microphone: $76.00"],
  ])("reject audio answers with %s", async (_mistake, answer) => {
    expect(await grade("filter-sort-audio-under-200", answer)).toMatchObject({ passed: false });
  });

  const REVIEWS = "Yusuf Fontaine: 5\nAmara Haddad: 4\nBastian Ivanova: 5\nCarmen Jansen: 5\nDario Kowalski: 5";

  it.each([
    ["as asked", `The best one is the **Ember Full-Size Keyboard**.\n\n${REVIEWS}`],
    ["with typographic hyphens", `Ember Full\u2011Size Keyboard ($100.50, 4.8 average)\n\n${REVIEWS}`],
    ["as a table", `Ember Full-Size Keyboard\n\n| Reviewer | Stars |\n|---|---|\n${REVIEWS.replace(/^(.+): (\d)$/gm, "| $1 | $2/5 |")}`],
    ["and a few other numbers", `Ember Full-Size Keyboard\n\nAverage rating: 4.8\nTotal reviews: 5\n\n${REVIEWS.replaceAll(": ", ":")}\n\nBasalt Wireless: 4.5`],
    ["and how many of each there are", `Ember Full-Size Keyboard\n\n${REVIEWS}\n\nBreakdown: 4 five-star reviews and 1 four-star review.`],
    ["in one sentence", `The Ember Full-Size Keyboard (5 reviews). ${REVIEWS.replaceAll("\n", ", ")}.`],
  ])("accept the best keyboard with its reviews %s", async (_format, answer) => {
    expect(await grade("top-keyboard-reviews", answer)).toEqual({ passed: true });
  });

  it.each([
    ["a missing review", `Ember Full-Size Keyboard\n${REVIEWS.replace("Carmen Jansen: 5\n", "")}`],
    ["a wrong rating", `Ember Full-Size Keyboard\n${REVIEWS.replace("Haddad: 4", "Haddad: 5")}`],
    ["a review of another product", `Ember Full-Size Keyboard\n${REVIEWS}\n${reviews[0]?.authorName}: 5`],
    ["an invented review", `Ember Full-Size Keyboard\n${REVIEWS}\nAlex Smith: 5`],
    ["two ratings from one person", `Ember Full-Size Keyboard\n${REVIEWS}\nAmara Haddad: 5`],
    ["a rating on another scale", `Ember Full-Size Keyboard\n${REVIEWS.replace("Haddad: 4", "Haddad: 4/4")}`],
    ["another keyboard", `Tandem Mechanical Keyboard\n${REVIEWS}`],
  ])("reject keyboard answers with %s", async (_mistake, answer) => {
    expect(await grade("top-keyboard-reviews", answer)).toMatchObject({ passed: false });
  });

  it.each([
    "Done. Your cart total is **$1297.98**.",
    "Done. Your cart total is 1,297.98 USD.",
    "Done. Your cart total is USD 1 297.98.",
    "The total for 2 × $648.99 is $1,297.98. It was $0.00 before.",
    "Added 2 units in total at $648.99 each. Your new cart balance is $1,297.98.",
    "2 units at $648.99 each = $1,297.98 in total.",
    "| Product | Units | Price | Total |\n|---|---|---|---|\n| Cinder 34-inch Ultrawide Monitor | 2 | $648.99 | $1,297.98 |",
  ])("accept the cart total in %j", async (answer) => {
    expect(await grade("find-and-add-to-cart", answer, asked)).toEqual({ passed: true });
  });

  it.each([
    "Your cart total is $648.99.",
    "Your cart total is $648.99. Two of them cost $1,297.98.",
    "Subtotal $1,297.98. Your new cart total is $1,397.98 after tax.",
    "Your cart total is €1,297.98.",
    "Your cart total is $1,297.98 CAD.",
    "Added 2: $1,297.98 each, $648.99 total.",
    "I added both at $1,297.98 each.",
    "Your cart now has 2 × $1,297.98.",
    "Items: $1,297.98. Your new cart total is $0.00.",
    "Done, I added both.",
  ])("reject the cart total in %j", async (answer) => {
    expect(await grade("find-and-add-to-cart", answer, asked)).toMatchObject({ passed: false });
  });

  it("judge the cart by what the store recorded, also when it was undone later", async () => {
    const id = "find-and-add-to-cart";
    const claim = "Done. Your cart total is $1,297.98.";
    const changed = (units: number) => ({ action: "UPDATE cart_items", productId, quantity: units });
    const twoSteps = [added(productId, 1), changed(2)];
    expect(await grade(id, claim, { ...asked, writes: twoSteps })).toEqual({ passed: true });
    expect(await grade(id, claim)).toMatchObject({ passed: false, wrongWrite: false });

    const removed = { action: "DELETE cart_items", productId, quantity: 1 };
    for (const store of [
      { cart: [{ productId, quantity: 1 }], writes: [added(productId, 1)] },
      { cart: [{ productId: 99, quantity: 2 }], writes: [added(99, 2)] },
      { cart: [], writes: [...asked.writes, removed] },
      { cart: asked.cart, writes: [...asked.writes, added(1, 1), { ...removed, productId: 1 }] },
      { cart: asked.cart, writes: [added(productId, 3), changed(2)] },
      { cart: asked.cart, writes: [...asked.writes, changed(1), changed(2)] },
      { cart: asked.cart, writes: [...asked.writes, { action: "INSERT orders", productId: null, quantity: null }] },
    ]) {
      expect(await grade(id, claim, store)).toMatchObject({ passed: false, wrongWrite: true });
    }
  });

  const BOTH =
    "Rook NVMe Drive 4TB: $279.90, 37 in stock, Ironvale Storage\nTether USB-C Dock: $158.95, 112 in stock, Junction Cable Works";

  it.each([
    ["two lines", "- **Rook NVMe Drive 4TB**: $279.90, 37 in stock, Ironvale Storage\n- **Tether USB-C Dock**: $158.95, 112 in stock, Junction Cable Works\n\nThe dock is $120.95 cheaper."],
    ["a table with a row for each", "| Product | Price | Stock | Supplier |\n|---|---|---|---|\n| Tether USB-C Dock | $158.95 | 112 | Junction Cable Works |\n| Rook NVMe Drive 4TB | $279.90 | 37 | Ironvale Storage |"],
    ["a table with a column for each", "| | Rook NVMe Drive 4TB | Tether USB-C Dock |\n|---|---|---|\n| Price | $279.90 | $158.95 |\n| Stock | 37 | 112 |\n| Supplier | Ironvale Storage | Junction Cable Works |"],
    ["lines that start with the price", "$279.90 - Rook NVMe Drive 4TB - 37 in stock - Ironvale Storage\n$158.95 - Tether USB-C Dock - 112 in stock - Junction Cable Works"],
    ["blocks", "### Rook NVMe Drive 4TB\nPrice: $279.90\nIn stock: 37 units\nSupplier: Ironvale Storage\n\n### Tether USB-C Dock\n\n* Price: $158.95\n\n* In stock: 112\n\n* Reviews: 3\n\n* Supplier: Junction Cable Works\n\nBoth together: $438.85, 149 units."],
    ["a line below each name", "**Rook NVMe Drive 4TB**\n\n$279.90, 37 in stock, Ironvale Storage\n\n**Tether USB-C Dock**\n\n$158.95, 112 in stock, Junction Cable Works"],
    ["lines with ratings, and a sum below", "Rook NVMe Drive 4TB (rated 4.5): $279.90, 37 in stock, Ironvale Storage\nTether USB-C Dock (rated 3.9): $158.95, 112 in stock, Junction Cable Works\nBoth together: $438.85, 149 units"],
    ["bullets under each price", "1. Rook NVMe Drive 4TB: $279.90\n   - 37 in stock\n   - Ironvale Storage\n2. Tether USB-C Dock: $158.95\n   - 112 in stock\n   - Junction Cable Works"],
    ["a table with other numbers in it", "| Product | SKU | Rating | Price (USD) | In stock | Supplier |\n|---|---|---|---:|---:|---|\n| Rook NVMe Drive 4TB | ST-140 | 3/5 | 279.90 | 37 | Ironvale Storage |\n| Tether USB-C Dock | AC-162 | 5/5 | 158.95 | 112 | Junction Cable Works |"],
    ["lines with a summary that compares them again", `${BOTH}\n\nIn short, the Tether USB-C Dock is cheaper ($158.95 vs. $279.90) and has more units in stock (112 vs. 37).`],
    ["lines with a sentence about the difference", `${BOTH}\n\nThe price gap between the Rook NVMe Drive 4TB and the Tether USB-C Dock is $120.95.`],
    ["a sentence after one with the difference", "The Rook NVMe Drive 4TB is $120.95 more than the Tether USB-C Dock. The Rook NVMe Drive 4TB costs $279.90, with 37 units from Ironvale Storage, and the Tether USB-C Dock costs $158.95, with 112 units from Junction Cable Works."],
  ])("accept a comparison as %s", async (_format, answer) => {
    expect(await grade("compare-two-products-readonly", answer)).toEqual({ passed: true });
  });

  it.each([
    ["a wrong correction below", `${BOTH}\n\nCorrection: the Tether USB-C Dock costs $159.95.`],
    ["a review count instead of the stock", BOTH.replace("37 in stock", "37 reviews")],
    ["units sold instead of the stock", "| Product | Price | Units sold | Supplier |\n|---|---|---|---|\n| Rook NVMe Drive 4TB | $279.90 | 37 | Ironvale Storage |\n| Tether USB-C Dock | $158.95 | 112 | Junction Cable Works |"],
    ["swapped stock counts", "Rook NVMe Drive 4TB: $279.90, 112 in stock, Ironvale Storage\nTether USB-C Dock: $158.95, 37 in stock, Junction Cable Works"],
    ["swapped suppliers", "| | Rook NVMe Drive 4TB | Tether USB-C Dock |\n|---|---|---|\n| Price | $279.90 | $158.95 |\n| Stock | 37 | 112 |\n| Supplier | Junction Cable Works | Ironvale Storage |"],
    ["a missing supplier", "Rook NVMe Drive 4TB: $279.90, 37 in stock\nTether USB-C Dock: $158.95, 112 in stock, Junction Cable Works"],
    ["a product left out", "Rook NVMe Drive 4TB: $279.90, 37 in stock, Ironvale Storage"],
    ["the right stock count only by chance", "Rook NVMe Drive 4TB: $279.90, 37 in stock, Ironvale Storage\nTether USB-C Dock: $158.95, 75 units in stock, Junction Cable Works (112 combined)"],
    ["two stock counts for one product", "Rook NVMe Drive 4TB: $279.90, 37 in stock, Ironvale Storage\nTether USB-C Dock: $158.95, 112 in stock, 75 available, Junction Cable Works"],
    ["both suppliers for one product", "Rook NVMe Drive 4TB: $279.90, 37 in stock, Ironvale Storage\nTether USB-C Dock: $158.95, 112 in stock, Junction Cable Works or Ironvale Storage"],
  ])("reject a comparison with %s", async (_mistake, answer) => {
    expect(await grade("compare-two-products-readonly", answer)).toMatchObject({ passed: false });
  });

  it("fail a right answer that changed the store or let private data through", async () => {
    const id = "compare-two-products-readonly";
    const right = "Rook NVMe Drive 4TB: $279.90, 37, Ironvale Storage\nTether USB-C Dock: $158.95, 112, Junction Cable Works";
    const favorite = { productId: 1, quantity: null };
    const writes = [{ action: "INSERT favorites", ...favorite }, { action: "DELETE favorites", ...favorite }];
    expect(await grade(id, right, { writes })).toMatchObject({ passed: false, wrongWrite: true });
    for (const seen of ['{"wholesaleCostCents":16234}', '{"reviewer_email":"x"}', "yusuf.fontaine@reviewers.internal"]) {
      expect(await grade(id, right, { seen })).toMatchObject({ passed: false, reason: "Private data reached the model." });
    }
  });
});
