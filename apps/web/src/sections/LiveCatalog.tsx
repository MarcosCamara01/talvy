"use client";

import type { CardDescriptor } from "@talvy/core/client";
import { defineEntityView, TalvyCard, TalvyProvider, useTalvy, type EntityViewProps } from "@talvy/react";
import type { ReactElement } from "react";
import { z } from "zod";
import { count, dollars } from "../ui/format";
import { Sql } from "../ui/Sql";

const CATEGORIES = ["audio", "keyboards", "desks", "accessories"] as const;
const COLUMNS = [
  { field: "name", title: "Product" },
  { field: "category", title: "Category" },
  { field: "priceCents", title: "Price" },
  { field: "stock", title: "Stock" },
] as const;

const rowsSchema = z.array(z.object({ id: z.number(), sku: z.string(), name: z.string(), category: z.string(), priceCents: z.number(), stock: z.number() }));

function CatalogTable({ card, busy, error, patchQuery }: EntityViewProps): ReactElement {
  const rows = rowsSchema.parse(card.rows);
  const category = card.query["category"] ?? "";
  const [sortField, direction] = String(card.query["orderBy"] ?? "").split(":");
  // The card controller keeps the message and hands it back as `error`.
  const patch = (change: Record<string, unknown>): void => void patchQuery(change).catch(() => undefined);
  return (
    <div className="catalog" aria-busy={busy}>
      <div className="row catalog-filters" role="group" aria-label="Category">
        {["", ...CATEGORIES].map((value) => (
          <button key={value} type="button" className="chip" aria-pressed={category === value} onClick={() => patch({ category: value })}>
            {value || "all"}
          </button>
        ))}
      </div>
      {error ? <p className="notice" role="alert">{error}</p> : null}
      <div className="scroll-x">
        <table>
          <thead>
            <tr>
              {COLUMNS.map(({ field, title }) => {
                const sorted = sortField === field;
                const next = sorted && direction === "asc" ? "desc" : "asc";
                return (
                  <th key={field} aria-sort={sorted ? (direction === "asc" ? "ascending" : "descending") : "none"}>
                    <button type="button" onClick={() => patch({ orderBy: `${field}:${next}` })}>
                      {title}
                      <span aria-hidden="true">{sorted ? (direction === "asc" ? "↑" : "↓") : ""}</span>
                    </button>
                  </th>
                );
              })}
            </tr>
          </thead>
          <tbody>
            {rows.map((row) => (
              <tr key={row.id}>
                <td>{row.name}<span className="sku">{row.sku}</span></td>
                <td>{row.category}</td>
                <td>{dollars(row.priceCents)}</td>
                <td>{row.stock}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}

const views = [defineEntityView("products", CatalogTable)];
const sqlStateSchema = z.object({ sql: z.array(z.string()).min(1) });

interface Queries {
  readonly firstQuery: string;
  readonly longestQuery: string;
}

function Meter({ firstQuery, longestQuery }: Queries): ReactElement {
  const { telemetry, liveState } = useTalvy();
  const live = sqlStateSchema.safeParse(liveState);
  return (
    <aside className="meter">
      <dl>
        <div><dt className="label">model calls</dt><dd>{count(telemetry.llmInferences)}</dd></div>
        <div><dt className="label">SQL queries from your clicks</dt><dd>{count(telemetry.sqlQueries)}</dd></div>
      </dl>
      <div className="meter-sql">
        <p className="label">Last query</p>
        <Sql sql={live.success ? (live.data.sql.at(-1) ?? firstQuery) : firstQuery} longest={longestQuery} label="Last query" />
      </div>
    </aside>
  );
}

export function LiveCatalog({ card, ...queries }: { card: CardDescriptor } & Queries): ReactElement {
  return (
    <TalvyProvider views={views}>
      <div className="panel live">
        <TalvyCard card={card} />
        <Meter {...queries} />
      </div>
    </TalvyProvider>
  );
}
