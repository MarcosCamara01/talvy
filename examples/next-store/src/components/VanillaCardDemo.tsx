"use client";

import {
  TalvyCardElement,
  defineTalvyCardElement,
  registerTalvyView,
  type TalvyCardViewProps,
} from "@talvy/client";
import { useTalvy } from "@talvy/react";
import { useEffect, useRef, type ReactElement } from "react";
import { z } from "zod";

const vanillaProductSchema = z.object({
  id: z.number().int(),
  sku: z.string(),
  name: z.string(),
  category: z.string(),
  priceCents: z.number().int(),
  stock: z.number().int(),
  supplier: z.object({
    name: z.string(),
    rating: z.number(),
  }),
});

const FILTER_CATEGORIES = [
  { value: "", label: "All" },
  { value: "keyboards", label: "Keyboards" },
  { value: "audio", label: "Audio" },
  { value: "desks", label: "Desks" },
  { value: "accessories", label: "Accessories" },
] as const;

function renderVanillaProductsView(
  container: HTMLElement | ShadowRoot,
  props: TalvyCardViewProps,
): () => void {
  const doc = container.ownerDocument;
  const cleanups: Array<() => void> = [];

  const wrapper = doc.createElement("section");
  wrapper.className = "talvy-card";
  wrapper.setAttribute("data-testid", "vanilla-products-view");

  const header = doc.createElement("header");
  header.className = "talvy-header";

  const title = doc.createElement("h3");
  title.className = "talvy-title";
  title.textContent = "Products (<talvy-card> Web Component)";
  header.appendChild(title);

  const meta = doc.createElement("div");
  meta.className = "talvy-meta";
  const countSpan = doc.createElement("span");
  countSpan.setAttribute("data-testid", "vanilla-products-count");
  countSpan.textContent = `${props.card.count} items`;
  meta.appendChild(countSpan);
  if (props.busy) {
    const busySpan = doc.createElement("span");
    busySpan.className = "talvy-busy";
    busySpan.textContent = "Loading...";
    meta.appendChild(busySpan);
  }
  header.appendChild(meta);
  wrapper.appendChild(header);

  const activeCategory =
    typeof props.card.query["category"] === "string"
      ? props.card.query["category"]
      : "";

  const filterBar = doc.createElement("div");
  filterBar.style.display = "flex";
  filterBar.style.flexWrap = "wrap";
  filterBar.style.gap = "8px";
  filterBar.style.padding = "10px 16px";
  filterBar.style.borderBottom = "1px solid #e5e7eb";

  for (const item of FILTER_CATEGORIES) {
    const button = doc.createElement("button");
    button.type = "button";
    button.textContent = item.label;
    button.disabled = props.busy;
    button.setAttribute(
      "data-testid",
      `vanilla-filter-${item.value === "" ? "all" : item.value}`,
    );
    const isActive = activeCategory === item.value;
    button.style.padding = "5px 10px";
    button.style.borderRadius = "6px";
    button.style.border = isActive ? "1px solid #111827" : "1px solid #d1d5db";
    button.style.background = isActive ? "#111827" : "#ffffff";
    button.style.color = isActive ? "#ffffff" : "#111827";
    button.style.fontSize = "12px";
    button.style.fontWeight = "600";
    button.style.cursor = "pointer";

    const handleClick = (): void => {
      void props.patchQuery({ category: item.value }).catch(() => {
        // Card controller surfaces errors on the next snapshot.
      });
    };
    button.addEventListener("click", handleClick);
    cleanups.push(() => {
      button.removeEventListener("click", handleClick);
    });
    filterBar.appendChild(button);
  }
  wrapper.appendChild(filterBar);

  if (props.error !== null) {
    const errorEl = doc.createElement("div");
    errorEl.className = "talvy-error";
    errorEl.textContent = props.error;
    wrapper.appendChild(errorEl);
  }

  const parsedRows = props.card.rows
    .map((row) => vanillaProductSchema.safeParse(row))
    .filter((res) => res.success)
    .map((res) => res.data);

  if (parsedRows.length === 0) {
    const empty = doc.createElement("p");
    empty.className = "talvy-empty";
    empty.textContent = "No products found.";
    wrapper.appendChild(empty);
  } else {
    const tableWrap = doc.createElement("div");
    tableWrap.className = "talvy-table-wrap";
    const table = doc.createElement("table");
    table.className = "talvy-table";

    const thead = doc.createElement("thead");
    const headRow = doc.createElement("tr");
    for (const label of ["Product", "SKU", "Category", "Price", "Stock", "Supplier"]) {
      const th = doc.createElement("th");
      th.textContent = label;
      headRow.appendChild(th);
    }
    thead.appendChild(headRow);
    table.appendChild(thead);

    const tbody = doc.createElement("tbody");
    for (const row of parsedRows) {
      const tr = doc.createElement("tr");
      const cells = [
        row.name,
        row.sku,
        row.category,
        `$${(row.priceCents / 100).toFixed(2)}`,
        String(row.stock),
        `${row.supplier.name} (★ ${row.supplier.rating.toFixed(1)})`,
      ];
      for (const value of cells) {
        const td = doc.createElement("td");
        td.textContent = value;
        tr.appendChild(td);
      }
      tbody.appendChild(tr);
    }
    table.appendChild(tbody);
    tableWrap.appendChild(table);
    wrapper.appendChild(tableWrap);
  }

  container.appendChild(wrapper);

  return () => {
    for (const cleanup of cleanups) {
      cleanup();
    }
  };
}

export function VanillaCardDemo(): ReactElement {
  const { client } = useTalvy();
  const hostRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    const host = hostRef.current;
    if (host === null || TalvyCardElement === undefined) {
      return;
    }

    defineTalvyCardElement();
    const unregisterView = registerTalvyView("products", renderVanillaProductsView);

    const element = host.ownerDocument.createElement("talvy-card");
    if (!(element instanceof TalvyCardElement)) {
      unregisterView();
      return;
    }

    element.setAttribute("data-testid", "vanilla-talvy-card");
    element.client = client;
    element.setAttribute("entity", "products");
    host.replaceChildren(element);

    return () => {
      if (element.parentNode === host) {
        host.removeChild(element);
      }
      unregisterView();
    };
  }, [client]);

  return (
    <section className="vanilla-panel" data-testid="vanilla-card-demo">
      <p className="vanilla-panel-desc">
        This tab mounts a raw framework-agnostic <code>&lt;talvy-card&gt;</code>{" "}
        Web Component connected to the shared <code>TalvyClient</code>. Clicking
        category filters runs directly against <code>/api/talvy/query</code> at
        zero LLM inferences and updates the same Telemetry HUD.
      </p>
      <div ref={hostRef} data-testid="vanilla-card-host" />
    </section>
  );
}
