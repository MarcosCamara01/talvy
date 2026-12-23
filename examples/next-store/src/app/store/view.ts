import type { ProductSort } from "../../store/sorts";

/** What the address of the page says to show. */
export interface CatalogView {
  readonly search: string;
  readonly category: string;
  readonly sort: ProductSort;
  readonly page: number;
}

export function categoryLabel(category: string): string {
  return category.charAt(0).toUpperCase() + category.slice(1);
}

export function catalogHref({ search, category, sort, page }: CatalogView): string {
  const params = new URLSearchParams();
  if (search !== "") params.set("q", search);
  if (category !== "") params.set("category", category);
  if (sort !== "price_asc") params.set("sort", sort);
  if (page > 1) params.set("page", String(page));
  return params.size > 0 ? `/store?${params}` : "/store";
}
