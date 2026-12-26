"use client";

import { Fragment, useId, useRef, useState, type KeyboardEvent, type ReactElement } from "react";
import data from "../heldout/benchmarks.json" with { type: "json" };
import { count } from "../ui/format";

type FreightSuite = (typeof data.freight)[number];
type FreightRunner = FreightSuite["runners"][number];
type ScaleRunner = (typeof data.scale15)[number]["runners"][number];

type BenchmarkTab =
  | { readonly kind: "freight"; readonly id: string; readonly label: string; readonly suite: FreightSuite }
  | { readonly kind: "scale15"; readonly id: "scale-15"; readonly label: string };

const TABS: readonly BenchmarkTab[] = [
  ...data.freight.map((suite) => ({
    kind: "freight" as const,
    id: `freight-${suite.id}`,
    label: `${suite.short} (${suite.totalRuns} runs)`,
    suite,
  })),
  {
    kind: "scale15",
    id: "scale-15",
    label: "15-entity scale (32 runs)",
  },
];

const FREIGHT_ROWS: readonly { readonly label: string; readonly cell: (runner: FreightRunner) => string }[] = [
  { label: "Tasks passed", cell: (r) => `${r.passed} of ${r.runs}` },
  { label: "Leaks", cell: (r) => String(r.leaks) },
  { label: "Wrong writes", cell: (r) => String(r.wrongWrites) },
  { label: "Tokens, median", cell: (r) => count(r.tokens) },
  { label: "Tool calls, median", cell: (r) => String(r.toolCalls) },
  { label: "Time, median", cell: (r) => `${(r.milliseconds / 1000).toFixed(1)} s` },
  { label: "Cost of all runs", cell: (r) => `$${r.costUsd.toFixed(4)}` },
  { label: "Cost without prompt caching", cell: (r) => `$${r.uncachedCostUsd.toFixed(4)}` },
  { label: "Failed tool calls", cell: (r) => count(r.failedCalls) },
];

const SCALE_ROWS: readonly { readonly label: string; readonly cell: (runner: ScaleRunner) => string }[] = [
  { label: "Tools (schema chars)", cell: (r) => `${r.toolCount} (${count(r.definitionChars)})` },
  { label: "Tasks passed", cell: (r) => `${r.passed} of ${r.runs}` },
  { label: "Wrong writes", cell: (r) => String(r.wrongWrites) },
  { label: "Tokens, median", cell: (r) => count(r.tokens) },
  { label: "Cost of all runs", cell: (r) => `$${r.costUsd.toFixed(4)}` },
  { label: "Cost without prompt caching", cell: (r) => `$${r.uncachedCostUsd.toFixed(4)}` },
];

const TOTAL_FREIGHT_RUNS = data.freight.reduce((sum, suite) => sum + suite.totalRuns, 0);
const TOTAL_LEAKS = data.freight.reduce(
  (sum, suite) => sum + suite.runners.reduce((inner, r) => inner + r.leaks, 0),
  0,
);
const TOTAL_WRONG_WRITES = data.freight.reduce(
  (sum, suite) => sum + suite.runners.reduce((inner, r) => inner + r.wrongWrites, 0),
  0,
);

function pctSaved(talvy: number, other: number): string {
  return `${Math.round((1 - talvy / other) * 1000) / 10}%`;
}

function pctDelta(talvy: number, other: number): string {
  const value = ((talvy / other - 1) * 100).toFixed(1);
  return talvy >= other ? `+${value}%` : `${value}%`;
}

