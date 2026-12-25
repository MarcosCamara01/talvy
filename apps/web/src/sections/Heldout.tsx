import { Fragment, type ReactElement } from "react";
import results from "../heldout/heldout.json" with { type: "json" };
import { count } from "../ui/format";

type Runner = (typeof results)[number]["runners"][number];

const ROWS: readonly { readonly label: string; readonly cell: (runner: Runner) => string }[] = [
  { label: "Tasks passed", cell: (r) => `${r.passed} of ${r.runs}` },
  { label: "Tokens, median", cell: (r) => count(r.tokens) },
  { label: "Time, median", cell: (r) => `${(r.milliseconds / 1000).toFixed(1)} s` },
  { label: "Cost of all runs", cell: (r) => `$${r.costUsd.toFixed(4)}` },
  { label: "Failed tool calls", cell: (r) => count(r.failedCalls) },
];

export function Heldout(): ReactElement {
  return (
    <section id="held-out" className="section">
      <header className="section-head">
        <h2>Then an app it had never seen.</h2>
        <p className="lead">A support desk with 8 entities, and an MCP server written by hand as the third runner. We froze the tasks and the graders before the first run. Talvy beat the browser on tokens, time and cost. Against the other server it used fewer tokens with Sonnet but cost 8% more, and with Haiku it lost.</p>
      </header>
      <div className="scroll-x">
        <table className="results">
          <thead>
            <tr><th scope="col"><span className="sr-only">Result</span></th><th scope="col">Browser</th><th scope="col">Written by hand</th><th scope="col" className="blue">Talvy</th></tr>
          </thead>
          <tbody>
            {results.map(({ model, runners }) => (
              <Fragment key={model}>
                <tr className="results-group"><th scope="rowgroup" colSpan={4}>{model}</th></tr>
                {ROWS.map(({ label, cell }) => (
                  <tr key={label}>
                    <th scope="row">{label}</th>
                    {runners.map((runner) => <td key={runner.runner}>{cell(runner)}</td>)}
                  </tr>
                ))}
              </Fragment>
            ))}
          </tbody>
        </table>
      </div>
      <div className="method">
        <p>Talvy lost with Haiku because v0.5 refused 13 calls that made sense, such as a filter for tickets without an assignee. We fixed the five causes and ran Haiku again. One call failed, and Talvy used 20.8% fewer tokens than the other server. It still took 21.7% longer and cost 19.4% more. That run isn’t in the table, because the fixes came from these same tasks.</p>
        <p>Every run is published unedited. That includes three answers that were right and that the frozen graders still marked as wrong. One had a comma they didn’t expect.</p>
      </div>
    </section>
  );
}
