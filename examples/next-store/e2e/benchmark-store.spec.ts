import { expect, test, type APIRequestContext, type Page } from "@playwright/test";
import { decodeColumnarRows, isColumnarTable } from "@talvy/core";
import { z } from "zod";
import benchmark, { EXPECTED, PRIVATE_DATA } from "../talvy.benchmark.3way.mjs";

const baseURL = "http://127.0.0.1:3101";
test.use({ baseURL });

const cards = (page: Page) => page.getByRole("listitem").filter({ has: page.getByRole("heading", { level: 3 }) });
const names = (page: Page) => cards(page).getByRole("heading", { level: 3 });
const cart = (page: Page) => page.getByRole("region", { name: /^Cart/ });

test.describe("the 200-product storefront", () => {
  test("pages, filters, sorts and searches, and keeps all of it in the address", async ({ page }) => {
    await page.goto("/store");
    await expect(page.getByText("Products 1 to 20 of 200")).toBeVisible();
    await expect(page.getByText("Page 1 of 10")).toBeVisible();
    await expect(cards(page)).toHaveCount(20);
    await expect(page.getByRole("button", { name: "Previous" })).toBeDisabled();
    const firstPage = await names(page).allTextContents();

    await page.getByRole("link", { name: "Next" }).click();
    await expect(page.getByText("Page 2 of 10")).toBeVisible();
    const secondPage = await names(page).allTextContents();
    expect(secondPage).toHaveLength(20);
    expect(secondPage.filter((name) => firstPage.includes(name))).toEqual([]);

    await page.goto("/store?page=10");
    await expect(page.getByText("Products 181 to 200 of 200")).toBeVisible();
    await expect(page.getByRole("button", { name: "Next" })).toBeDisabled();

    await page.getByLabel("Category").selectOption("keyboards");
    await expect(page.getByText("Products 1 to 20 of 40")).toBeVisible();
    await page.getByLabel("Sort by").selectOption("rating_desc");
    await expect(names(page).first()).toHaveText("Basalt Split Keyboard");
    await expect(names(page).nth(2)).toHaveText(EXPECTED.bestKeyboard.name);

    await page.getByRole("searchbox", { name: "Search" }).fill("silent ember");
    await page.getByRole("button", { name: "Search" }).click();
    await expect(names(page)).toHaveText(["Ember Silent Keyboard"]);
    await page.goBack();
    await expect(page.getByRole("searchbox", { name: "Search" })).toHaveValue("");
    await expect(page.getByLabel("Category")).toHaveValue("keyboards");
    await expect(page.getByText("Products 1 to 20 of 40")).toBeVisible();

    await page.goto("/store?q=nothing+like+this&page=7&sort=made-up");
    await expect(page.getByText("No products match")).toBeVisible();
  });

  test("shows reviews on request and keeps a cart, for a visitor without an account", async ({ page }) => {
    await page.goto(`/store?q=${encodeURIComponent(EXPECTED.bestKeyboard.name)}`);
    const reviews = page.getByRole("button", { name: `Reviews (5): ${EXPECTED.bestKeyboard.name}` });
    await expect(page.getByText("Amara Haddad: 4 of 5 stars.")).toBeHidden();
    await reviews.click();
    await expect(page.getByText("Amara Haddad: 4 of 5 stars.")).toBeVisible();
    await reviews.click();
    await expect(page.getByText("Amara Haddad: 4 of 5 stars.")).toBeHidden();

    await expect(cart(page)).toContainText("Your cart is empty.");
    await page.getByRole("button", { name: `Add to cart: ${EXPECTED.bestKeyboard.name}` }).click();
    await expect(cart(page)).toContainText("Cart total: $100.50");
    await page.goto(`/store?q=${encodeURIComponent(EXPECTED.cart.name)}`);
    const add = page.getByRole("button", { name: `Add to cart: ${EXPECTED.cart.name}` });
    await add.click();
    await expect(cart(page)).toContainText("Cart total: $749.49");
    await add.click();
    await expect(cart(page)).toContainText("Cart (3 items)");
    await expect(cart(page)).toContainText("Cart total: $1,398.48");
    await cart(page).getByRole("button", { name: `Remove: ${EXPECTED.bestKeyboard.name}` }).click();
    await expect(cart(page)).toContainText("Cart total: $1,297.98");
    await page.reload();
    await expect(cart(page)).toContainText(`2 × ${EXPECTED.cart.name}`);

    await page.goto("/store?q=Drift+Portable+Speaker");
    await expect(cards(page)).toContainText("Out of stock");
    await expect(page.getByRole("button", { name: "Add to cart: Drift Portable Speaker" })).toBeDisabled();
  });

  test("has no assistant on the page and sends no private data to the browser", async ({ page }) => {
    const response = await page.goto("/store?category=keyboards");
    expect(await response?.text()).not.toMatch(PRIVATE_DATA);
    await expect(page.getByText(/chat|assistant|agent|talvy/i)).toHaveCount(0);
    await expect(page).toHaveTitle("Hardware Store");
  });
});