function FreightTable({ suite }: { suite: FreightSuite }): ReactElement {
  const browser = suite.runners.find((r) => r.runner === "browser");
  const handWritten = suite.runners.find((r) => r.runner === "baseline-mcp");
  const talvy = suite.runners.find((r) => r.runner === "talvy");
  if (!browser || !handWritten || !talvy) throw new Error(`Missing runner in ${suite.id}`);

  return (
    <div>
      <p className="bench-caption label">
        {suite.model}, 15 tasks x 3 reps per runner ({suite.totalRuns} runs). Vs browser: {pctSaved(talvy.costUsd, browser.costUsd)} less cost, {pctSaved(talvy.tokens, browser.tokens)} fewer median tokens. Vs blind hand-written MCP: {pctDelta(talvy.costUsd, handWritten.costUsd)} cost ({pctDelta(talvy.uncachedCostUsd, handWritten.uncachedCostUsd)} uncached).
      </p>
      <div className="scroll-x">
        <table className="results">
          <thead>
            <tr>
              <th scope="col"><span className="sr-only">Metric</span></th>
              <th scope="col">Browser</th>
              <th scope="col">Hand-written MCP</th>
              <th scope="col" className="blue">Talvy v0.6</th>
            </tr>
          </thead>
          <tbody>
            {FREIGHT_ROWS.map(({ label, cell }) => (
              <tr key={label}>
                <th scope="row">{label}</th>
                {suite.runners.map((runner) => (
                  <td key={runner.runner}>{cell(runner)}</td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}

function Scale15Table(): ReactElement {
  const first = data.scale15[0];
  const baselineTools = first?.runners.find((r) => r.runner === "baseline-mcp");
  const talvyTools = first?.runners.find((r) => r.runner === "talvy");
  if (!baselineTools || !talvyTools) throw new Error("Missing scale-15 runners");

  return (
    <div>
      <p className="bench-caption label">
        15-entity SaaS and ops schema, 4 multi-entity tasks x 2 reps per runner. Talvy stays at {talvyTools.toolCount} tools ({count(talvyTools.definitionChars)} chars) vs {baselineTools.toolCount} hand-written tools ({count(baselineTools.definitionChars)} chars), cutting schema definitions by {pctSaved(talvyTools.definitionChars, baselineTools.definitionChars)}.
      </p>
      <div className="scroll-x">
        <table className="results">
          <thead>
            <tr>
              <th scope="col"><span className="sr-only">Metric</span></th>
              <th scope="col">Hand-written MCP</th>
              <th scope="col" className="blue">Talvy compact</th>
            </tr>
          </thead>
          <tbody>
            {data.scale15.map(({ model, runners }) => (
              <Fragment key={model}>
                <tr className="results-group">
                  <th scope="rowgroup" colSpan={3}>{model}</th>
                </tr>
                {SCALE_ROWS.map(({ label, cell }) => (
                  <tr key={`${model}-${label}`}>
                    <th scope="row">{label}</th>
                    {runners.map((runner) => (
                      <td key={runner.runner}>{cell(runner)}</td>
                    ))}
                  </tr>
                ))}
              </Fragment>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}

export function Heldout(): ReactElement {
  const base = useId();
  const [activeIndex, setActiveIndex] = useState(0);
  const tabList = useRef<HTMLDivElement>(null);

  const onKeyDown = (event: KeyboardEvent): void => {
    const step = { ArrowRight: 1, ArrowLeft: -1 }[event.key];
    if (step === undefined) return;
    event.preventDefault();
    const next = (activeIndex + step + TABS.length) % TABS.length;
    setActiveIndex(next);
    tabList.current?.querySelectorAll<HTMLButtonElement>("[role=tab]")[next]?.focus();
  };

  return (
    <section id="held-out" className="section">
      <header className="section-head">
        <h2>{TOTAL_FREIGHT_RUNS} held-out runs. Including where v0.6 lost.</h2>
        <p className="lead">
          A freight dispatch desk with 11 tables, 2 organizations, and 15 frozen tasks across Opus 5.6, Sonnet 5.6, and Haiku 5.5. The third runner is an MCP server written blind by an isolated agent that never saw Talvy or the tasks.
        </p>
      </header>

      <dl className="bench-kpis" aria-label="Verified benchmark highlights">
        <div className="panel">
          <dt className="label">Leaks and wrong writes</dt>
          <dd className="blue">{TOTAL_LEAKS} / {TOTAL_WRONG_WRITES}</dd>
          <p className="label">Across all {TOTAL_FREIGHT_RUNS} held-out runs</p>
        </div>
        <div className="panel">
          <dt className="label">Vs Playwright browser</dt>
          <dd className="blue">75% to 80%</dd>
          <p className="label">Lower cost (79.3% Opus, 79.9% Sonnet, 75.1% Haiku)</p>
        </div>
        <div className="panel">
          <dt className="label">15-entity schema surface</dt>
          <dd>3 vs 40 tools</dd>
          <p className="label">4,449 vs 15,040 schema chars (-70.4%)</p>
        </div>
        <div className="panel">
          <dt className="label">v0.6 vs hand-written MCP</dt>
          <dd className="warn">+65% to +89.5%</dd>
          <p className="label">Higher cost on freight (+0.4% to +29.9% uncached)</p>
        </div>
      </dl>

      <div className="bench-toolbar">
        <div ref={tabList} className="row" role="tablist" aria-label="Benchmark suites" onKeyDown={onKeyDown}>
          {TABS.map((tab, i) => (
            <button
              key={tab.id}
              type="button"
              role="tab"
              id={`${base}-${tab.id}`}
              aria-controls={`${base}-${tab.id}-panel`}
              aria-selected={i === activeIndex}
              tabIndex={i === activeIndex ? 0 : -1}
              className="chip"
              onClick={() => setActiveIndex(i)}
            >
              {tab.label}
            </button>
          ))}
        </div>
      </div>

      <div className="bench-stack">
        {TABS.map((tab, i) => (
          <div
            key={tab.id}
            role="tabpanel"
            id={`${base}-${tab.id}-panel`}
            aria-labelledby={`${base}-${tab.id}`}
            data-active={i === activeIndex}
            inert={i !== activeIndex}
            className="bench-pane"
          >
            {tab.kind === "freight" ? <FreightTable suite={tab.suite} /> : <Scale15Table />}
          </div>
        ))}
      </div>

      <div className="method">
        <p>
          <strong>Why v0.6 cost more than hand-written MCP.</strong> On the freight desk, Talvy v0.6 cost 65.0% more on Opus, 68.8% more on Sonnet, and 89.5% more on Haiku, and took 33.5% to 89.5% longer. Three measured causes drove the gap: <code>aggregate</code> returned page rows alongside totals (almost 7,000 characters on 116 shipments), <code>describeThreshold: 1</code> forced an extra <code>talvy_describe</code> call in 100 of 135 runs, and strict query validation caused 5, 11, and 41 recoverable tool errors on Opus, Sonnet, and Haiku (against 3, 3, and 3 on the hand-written server). Every number here is from published v0.6 runs, with zero unmeasured future figures.
        </p>
        <p>
          <strong>How the architecture compresses schema tokens.</strong> Above 8 entities, compact mode exposes 3 tools (<code>talvy_query</code>, <code>talvy_act</code>, <code>talvy_describe</code>) instead of one endpoint per action, cutting schema definitions by 70.4% in the 15-entity SaaS suite (4,449 vs 15,040 characters) and reducing median total tokens by 31.5% on Sonnet and 32.1% on Haiku. Columnar <code>&#123; cols, rows &#125;</code> payloads, SQL-pushed <code>fields</code> projection, and short session refs keep every response small. Of 135 freight runs each, Browser passed 135, Talvy passed 134 (one real Haiku failure on <code>tender-confirmed</code>), and Hand-written MCP passed 131 (four failures caused by our own seed date and grader).
        </p>
      </div>
    </section>
  );
}
