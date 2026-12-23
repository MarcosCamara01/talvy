"use client";

import { isActionAvailable } from "@talvy/client";
import {
  defineEntityView,
  useAgentState,
  useTalvy,
  type EntityViewProps,
} from "@talvy/react";
import { useState, type ChangeEvent, type ReactElement } from "react";
import { z } from "zod";

const reviewRowSchema = z.object({
  id: z.number().int(),
  authorName: z.string(),
  rating: z.number().int(),
  comment: z.string(),
});

type ReviewRow = z.infer<typeof reviewRowSchema>;

const productRowSchema = z.object({
  id: z.number().int(),
  sku: z.string(),
  name: z.string(),
  category: z.string(),
  priceCents: z.number().int(),
  stock: z.number().int(),
  supplier: z.object({
    id: z.number().int(),
    name: z.string(),
    country: z.string(),
    rating: z.number(),
  }),
});

interface ProductRow extends z.infer<typeof productRowSchema> {
  readonly canAddToCart: boolean;
}

const selectedIdsSchema = z.array(z.number().int());

const CATEGORIES = ["keyboards", "audio", "desks", "accessories"] as const;

const SORT_OPTIONS = [
  { value: "priceCents:asc", label: "Price: Low to High" },
  { value: "priceCents:desc", label: "Price: High to Low" },
  { value: "supplier.rating:desc", label: "Supplier Rating: High to Low" },
] as const;

function formatPrice(cents: number): string {
  return `$${(cents / 100).toFixed(2)}`;
}

function readFavoriteIds(
  liveState: Readonly<Record<string, unknown>> | null,
): ReadonlySet<number> {
  if (liveState === null) {
    return new Set();
  }
  const raw = liveState["favoriteProductIds"];
  if (!Array.isArray(raw)) {
    return new Set();
  }
  const ids = raw.filter((item): item is number => typeof item === "number");
  return new Set(ids);
}

function parseProducts(rows: readonly Record<string, unknown>[]): readonly ProductRow[] {
  const parsed: ProductRow[] = [];
  for (const row of rows) {
    const result = productRowSchema.safeParse(row);
    if (result.success) {
      parsed.push({ ...result.data, canAddToCart: isActionAvailable(row, "addToCart") });
    }
  }
  return parsed;
}