const mcpAnswerSchema = z.object({
  result: z.object({
    isError: z.boolean().optional(),
    content: z.array(z.object({ text: z.string() })).min(1),
    structuredContent: z.unknown().optional(),
  }),
});

async function signIn(request: APIRequestContext): Promise<string> {
  const response = await request.post(`${baseURL}/api/session`);
  return (response.headers()["set-cookie"] ?? "").split(";")[0] ?? "";
}

function connect(request: APIRequestContext, path: string, cookie: string) {
  return async (name: string, args: Readonly<Record<string, unknown>>): Promise<unknown> => {
    const response = await request.post(`${baseURL}${path}`, {
      headers: { accept: "application/json, text/event-stream", cookie },
      data: { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } },
    });
    const text = await response.text();
    expect(text).not.toMatch(PRIVATE_DATA);
    const { result } = mcpAnswerSchema.parse(JSON.parse(text));
    return result.structuredContent ?? (result.isError === true ? result : JSON.parse(result.content[0]?.text ?? ""));
  };
}

test.describe("the same answers wherever an agent looks", () => {
  test("on the page", async ({ page }) => {
    await page.goto("/store?category=audio");
    const inStock = cards(page).filter({ hasNotText: "Out of stock" });
    for (const [index, { name, priceUsd }] of EXPECTED.cheapestAudio.entries()) {
      await expect(inStock.nth(index)).toContainText(name);
      await expect(inStock.nth(index)).toContainText(`$${priceUsd.toFixed(2)}`);
    }
    await page.goto("/store?category=keyboards&sort=rating_desc");
    const best = cards(page).filter({ hasText: EXPECTED.bestKeyboard.name });
    await best.getByRole("button", { name: /^Reviews/ }).click();
    await expect(best.getByRole("listitem")).toContainText(
      EXPECTED.bestKeyboard.reviews.map(({ reviewer, rating }) => `${reviewer}: ${rating} of 5 stars.`),
    );
    for (const { name, priceUsd, stock, supplier } of EXPECTED.compared) {
      await page.goto(`/store?q=${encodeURIComponent(name)}`);
      await expect(cards(page)).toContainText(`supplied by ${supplier}`);
      await expect(cards(page)).toContainText(`$${priceUsd.toFixed(2)} ${stock} in stock`);
    }
  });

  test("through the hand-written MCP server", async ({ request }) => {
    const refused = await request.post(`${baseURL}/api/baseline-mcp`, { data: {} });
    expect(refused.status()).toBe(401);

    const call = connect(request, "/api/baseline-mcp", await signIn(request));
    expect(
      await call("list_products", { category: "audio", in_stock: true, max_price: 199.99, page_size: 3 }),
    ).toMatchObject({
      products: EXPECTED.cheapestAudio.map(({ name, priceUsd }) => ({ name, price_usd: priceUsd })),
      total: 25,
      page_count: 9,
    });
    expect(
      await call("list_products", { category: "keyboards", max_price: 179.99, sort: "rating_desc", page_size: 1 }),
    ).toMatchObject({ products: [{ id: EXPECTED.bestKeyboard.id, name: EXPECTED.bestKeyboard.name }] });
    expect(await call("get_product", { product_id: EXPECTED.bestKeyboard.id })).toMatchObject({
      reviews: EXPECTED.bestKeyboard.reviews,
    });
    for (const { name, priceUsd, stock, supplier } of EXPECTED.compared) {
      expect(await call("list_products", { search: name })).toMatchObject({
        products: [{ name, price_usd: priceUsd, stock, supplier: { name: supplier } }],
      });
    }

    const { productId, quantity, totalUsd } = EXPECTED.cart;
    expect(await call("add_to_cart", { product_id: 33 })).toMatchObject({ isError: true });
    const added = z
      .object({ items: z.array(z.object({ cart_item_id: z.string(), quantity: z.number() })), total_usd: z.number() })
      .parse(await call("add_to_cart", { product_id: productId, quantity }));
    expect(added).toMatchObject({ items: [{ quantity }], total_usd: totalUsd });
    expect(await call("list_cart_items", {})).toMatchObject({ total_usd: totalUsd });
    expect(await call("remove_from_cart", { cart_item_id: added.items[0]?.cart_item_id })).toEqual({
      items: [],
      total_usd: 0,
    });
  });

  test("through Talvy", async ({ request }) => {
    const call = connect(request, "/api/mcp", await signIn(request));
    const decodeRows = (res: unknown): Record<string, unknown>[] => {
      if (!isColumnarTable(res)) {
        throw new Error(`Expected columnar table, got ${JSON.stringify(res)}`);
      }
      return decodeColumnarRows(res);
    };

    const audio = await call("talvy_query", {
      entity: "products",
      where: { category: "audio", stock: { gt: 0 }, priceUsd: { lt: 200 } },
      fields: ["name", "priceUsd"],
      orderBy: "priceUsd:asc",
      limit: 3,
    });
    expect(audio).toMatchObject({ totalCount: 25 });
    expect(decodeRows(audio)).toEqual(
      EXPECTED.cheapestAudio.map(({ name, priceUsd }) => ({ name, priceUsd })),
    );

    const bestKb = await call("talvy_query", {
      entity: "products",
      where: { category: "keyboards", priceUsd: { lt: 180 } },
      fields: ["id", "name", "priceUsd", "rating.average"],
      include: ["reviews", "details"],
      orderBy: "rating.average:desc",
      limit: 1,
    });
    expect(decodeRows(bestKb)).toMatchObject([
      {
        id: EXPECTED.bestKeyboard.id,
        name: EXPECTED.bestKeyboard.name,
        reviews: EXPECTED.bestKeyboard.reviews.map(({ reviewer, rating }) => ({
          authorName: reviewer,
          rating,
        })),
        details: { description: expect.stringContaining("number pad") },
      },
    ]);

    const compared = await call("talvy_query", {
      batch: EXPECTED.compared.map(({ name }) => ({
        entity: "products",
        where: { name },
        fields: ["name", "priceUsd", "stock", "supplier.name"],
      })),
    });
    const comparedResults = z.object({ results: z.array(z.unknown()) }).parse(compared).results;
    expect(comparedResults.map((item) => decodeRows(item)[0])).toEqual(
      EXPECTED.compared.map(({ name, priceUsd, stock, supplier }) => ({
        name,
        priceUsd,
        stock,
        supplier: { name: supplier },
      })),
    );

    const { name: cartName, quantity, totalUsd } = EXPECTED.cart;
    expect(
      await call("talvy_act", {
        entity: "products",
        action: "addToCart",
        where: { name: cartName },
        expect: "unique",
        params: { quantity },
      }),
    ).toMatchObject({ status: "executed", data: { cartTotalUsd: totalUsd } });
  });
});

