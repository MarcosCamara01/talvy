import type { ReactElement } from "react";
import { createCatalogDemo } from "../demo/runtime";
import { LiveCatalog } from "./LiveCatalog";

export async function Click(): Promise<ReactElement> {
  const demo = await createCatalogDemo();
  const { card } = await demo.runtime.query(demo.ctx, "products", {}, { recordUiEvent: false });
  await demo.runtime.query(demo.ctx, "products", { category: "accessories", orderBy: "priceCents:desc" }, { recordUiEvent: false });
  const [firstQuery = "", longestQuery = ""] = demo.sql;
  return (
    <section id="click" className="section">
      <header className="section-head">
        <h2>Click all you want. The model stays asleep.</h2>
        <p className="lead">Once an agent has shown a card, people filter and sort it themselves. This table is a real Talvy card on a real SQLite table.</p>
      </header>
      <LiveCatalog card={JSON.parse(JSON.stringify(card))} firstQuery={firstQuery} longestQuery={longestQuery} />
    </section>
  );
}
