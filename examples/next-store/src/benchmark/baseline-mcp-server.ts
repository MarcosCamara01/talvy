import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import type { DrizzleSqliteDb } from "@talvy/drizzle";
import { z } from "zod";
import { addToCart, MAX_QUANTITY, readCart, removeFromCart, type Shopper } from "../store/cart";
import { getProduct, listCategories, listProducts, listReviews, type CatalogProduct } from "../store/catalog";
import { PRODUCT_SORTS } from "../store/sorts";

const toUsd = (cents: number): number => cents / 100;
const toCents = (usd: number | undefined): number | undefined =>
  usd === undefined ? undefined : Math.round(usd * 100);

function reply(body: unknown): CallToolResult {
  return { content: [{ type: "text", text: JSON.stringify(body) }] };
}

function fail(message: string): CallToolResult {
  return { content: [{ type: "text", text: message }], isError: true };
}

function describeProduct(product: CatalogProduct) {
  return {
    id: product.id,
    sku: product.sku,
    name: product.name,
    description: product.description,
    category: product.category,
    price_usd: toUsd(product.priceCents),
    stock: product.stock,
    rating: { average: product.rating.average, review_count: product.rating.reviewCount },
    supplier: product.supplier,
  };
}

async function describeCart(db: DrizzleSqliteDb, shopper: Shopper) {
  const cart = await readCart(db, shopper);
  return {
    items: cart.items.map((item) => ({
      cart_item_id: item.id,
      product_id: item.productId,
      name: item.productName,
      unit_price_usd: toUsd(item.unitPriceCents),
      quantity: item.quantity,
    })),
    total_usd: toUsd(cart.totalCents),
  };
}

/**
 * The storefront as an MCP server written by hand, without Talvy. It is here for `talvy.benchmark.3way.mjs`, so it
 * should be as good as we can make one: the same queries as `/store`, filters, sorting, pages, compact JSON, and
 * reviews only for the product that was asked for.
 */
export async function createBaselineMcpServer(db: DrizzleSqliteDb, shopper: Shopper): Promise<McpServer> {
  const categories = await listCategories(db);
  const server = new McpServer({ name: "hardware-store", version: "1.0.0" });

  server.registerTool(
    "list_products",
    {
      description:
        "Search the product catalog. Returns one page of products with price, stock, average rating and supplier.",
      inputSchema: {
        search: z.string().optional().describe("Words that must appear in the product name"),
        category: z.enum(categories).optional(),
        min_price: z.number().min(0).optional().describe("Lowest price in USD"),
        max_price: z.number().min(0).optional().describe("Highest price in USD"),
        in_stock: z.boolean().optional().describe("Set to true to leave out products that are sold out"),
        sort: z.enum(PRODUCT_SORTS).default("price_asc"),
        page: z.number().int().min(1).default(1),
        page_size: z.number().int().min(1).max(50).default(20),
      },
      annotations: { readOnlyHint: true },
    },
    async (args) => {
      const result = await listProducts(db, {
        search: args.search,
        category: args.category,
        minPriceCents: toCents(args.min_price),
        maxPriceCents: toCents(args.max_price),
        inStock: args.in_stock,
        sort: args.sort,
        page: args.page,
        pageSize: args.page_size,
      });
      return reply({
        products: result.products.map(describeProduct),
        total: result.total,
        page: result.page,
        page_count: result.pageCount,
      });
    },
  );

  server.registerTool(
    "get_product",
    {
      description: "Get one product with all of its customer reviews.",
      inputSchema: { product_id: z.number().int() },
      annotations: { readOnlyHint: true },
    },
    async ({ product_id }) => {
      const product = await getProduct(db, product_id);
      if (product === undefined) {
        return fail(`There is no product with id ${product_id}.`);
      }
      const reviews = await listReviews(db, [product_id]);
      return reply({
        ...describeProduct(product),
        reviews: reviews.map(({ authorName, rating, comment }) => ({ reviewer: authorName, rating, comment })),
      });
    },
  );

  server.registerTool(
    "list_cart_items",
    {
      description: "Show the shopping cart of the signed-in user with its total.",
      inputSchema: {},
      annotations: { readOnlyHint: true },
    },
    async () => reply(await describeCart(db, shopper)),
  );

  server.registerTool(
    "add_to_cart",
    {
      description: "Add a product to the shopping cart. Returns the updated cart with its total.",
      inputSchema: {
        product_id: z.number().int(),
        quantity: z.number().int().min(1).max(MAX_QUANTITY).default(1),
      },
    },
    async ({ product_id, quantity }) => {
      const outcome = await addToCart(db, shopper, product_id, quantity);
      switch (outcome) {
        case "added":
          return reply(await describeCart(db, shopper));
        case "not_found":
          return fail(`There is no product with id ${product_id}.`);
        case "out_of_stock":
          return fail(`Product ${product_id} is out of stock.`);
        default: {
          const _exhaustive: never = outcome;
          return _exhaustive;
        }
      }
    },
  );

  server.registerTool(
    "remove_from_cart",
    {
      description: "Remove an item from the shopping cart. Returns the updated cart with its total.",
      inputSchema: { cart_item_id: z.string() },
    },
    async ({ cart_item_id }) =>
      (await removeFromCart(db, shopper, cart_item_id))
        ? reply(await describeCart(db, shopper))
        : fail(`There is no cart item with id ${cart_item_id}.`),
  );

  return server;
}
