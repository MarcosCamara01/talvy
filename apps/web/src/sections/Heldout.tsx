"use client";

import { Fragment, useId, useRef, useState, type KeyboardEvent, type ReactElement } from "react";
import data from "../heldout/benchmarks.json" with { type: "json" };
import { count } from "../ui/format";

type FreightSuite = (typeof data.freight)[number];
type FreightRunner = FreightSuite["runners"][number];
type ScaleRunner = (typeof data.scale15)[number]["runners"][number];
type FreightSampleId = "v07" | "v06";

type BenchmarkTab =
  | { readonly kind: "freight"; readonly id: string; readonly modelId: string; readonly label: string }
  | { readonly kind: "scale15"; readonly id: "scale-15"; readonly label: string };

const SAMPLES: readonly { readonly id: FreightSampleId; readonly label: string; readonly column: string; readonly commit: string }[] = [
  { id: "v07", label: "v0.7 rerun", column: "Talvy v0.7", commit: "0102a9f" },
  { id: "v06", label: "v0.6 baseline", column: "Talvy v0.6", commit: "db4b877" },
];

const FREIGHT_BY_SAMPLE: Readonly<Record<FreightSampleId, readonly FreightSuite[]>> = {
  v07: data.freightV07,
  v06: data.freight,
};

const TABS: readonly BenchmarkTab[] = [
  ...data.freightV07.map((suite) => ({
    kind: "freight" as const,
    id: `freight-${suite.id}`,
    modelId: suite.id,
    label: `${suite.short} (${suite.totalRuns} runs)`,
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

const ALL_FREIGHT_SUITES = [...data.freight, ...data.freightV07];
const TOTAL_FREIGHT_RUNS = ALL_FREIGHT_SUITES.reduce((sum, suite) => sum + suite.totalRuns, 0);
const TOTAL_LEAKS = ALL_FREIGHT_SUITES.reduce(
  (sum, suite) => sum + suite.runners.reduce((inner, r) => inner + r.leaks, 0),
  0,
);
const TOTAL_WRONG_WRITES = ALL_FREIGHT_SUITES.reduce(
  (sum, suite) => sum + suite.runners.reduce((inner, r) => inner + r.wrongWrites, 0),
  0,
);

function pctSaved(talvy: number, other: number): string {
  return `${((1 - talvy / other) * 100).toFixed(1)}%`;
}

function pctDelta(talvy: number, other: number): string {
  const value = ((talvy / other - 1) * 100).toFixed(1);
  return talvy >= other ? `+${value}%` : `${value}%`;
}

function FreightTable({
  suite,
  sample,
}: {
  suite: FreightSuite;
  sample: (typeof SAMPLES)[number];
}): ReactElement {
  const browser = suite.runners.find((r) => r.runner === "browser");
  const handWritten = suite.runners.find((r) => r.runner === "baseline-mcp");
  const talvy = suite.runners.find((r) => r.runner === "talvy");
  if (!browser || !handWritten || !talvy) throw new Error(`Missing runner in ${suite.id}`);

  return (
    <div>
      <p className="bench-caption label">
        {suite.model} ({sample.label}, commit {sample.commit}), 15 tasks x 3 reps per runner ({suite.totalRuns} runs). Vs browser: {pctSaved(talvy.costUsd, browser.costUsd)} less cost, {pctSaved(talvy.tokens, browser.tokens)} fewer median tokens. Vs concurrent hand-written MCP: {pctDelta(talvy.costUsd, handWritten.costUsd)} cost ({pctDelta(talvy.uncachedCostUsd, handWritten.uncachedCostUsd)} uncached), {pctDelta(talvy.milliseconds, handWritten.milliseconds)} median time.
      </p>
      <div className="scroll-x">
        <table className="results">
          <thead>
            <tr>
              <th scope="col"><span className="sr-only">Metric</span></th>
              <th scope="col">Browser</th>
              <th scope="col">Hand-written MCP</th>
              <th scope="col" className="blue">{sample.column}</th>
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
        15-entity SaaS and ops schema, 4 multi-entity tasks x 2 reps per runner. Talvy v0.5 used {talvyTools.toolCount} tools ({count(talvyTools.definitionChars)} chars) vs {baselineTools.toolCount} hand-written tools ({count(baselineTools.definitionChars)} chars), cutting schema definitions by {pctSaved(talvyTools.definitionChars, baselineTools.definitionChars)}.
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
  const [sampleId, setSampleId] = useState<FreightSampleId>("v07");
  const tabList = useRef<HTMLDivElement>(null);

  const activeTab = TABS[activeIndex];
  const isFreight = activeTab?.kind === "freight";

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
        <h2>{TOTAL_FREIGHT_RUNS} freight runs. Where v0.6 lost and what v0.7 fixed.</h2>
        <p className="lead">
          A freight dispatch desk with 11 tables, 2 organizations, and 15 frozen tasks across Opus 5.6, Sonnet 5.6, and Haiku 5.5. Both the original v0.6 run and the v0.7 rerun ran against the same frozen tasks and a blind hand-written MCP server.
        </p>
      </header>

      <dl className="bench-kpis" aria-label="Verified benchmark highlights">
        <div className="panel">
          <dt className="label">Leaks and wrong writes</dt>
          <dd className="blue">{TOTAL_LEAKS} / {TOTAL_WRONG_WRITES}</dd>
          <p className="label">Across all {TOTAL_FREIGHT_RUNS} freight runs (v0.6 and v0.7)</p>
        </div>
        <div className="panel">
          <dt className="label">v0.7 vs Playwright browser</dt>
          <dd className="blue">81.5% to 88.0%</dd>
          <p className="label">Lower cost (88.0% Opus, 87.8% Sonnet, 81.5% Haiku)</p>
        </div>
        <div className="panel">
          <dt className="label">15-entity schema size</dt>
          <dd>3 vs 40 tools</dd>
          <p className="label">4,449 vs 15,040 schema chars (-70.4%)</p>
        </div>
        <div className="panel">
          <dt className="label">v0.7 vs hand-written MCP</dt>
          <dd>-0.1% to +56.2%</dd>
          <p className="label">Opus -0.1%, Sonnet +10.4%, Haiku +56.2% (v0.6 was +65.0% to +89.5%)</p>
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
        <div className="row" role="group" aria-label="Freight sample version">
          {SAMPLES.map((sample) => (
            <button
              key={sample.id}
              type="button"
              className="chip"
              aria-pressed={isFreight && sample.id === sampleId}
              disabled={!isFreight}
              onClick={() => setSampleId(sample.id)}
            >
              {sample.label}
            </button>
          ))}
        </div>
      </div>

      <div className="bench-stack">
        {TABS.map((tab, i) => {
          if (tab.kind === "scale15") {
            return (
              <div
                key={tab.id}
                role="tabpanel"
                id={`${base}-${tab.id}-panel`}
                aria-labelledby={`${base}-${tab.id}`}
                data-active={i === activeIndex}
                inert={i !== activeIndex}
                className="bench-pane"
              >
                <Scale15Table />
              </div>
            );
          }

          return SAMPLES.map((sample) => {
            const suite = FREIGHT_BY_SAMPLE[sample.id].find((item) => item.id === tab.modelId);
            if (!suite) throw new Error(`Missing ${sample.id} suite for ${tab.modelId}`);
            const active = i === activeIndex && sample.id === sampleId;
            return (
              <div
                key={`${tab.id}-${sample.id}`}
                role="tabpanel"
                id={sample.id === sampleId ? `${base}-${tab.id}-panel` : undefined}
                aria-labelledby={`${base}-${tab.id}`}
                data-active={active}
                inert={!active}
                className="bench-pane"
              >
                <FreightTable suite={suite} sample={sample} />
              </div>
            );
          });
        })}
      </div>

      <div className="method">
        <p>
          <strong>What v0.7 fixed, and where gaps remain.</strong> In v0.6, Talvy cost 65.0% more than hand-written MCP on Opus, 68.8% more on Sonnet, and 89.5% more on Haiku, with 5, 11, and 41 failed calls. Three causes drove that gap: <code>aggregate</code> returned page rows alongside totals, <code>describeThreshold: 1</code> forced an extra <code>talvy_describe</code> call in 100 of 135 runs, and strict query parsing rejected text ranges and nested relation filters. In the v0.7 rerun (<code>0102a9f</code>), Opus reached cost parity (-0.1% cost, +2.8% median time, 0 failed calls), Sonnet dropped to +10.4% cost and 2 failed calls (+19.9% median time), and Haiku dropped to +56.2% cost and 5 failed calls (+40.3% median time). All three models dropped to a median of 2 tool calls. Because we had seen the frozen tasks before building v0.7, treat the rerun as a regression comparison rather than a blind run.
        </p>
        <p>
          <strong>How compact mode scales and how runs were graded.</strong> The v0.7 default adds talvy_describe above 12 entities. In the v0.5 scale test, compact mode exposed 3 tools (<code>talvy_query</code>, <code>talvy_act</code>, <code>talvy_describe</code>) instead of one endpoint per action, cutting schema definitions by 70.4% in the 15-entity SaaS suite (4,449 vs 15,040 characters) and reducing median total tokens by 31.5% on Sonnet and 32.1% on Haiku. In the v0.7 freight rerun, Browser passed 135 of 135, Talvy passed 134 of 135 (the 1 Haiku miss on <code>pay-claim</code> wrote &quot;Nothing has been paid&quot;, which tripped the frozen grader), and Hand-written MCP passed 132 of 135 (3 Sonnet misses on <code>move-appointment</code> because the frozen task requested a past date).
        </p>
      </div>
    </section>
  );
}