export function ProductGridCard({
  card,
  busy,
  error,
  patchQuery,
}: EntityViewProps): ReactElement {
  const { client, actOnEntity, liveState } = useTalvy();
  const [actionBusyId, setActionBusyId] = useState<number | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [expandedReviews, setExpandedReviews] = useState<
    Readonly<Record<number, readonly ReviewRow[]>>
  >({});
  const [reviewsLoadingId, setReviewsLoadingId] = useState<number | null>(null);
  const [selectedIds, setSelectedIds, selection] = useAgentState("products.selected", [], {
    parse: selectedIdsSchema.parse,
  });

  const currentCategory =
    typeof card.query["category"] === "string" ? card.query["category"] : "";
  const currentSort =
    typeof card.query["orderBy"] === "string"
      ? card.query["orderBy"]
      : "priceCents:asc";
  const currentSearch =
    typeof card.query["name_contains"] === "string"
      ? card.query["name_contains"]
      : "";

  const [searchDraft, setSearchDraft] = useState(currentSearch);

  const favoriteIds = readFavoriteIds(liveState);
  const rows = parseProducts(card.rows);

  const handleCategoryChange = (event: ChangeEvent<HTMLSelectElement>): void => {
    setActionError(null);
    void patchQuery({ category: event.target.value }).catch(() => {
      // Card controller surfaces query errors in `error`.
    });
  };

  const handleSortChange = (event: ChangeEvent<HTMLSelectElement>): void => {
    setActionError(null);
    void patchQuery({ orderBy: event.target.value }).catch(() => {
      // Card controller surfaces query errors in `error`.
    });
  };

  const handleSearchChange = (event: ChangeEvent<HTMLInputElement>): void => {
    const nextValue = event.target.value;
    setSearchDraft(nextValue);
    setActionError(null);
    void patchQuery({ name_contains: nextValue }).catch(() => {
      // Card controller surfaces query errors in `error`.
    });
  };

  const handleToggleFavorite = async (productId: number): Promise<void> => {
    setActionBusyId(productId);
    setActionError(null);
    try {
      await actOnEntity({
        entity: "products",
        action: "toggleFavorite",
        ids: [productId],
      });
    } catch (err) {
      setActionError(
        err instanceof Error ? err.message : "Failed to toggle favorite",
      );
    } finally {
      setActionBusyId(null);
    }
  };

  const handleToggleSelected = (productId: number): void => {
    setSelectedIds((ids) =>
      ids.includes(productId) ? ids.filter((id) => id !== productId) : [...ids, productId],
    );
  };

  const handleAddToCart = async (productId: number): Promise<void> => {
    setActionBusyId(productId);
    setActionError(null);
    try {
      const { result } = await actOnEntity({
        entity: "products",
        action: "addToCart",
        ids: [productId],
        params: { quantity: 1 },
      });
      if (result.status === "guard_rejected") {
        setActionError(result.reason);
      }
    } catch (err) {
      setActionError(
        err instanceof Error ? err.message : "Failed to add item to cart",
      );
    } finally {
      setActionBusyId(null);
    }
  };

  const handleToggleReviews = async (productId: number): Promise<void> => {
    if (Object.prototype.hasOwnProperty.call(expandedReviews, productId)) {
      const next = { ...expandedReviews };
      delete next[productId];
      setExpandedReviews(next);
      return;
    }

    setReviewsLoadingId(productId);
    setActionError(null);
    try {
      const expanded = await client.expand({
        entity: "products",
        ids: [productId],
        relations: ["reviews"],
        limitPerParent: 5,
      });
      const item = expanded.items.find((entry) => entry.id === productId);
      const rawReviews = item?.data["reviews"];
      const parsedReviews: ReviewRow[] = [];
      if (Array.isArray(rawReviews)) {
        for (const candidate of rawReviews) {
          const parsed = reviewRowSchema.safeParse(candidate);
          if (parsed.success) {
            parsedReviews.push(parsed.data);
          }
        }
      }
      setExpandedReviews((prev) => ({
        ...prev,
        [productId]: parsedReviews,
      }));
    } catch (err) {
      setActionError(
        err instanceof Error ? err.message : "Failed to load product reviews",
      );
    } finally {
      setReviewsLoadingId(null);
    }
  };

  return (
    <section className="entity-card" data-testid="product-grid-card">
      <header className="entity-card-header">
        <h3 className="entity-card-title">Product Catalog</h3>
        <div className="entity-card-meta">
          <span data-testid="products-count">
            {rows.length} {rows.length === 1 ? "product" : "products"}
          </span>
          {busy ? <span>Updating...</span> : null}
        </div>
      </header>

      <div className="controls-bar">
        <label className="control-group">
          <span>Category</span>
          <select
            className="control-select"
            data-testid="products-category-select"
            value={currentCategory}
            onChange={handleCategoryChange}
            disabled={busy}
          >
            <option value="">All categories</option>
            {CATEGORIES.map((category) => (
              <option key={category} value={category}>
                {category}
              </option>
            ))}
          </select>
        </label>

        <label className="control-group">
          <span>Sort</span>
          <select
            className="control-select"
            data-testid="products-sort-select"
            value={currentSort}
            onChange={handleSortChange}
            disabled={busy}
          >
            {SORT_OPTIONS.map((option) => (
              <option key={option.value} value={option.value}>
                {option.label}
              </option>
            ))}
          </select>
        </label>

        <label className="control-group">
          <span>Search</span>
          <input
            type="search"
            className="control-input"
            data-testid="products-search-input"
            placeholder="Filter by product name..."
            value={searchDraft}
            onChange={handleSearchChange}
          />
        </label>

        <div className="selection-summary">
          <span data-testid="products-selected-count">{selectedIds.length} selected</span>
          <button
            type="button"
            className="btn btn-sm"
            aria-label="Clear selection"
            disabled={selectedIds.length === 0}
            onClick={() => {
              setSelectedIds([]);
            }}
          >
            Clear
          </button>
        </div>
      </div>

      {error !== null ? (
        <div className="banner banner-danger" role="alert">
          {error}
        </div>
      ) : null}

      {actionError !== null ? (
        <div className="banner banner-danger" role="alert">
          {actionError}
        </div>
      ) : null}

      {selection.error !== null ? (
        <div className="banner banner-danger" role="alert">
          Your selection was not saved. {selection.error}
        </div>
      ) : null}

      {rows.length === 0 ? (
        <p className="empty-state" data-testid="products-empty">
          No products match the current filters.
        </p>
      ) : (
        <div className="product-list">
          {rows.map((row) => {
            const isFavorited = favoriteIds.has(row.id);
            const rowBusy = busy || actionBusyId === row.id;
            const reviewsOpen = Object.prototype.hasOwnProperty.call(
              expandedReviews,
              row.id,
            );
            const rowReviews = expandedReviews[row.id];
            const reviewsLoading = reviewsLoadingId === row.id;

            return (
              <div
                key={row.id}
                className="product-row"
                data-testid={`product-row-${row.id}`}
                style={{ flexWrap: "wrap" }}
              >
                <div className="product-main">
                  <div className="product-name-line">
                    <label className="product-select">
                      <input
                        type="checkbox"
                        aria-label={`Select ${row.name}`}
                        checked={selectedIds.includes(row.id)}
                        disabled={selection.isLoading}
                        onChange={() => {
                          handleToggleSelected(row.id);
                        }}
                      />
                      <span className="product-name">{row.name}</span>
                    </label>
                    <span className="badge">{row.category}</span>
                  </div>
                  <div className="product-sub">
                    SKU {row.sku} · {row.supplier.name} ({row.supplier.country}, ★{" "}
                    {row.supplier.rating.toFixed(1)})
                  </div>
                </div>

                <div className="product-pricing">
                  <span className="product-price">{formatPrice(row.priceCents)}</span>
                  <span className="product-stock">{row.stock} in stock</span>
                </div>

                <div className="product-actions">
                  <button
                    type="button"
                    className="btn btn-sm"
                    data-testid={`reviews-btn-${row.id}`}
                    aria-label={`Reviews for ${row.name}`}
                    aria-expanded={reviewsOpen}
                    disabled={busy || reviewsLoading}
                    onClick={() => {
                      void handleToggleReviews(row.id);
                    }}
                  >
                    {reviewsLoading
                      ? "Loading..."
                      : reviewsOpen
                        ? "Hide reviews"
                        : "Reviews"}
                  </button>
                  <button
                    type="button"
                    className="btn btn-sm btn-favorite"
                    data-testid={`favorite-btn-${row.id}`}
                    aria-label={`Favorite ${row.name}`}
                    data-favorited={isFavorited ? "true" : "false"}
                    disabled={rowBusy}
                    onClick={() => {
                      void handleToggleFavorite(row.id);
                    }}
                  >
                    {isFavorited ? "Favorited" : "Favorite"}
                  </button>
                  <button
                    type="button"
                    className="btn btn-sm btn-primary"
                    data-testid={`add-to-cart-btn-${row.id}`}
                    aria-label={`Add ${row.name} to cart`}
                    disabled={rowBusy || !row.canAddToCart}
                    onClick={() => {
                      void handleAddToCart(row.id);
                    }}
                  >
                    {row.canAddToCart ? "Add to cart" : "Out of stock"}
                  </button>
                </div>

                {reviewsOpen && rowReviews !== undefined ? (
                  <div
                    data-testid={`reviews-panel-${row.id}`}
                    style={{
                      width: "100%",
                      marginTop: 8,
                      paddingTop: 8,
                      borderTop: "1px solid rgba(148, 163, 184, 0.25)",
                      fontSize: "0.85rem",
                    }}
                  >
                    <strong>Customer Reviews ({rowReviews.length})</strong>
                    {rowReviews.length === 0 ? (
                      <p style={{ margin: "4px 0 0" }}>No reviews yet.</p>
                    ) : (
                      <ul style={{ margin: "6px 0 0", paddingLeft: 18 }}>
                        {rowReviews.map((review) => (
                          <li key={review.id} style={{ marginBottom: 4 }}>
                            <strong>{review.authorName}</strong> ({review.rating}/5 stars):{" "}
                            {review.comment}
                          </li>
                        ))}
                      </ul>
                    )}
                  </div>
                ) : null}
              </div>
            );
          })}
        </div>
      )}
    </section>
  );
}

export const productView = defineEntityView("products", ProductGridCard);
