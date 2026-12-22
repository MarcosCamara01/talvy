import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type { ReactElement } from "react";
import { createCatalogDemo } from "../demo/runtime";
import { Code } from "../ui/Code";
import { breakSql } from "../ui/format";
import { Tabs } from "../ui/Tabs";

const source = (file: string): Promise<string> => readFile(join(process.cwd(), "src", file), "utf8").then((text) => text.trim());

export async function Define(): Promise<ReactElement> {
  const [entity, card, aiSdk, mcp, demo] = await Promise.all([
    source("demo/entity.ts"),
    source("snippets/card.tsx"),
    source("snippets/ai-sdk.ts"),
    source("snippets/mcp.ts"),
    createCatalogDemo(),
  ]);
  await demo.runtime.query(demo.ctx, "products", { category: "audio" }, { recordUiEvent: false });
  return (
    <section id="define" className="section">
      <header className="section-head">
        <h2>Define it once.</h2>
        <p className="lead">An entity is a Drizzle table, a schema and a list of columns you agree to expose. This one runs the table further down.</p>
      </header>
      <div className="split">
        <figure className="panel">
          <figcaption className="label">entity.ts</figcaption>
          <Code code={entity} label="Entity definition" />
        </figure>
        <Tabs
          label="What the entity gives you"
          tabs={[
            { id: "sql", title: "SQL", note: "One parameterized query. This is what SQLite received for the audio products.", body: <Code code={breakSql(demo.sql[0] ?? "")} label="Generated SQL" /> },
            { id: "card", title: "React card", note: "Filters, sorts and runs actions without the model. The same card ships as a <talvy-card> element for Astro, Vue and plain HTML.", body: <Code code={card} label="React card" /> },
            { id: "ai", title: "AI SDK", note: "Typed tools for every entity in the runtime.", body: <Code code={aiSdk} label="AI SDK tools" /> },
            { id: "mcp", title: "MCP server", note: "The same tools for any MCP client, over HTTP or stdio.", body: <Code code={mcp} label="MCP route" /> },
          ]}
        />
      </div>
    </section>
  );
}
