import type { ReactElement } from "react";
import { CopyCommand } from "../ui/CopyCommand";

const OUTPUT = `Found 1 table(s) in src/demo/schema.ts

Security review
===============

products
  Agents can read: id, sku, name, category, priceCents, stock, supplierId
  Left out (1):
    wholesaleCostCents: matches the sensitive pattern "wholesale"
  Every signed-in caller can read all rows.

Dry run (19 file(s) planned, nothing written):
  - src/demo/talvy-schema.ts
  - src/talvy/entities.ts
  - src/talvy/runtime.ts
  - src/talvy/context.ts
  - src/talvy/mcp-context.ts
  - src/app/api/talvy/[...talvy]/route.ts
  - src/app/.well-known/talvy.json/route.ts
  - src/app/api/mcp/route.ts
  - src/app/approvals/[id]/page.tsx
  - src/components/talvy/StarterCard.tsx
  - .agents/skills/talvy/SKILL.md`;

export function Start(): ReactElement {
  return (
    <section id="start" className="start">
      <div className="section">
        <header className="section-head">
          <h2>Start from the schema you already have.</h2>
          <p className="lead">The CLI parses your Drizzle or Prisma schema, leaves sensitive columns out and writes the files. No model involved.</p>
        </header>
        <div className="terminal">
          <CopyCommand command="npx @talvy/cli init --dry-run" />
          <pre className="code plain" tabIndex={0} aria-label="Output for the schema behind this page">{OUTPUT}</pre>
        </div>
      </div>
    </section>
  );
}
