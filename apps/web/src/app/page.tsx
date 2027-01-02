import type { ReactElement } from "react";
import { COLUMNS, DEFAULT_EXPOSED } from "../demo/columns";
import { sqlFor } from "../demo/runtime";
import { Audit } from "../sections/Audit";
import { Benchmark } from "../sections/Benchmark";
import { Click } from "../sections/Click";
import { Define } from "../sections/Define";
import { Expose } from "../sections/Expose";
import { Gate } from "../sections/Gate";
import { Heldout } from "../sections/Heldout";
import { Hero } from "../sections/Hero";
import { Packages } from "../sections/Packages";
import { Start } from "../sections/Start";

const repoUrl = process.env["NEXT_PUBLIC_REPO_URL"];

export default async function HomePage(): Promise<ReactElement> {
  return (
    <>
      <nav className="nav" aria-label="Main">
        <a className="brand" href="#top">Talvy</a>
        <a href="#audit">Audit</a>
        <a href="#define">How it works</a>
        <a href="#expose">Safety</a>
        <a href="#gate">Approvals</a>
        <a href="#held-out">Benchmarks</a>
        <span />
        {repoUrl ? <a className="always" href={repoUrl}>GitHub</a> : null}
        <a className="button small" href="#start">Run audit</a>
      </nav>
      <main id="top">
        <div className="threaded">
          <Hero />
          <Audit />
          <Define />
          <Click />
          <Expose firstQuery={await sqlFor(DEFAULT_EXPOSED)} longestQuery={await sqlFor(COLUMNS.map(({ name }) => name))} />
          <Gate />
          <Packages />
          <Benchmark />
          <Heldout />
          <div className="thread-line" aria-hidden="true"><i /></div>
          <div className="thread-tip" aria-hidden="true"><i /></div>
        </div>
        <Start />
      </main>
      <footer className="footer">
        <span>Talvy v0.9</span>
        <span>Built on Drizzle, Prisma, SQLite, the AI SDK, and MCP</span>
      </footer>
    </>
  );
}
