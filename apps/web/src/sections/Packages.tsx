"use client";

import { useState, type ReactElement } from "react";
import { CopyCommand } from "../ui/CopyCommand";
import { longest } from "../ui/format";

const PACKAGES = [
  { name: "core", does: "Entities, tool contracts, confirmations and session memory", needs: "zod" },
  { name: "drizzle", does: "Compiles selections to parameterized SQL and runs them in transactions", needs: "core" },
  { name: "prisma", does: "Runs selections and actions through your own Prisma client", needs: "core" },
  { name: "client", does: "Fetches cards without the model, and ships the <talvy-card> element", needs: "core" },
  { name: "react", does: "Provider, card and hooks for React 19", needs: "client, core" },
  { name: "next", does: "App Router handler with server-side auth", needs: "client, core" },
  { name: "ai-sdk", does: "Tools, prompt building and result checks for the Vercel AI SDK", needs: "core, react" },
  { name: "mcp", does: "MCP server over HTTP and stdio", needs: "core" },
  { name: "cli", does: "Scaffolds apps and static sites, audits any site and installs the agent skill", needs: "core, mcp, benchmark" },
  { name: "benchmark", does: "Runs your tasks through a browser and through Talvy, side by side", needs: "ai, MCP SDK" },
] as const;

type PackageName = (typeof PACKAGES)[number]["name"];

const STACKS: readonly { readonly title: string; readonly install: readonly PackageName[]; readonly pulls: readonly PackageName[] }[] = [
  { title: "Next.js", install: ["core", "drizzle", "next", "react"], pulls: ["client"] },
  { title: "Next.js with AI SDK", install: ["core", "drizzle", "next", "ai-sdk"], pulls: ["client", "react"] },
  { title: "Astro, Vue or HTML", install: ["core", "drizzle", "client"], pulls: [] },
  { title: "MCP only", install: ["core", "drizzle", "mcp"], pulls: [] },
];

const install = (stack: (typeof STACKS)[number]): string => `pnpm add ${stack.install.map((name) => `@talvy/${name}`).join(" ")}`;
const LONGEST = longest(STACKS.map(install));

export function Packages(): ReactElement {
  const [index, setIndex] = useState(0);
  const stack = STACKS[index] as (typeof STACKS)[number];
  return (
    <section id="packages" className="section">
      <header className="section-head">
        <h2>Ten packages. Take the ones you need.</h2>
        <p className="lead">The core depends on zod and nothing else. <code>talvy</code> bundles the runtime libraries and CLI in one install.</p>
      </header>
      <div className="row stack-picker" role="group" aria-label="Your stack">
        {STACKS.map((s, i) => (
          <button key={s.title} type="button" className="chip" aria-pressed={i === index} onClick={() => setIndex(i)}>{s.title}</button>
        ))}
      </div>
      <CopyCommand command={install(stack)} longest={LONGEST} />
      <ul className="packages">
        {PACKAGES.map(({ name, does, needs }) => {
          const use = stack.install.includes(name) ? "install" : stack.pulls.includes(name) ? "included" : "none";
          return (
            <li key={name} data-use={use}>
              <span className="mono">@talvy/{name}</span>
              <span>{does}</span>
              <span className="label">{use === "included" ? "comes along" : `needs ${needs}`}</span>
            </li>
          );
        })}
      </ul>
    </section>
  );
}