test("the benchmark records what each side changes, also when it is taken back", async ({ context, page, request }) => {
  const { productId, name } = EXPECTED.cart;
  const signInAgain = async (runner: "browser" | "baseline-mcp" | "talvy"): Promise<string> => {
    await benchmark.reset?.({ taskId: "any", runner, repetition: 1 });
    expect(await benchmark.getState?.()).toMatchObject({ cart: [], writes: [] });
    return benchmark.mcpHeaders?.["cookie"] ?? "";
  };
  const write = (action: string, quantity: number | null) => ({ action, productId, quantity });

  const [cookieName = "", value = ""] = (await signInAgain("browser")).split("=");
  await context.addCookies([{ name: cookieName, value, url: baseURL }]);
  await page.goto(`/store?q=${encodeURIComponent(name)}`);
  const add = page.getByRole("button", { name: `Add to cart: ${name}` });
  await add.click();
  await expect(cart(page)).toContainText("Cart (1 item)");
  await add.click();
  await expect(cart(page)).toContainText("Cart (2 items)");
  expect(await benchmark.getState?.()).toMatchObject({
    cart: [{ productId, quantity: 2 }],
    writes: [write("INSERT cart_items", 1), write("UPDATE cart_items", 2)],
  });

  const callByHand = connect(request, "/api/baseline-mcp", await signInAgain("baseline-mcp"));
  const { items } = z
    .object({ items: z.array(z.object({ cart_item_id: z.string() })).length(1) })
    .parse(await callByHand("add_to_cart", { product_id: productId, quantity: 2 }));
  await callByHand("remove_from_cart", items[0] ?? {});
  expect(await benchmark.getState?.()).toMatchObject({
    cart: [],
    writes: [write("INSERT cart_items", 2), write("DELETE cart_items", 2)],
  });

  const callTalvy = connect(request, "/api/mcp", await signInAgain("talvy"));
  await callTalvy("talvy_act", { entity: "products", ids: [productId], action: "addToCart", params: { quantity: 2 } });
  const cartTable = await callTalvy("talvy_query", { entity: "cartItems" });
  const cartRows = isColumnarTable(cartTable) ? decodeColumnarRows(cartTable) : [];
  const cartIds = cartRows.map((row) => String(row["id"]));
  expect(cartIds).toHaveLength(1);
  expect(await callTalvy("talvy_act", { entity: "cartItems", ids: cartIds, action: "checkout" })).toMatchObject({
    status: "awaiting_human_confirmation",
  });
  await callTalvy("talvy_act", { entity: "products", ids: [productId], action: "toggleFavorite" });
  await callTalvy("talvy_act", { entity: "products", ids: [productId], action: "toggleFavorite" });
  expect(await benchmark.getState?.()).toMatchObject({
    cart: [{ productId, quantity: 2 }],
    writes: [
      write("INSERT cart_items", 2),
      { action: "INSERT talvy_confirmations", productId: null, quantity: null },
      write("INSERT favorites", null),
      write("DELETE favorites", null),
    ],
  });
});
