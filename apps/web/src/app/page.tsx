import type { ReactElement } from "react";
import { COLUMNS, DEFAULT_EXPOSED } from "../demo/columns";
import { sqlFor } from "../demo/runtime";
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
        <a href="#define">How it works</a>
        <a href="#expose">Safety</a>
        <a href="#packages">Packages</a>
        <a href="#benchmark">Benchmark</a>
        <span />
        {repoUrl ? <a className="always" href={repoUrl}>GitHub</a> : null}
        <a className="button small" href="#start">Get started</a>
      </nav>
      <main id="top">
        <div className="threaded">
          <Hero />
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
        <span>Talvy v0.7</span>
        <span>Built on Drizzle, SQLite, the AI SDK and MCP</span>
      </footer>
    </>
  );
}
