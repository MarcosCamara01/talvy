"use client";

import { useState, type ReactElement } from "react";
import { CopyCommand } from "../ui/CopyCommand";
import { longest } from "../ui/format";

const AUDIT_OUTPUT = `Talvy audit: site-demo
======================
Next.js app with 1 table, 1 Talvy entity and 2 API routes

What the audit saw
                Found  Judged
Tables              1       1
Talvy entities      1       1
API routes          2       2

Agent Readiness Score: 100 of 100
[ok] Expose lists leave private columns out: 1 of 1
     wholesaleCostCents excluded by explicit expose allowlist
[ok] Queries use parameterized SQL projections: 1 of 1

Exit code 0`;

const OUTPUT = `Found 1 table(s) in src/demo/schema.ts

Security review
===============

products
  Agents can read: id, sku, name, category, priceCents, stock, supplierId
  Left out (1):
    wholesaleCostCents: matches the sensitive pattern "wholesale"
  No owner found. Reads return no rows until you define a scope.

Dry run (24 file(s) planned, nothing written):
  - src/talvy/entities.ts
  - src/talvy/runtime.ts
  - src/talvy/context.ts
  - src/talvy/mcp-context.ts
  - src/talvy/discovery.ts
  - src/talvy/browser.tsx
  - src/app/llms.txt/route.ts
  - src/app/.well-known/mcp/server-card.json/route.ts
  - src/app/api/talvy/[...talvy]/route.ts
  - src/app/.well-known/talvy.json/route.ts
  - src/app/api/mcp/route.ts
  - src/app/approvals/[id]/page.tsx
  - src/components/talvy/StarterCard.tsx
  - .agents/skills/talvy/SKILL.md`;

const STEPS = [
  {
    id: "audit",
    label: "1. Audit first",
    command: "npx @talvy/cli audit --fail-under 80",
    ariaLabel: "Output of npx @talvy/cli audit on the schema behind this page",
    output: AUDIT_OUTPUT,
  },
  {
    id: "init",
    label: "2. Scaffold safely",
    command: "npx @talvy/cli init --dry-run",
    ariaLabel: "Output for the schema behind this page",
    output: OUTPUT,
  },
] as const;

const LONGEST_COMMAND = longest(STEPS.map((step) => step.command));

export function Start(): ReactElement {
  const [index, setIndex] = useState(0);

  return (
    <section id="start" className="start">
      <div className="section">
        <header className="section-head">
          <h2>Start with one command.</h2>
          <p className="lead">
            Run <code>npx @talvy/cli audit</code> first to see what an agent could read or break today. When you are ready, <code>npx @talvy/cli init --dry-run</code> scaffolds scoped entities from your Drizzle or Prisma schema without touching your database.
          </p>
          <div className="row" role="group" aria-label="Start commands">
            {STEPS.map((step, i) => (
              <button
                key={step.id}
                type="button"
                className="chip start-chip"
                aria-pressed={i === index}
                onClick={() => setIndex(i)}
              >
                {step.label}
              </button>
            ))}
          </div>
        </header>
        <div className="terminal">
          {index === 0 ? (
            <CopyCommand command="npx @talvy/cli audit --fail-under 80" longest={LONGEST_COMMAND} />
          ) : (
            <CopyCommand command="npx @talvy/cli init --dry-run" longest={LONGEST_COMMAND} />
          )}
          <div className="start-stack">
            {STEPS.map((step, i) => (
              <pre
                key={step.id}
                className="code plain"
                tabIndex={i === index ? 0 : -1}
                aria-label={step.ariaLabel}
                data-active={i === index}
                inert={i !== index}
              >
                {step.output}
              </pre>
            ))}
          </div>
        </div>
      </div>
    </section>
  );
}
