import type { ReactElement } from "react";
import { CopyCommand } from "../ui/CopyCommand";

const OUTPUT = `Detected stack: framework=nextjs, orm=drizzle, schemas=1

Talvy Security Review
=====================

Entity: products
  Exposed columns (7): id, sku, name, category, priceCents, stock, supplierId
  Auto-excluded sensitive columns (1):
    - wholesaleCostCents: Matches sensitive pattern "wholesale"
  TODO (Row-level scope): Verify whether this entity requires tenant/user scoping in scope(ctx, table).

Dry run (6 file(s) planned, nothing written):
  - talvy.config.ts
  - src/talvy/entities.ts
  - src/talvy/runtime.ts
  - src/app/api/talvy/[...talvy]/route.ts
  - src/app/api/mcp/route.ts
  - src/components/talvy/StarterCard.tsx`;

export function Start(): ReactElement {
  return (
    <section id="start" className="start">
      <div className="section">
        <header className="section-head">
          <h2>Start from the schema you already have.</h2>
          <p className="lead">The CLI parses your Drizzle or Prisma schema, leaves sensitive columns out and writes the files. No model involved.</p>
        </header>
        <div className="terminal">
          <CopyCommand command="npx talvy init --dry-run" />
          <pre className="code plain" tabIndex={0} aria-label="Output for the schema behind this page">{OUTPUT}</pre>
        </div>
      </div>
    </section>
  );
}
