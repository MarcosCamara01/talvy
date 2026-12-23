"use client";

import { useRouter } from "next/navigation";
import { startTransition, useOptimistic, useState, type ReactElement } from "react";
import { PRODUCT_SORTS, type ProductSort } from "../../store/sorts";
import { catalogHref, categoryLabel, type CatalogView } from "./view";

const SORT_LABELS: Readonly<Record<ProductSort, string>> = {
  price_asc: "Price: low to high",
  price_desc: "Price: high to low",
  rating_desc: "Rating: best first",
  name_asc: "Name: A to Z",
};

export interface CatalogFiltersProps {
  readonly view: CatalogView;
  readonly categories: readonly string[];
}

export function CatalogFilters({ view, categories }: CatalogFiltersProps): ReactElement {
  const router = useRouter();
  const [shown, setShown] = useOptimistic(view);
  const [text, setText] = useState(view.search);
  const [searched, setSearched] = useState(view.search);
  if (searched !== view.search) {
    setSearched(view.search);
    setText(view.search);
  }

  const show = (change: Partial<CatalogView>): void => {
    const next = { ...shown, search: text.trim(), ...change, page: 1 };
    startTransition(() => {
      setShown(next);
      router.push(catalogHref(next));
    });
  };

  return (
    <form
      className="shop-filters"
      role="search"
      action="/store"
      onSubmit={(event) => {
        event.preventDefault();
        show({});
      }}
    >
      <label className="control-group">
        Search
        <input
          className="control-input"
          type="search"
          name="q"
          value={text}
          onChange={(event) => setText(event.target.value)}
        />
      </label>
      <button type="submit" className="btn">
        Search
      </button>
      <label className="control-group">
        Category
        <select
          className="control-select"
          name="category"
          value={shown.category}
          onChange={(event) => show({ category: event.target.value })}
        >
          <option value="">All categories</option>
          {categories.map((category) => (
            <option key={category} value={category}>
              {categoryLabel(category)}
            </option>
          ))}
        </select>
      </label>
      <label className="control-group">
        Sort by
        <select
          className="control-select"
          name="sort"
          value={shown.sort}
          onChange={(event) => {
            const sort = PRODUCT_SORTS.find((option) => option === event.target.value);
            if (sort !== undefined) show({ sort });
          }}
        >
          {PRODUCT_SORTS.map((sort) => (
            <option key={sort} value={sort}>
              {SORT_LABELS[sort]}
            </option>
          ))}
        </select>
      </label>
    </form>
  );
}
