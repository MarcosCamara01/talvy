import type { Metadata } from "next";
import Link from "next/link";
import type { ReactElement } from "react";
import { z } from "zod";
import { getStoreDb } from "../../db/client";
import { readCart, type Cart } from "../../store/cart";
import {
  listCategories,
  listProducts,
  listReviews,
  type CatalogProduct,
  type ProductReview,
} from "../../store/catalog";
import { readShopper } from "../../store/session";
import { PRODUCT_SORTS } from "../../store/sorts";
import { addOne, removeItem } from "./actions";
import { CatalogFilters } from "./CatalogFilters";
import { ReviewsToggle } from "./ReviewsToggle";
import { catalogHref, categoryLabel, type CatalogView } from "./view";

export const metadata: Metadata = {
  title: "Hardware Store",
  description: "Audio, keyboards, displays, storage and accessories for your desk.",
};

const PAGE_SIZE = 20;

const addressSchema = z.object({
  q: z.string().trim().catch(""),
  category: z.string().catch(""),
  sort: z.enum(PRODUCT_SORTS).catch("price_asc"),
  page: z.coerce.number().int().min(1).catch(1),
});

const usd = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" });

function formatPrice(cents: number): string {
  return usd.format(cents / 100);
}

function CartSummary({ cart }: { readonly cart: Cart }): ReactElement {
  const count = cart.items.reduce((sum, item) => sum + item.quantity, 0);
  return (
    <section className="entity-card shop-cart" aria-labelledby="cart-title" aria-live="polite">
      <h2 id="cart-title" className="entity-card-title">
        Cart ({count} {count === 1 ? "item" : "items"})
      </h2>
      {cart.items.length === 0 ? (
        <p className="product-sub">Your cart is empty.</p>
      ) : (
        <>
          <ul className="shop-cart-items">
            {cart.items.map((item) => (
              <li key={item.id}>
                <span>
                  {item.quantity} × {item.productName}
                </span>
                <span className="product-price">{formatPrice(item.unitPriceCents * item.quantity)}</span>
                <form action={removeItem.bind(null, item.id)}>
                  <button type="submit" className="btn btn-sm" aria-label={`Remove: ${item.productName}`}>
                    Remove
                  </button>
                </form>
              </li>
            ))}
          </ul>
          <p className="shop-cart-total">Cart total: {formatPrice(cart.totalCents)}</p>
        </>
      )}
    </section>
  );
}

function ProductCard({
  product,
  reviews,
}: {
  readonly product: CatalogProduct;
  readonly reviews: readonly ProductReview[];
}): ReactElement {
  const { average, reviewCount } = product.rating;
  return (
    <li className="entity-card shop-product">
      <h3 className="product-name">{product.name}</h3>
      <p className="product-sub">
        {categoryLabel(product.category)}, supplied by {product.supplier.name}
      </p>
      <p className="product-sub">{average === null ? "Not rated yet" : `Rated ${average} of 5`}</p>
      <p>
        <span className="product-price">{formatPrice(product.priceCents)}</span>{" "}
        <span className="product-stock">{product.stock === 0 ? "Out of stock" : `${product.stock} in stock`}</span>
      </p>
      <div className="shop-product-actions">
        <form action={addOne.bind(null, product.id)}>
          <button
            type="submit"
            className="btn btn-primary btn-sm"
            disabled={product.stock === 0}
            aria-label={`Add to cart: ${product.name}`}
          >
            Add to cart
          </button>
        </form>
        <ReviewsToggle productName={product.name} count={reviewCount}>
          {product.description !== null && <p>{product.description}</p>}
          {reviews.length === 0 && <p>No reviews yet.</p>}
          <ul>
            {reviews.map((review) => (
              <li key={review.id}>
                <strong>{review.authorName}</strong>: {review.rating} of 5 stars. {review.comment}
              </li>
            ))}
          </ul>
        </ReviewsToggle>
      </div>
    </li>
  );
}

function Pagination({ view, pageCount }: { readonly view: CatalogView; readonly pageCount: number }): ReactElement {
  return (
    <nav className="shop-pagination" aria-label="Pages">
      {view.page > 1 ? (
        <Link className="btn" href={catalogHref({ ...view, page: view.page - 1 })}>
          Previous
        </Link>
      ) : (
        <button type="button" className="btn" disabled>
          Previous
        </button>
      )}
      <span>
        Page {view.page} of {pageCount}
      </span>
      {view.page < pageCount ? (
        <Link className="btn" href={catalogHref({ ...view, page: view.page + 1 })}>
          Next
        </Link>
      ) : (
        <button type="button" className="btn" disabled>
          Next
        </button>
      )}
    </nav>
  );
}

export interface StorePageProps {
  readonly searchParams: Promise<Readonly<Record<string, string | readonly string[] | undefined>>>;
}

export default async function StorePage({ searchParams }: StorePageProps): Promise<ReactElement> {
  const address = addressSchema.parse(await searchParams);
  const { db } = await getStoreDb();
  const [shopper, categories, result] = await Promise.all([
    readShopper(),
    listCategories(db),
    listProducts(db, {
      search: address.q,
      category: address.category === "" ? undefined : address.category,
      sort: address.sort,
      page: address.page,
      pageSize: PAGE_SIZE,
    }),
  ]);
  const [cart, reviews] = await Promise.all([
    shopper === null ? { items: [], totalCents: 0 } : readCart(db, shopper),
    listReviews(db, result.products.map((product) => product.id)),
  ]);
  const view: CatalogView = {
    search: address.q,
    category: address.category,
    sort: address.sort,
    page: result.page,
  };
  const firstShown = (result.page - 1) * PAGE_SIZE + 1;

  return (
    <div className="store-page">
      <header className="store-header shop-header">
        <div className="store-header-inner">
          <h1 className="store-title">Hardware Store</h1>
          <CatalogFilters view={view} categories={categories} />
        </div>
      </header>
      <main className="store-main shop-main">
        <CartSummary cart={cart} />
        <section className="shop-results" aria-labelledby="products-title">
          <h2 id="products-title" className="entity-card-title">
            {result.total === 0
              ? "No products match"
              : `Products ${firstShown} to ${firstShown + result.products.length - 1} of ${result.total}`}
          </h2>
          <ul className="shop-grid">
            {result.products.map((product) => (
              <ProductCard
                key={product.id}
                product={product}
                reviews={reviews.filter((review) => review.productId === product.id)}
              />
            ))}
          </ul>
          <Pagination view={view} pageCount={result.pageCount} />
        </section>
      </main>
    </div>
  );
}
