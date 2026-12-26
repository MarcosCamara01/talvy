import type { CSSProperties, ReactElement } from "react";
import { race, totalChars } from "../race/race";
import { count } from "../ui/format";

function Bars({ browser, talvy, scale }: { browser: number; talvy: number; scale: number }): ReactElement {
  return (
    <div className="bars" aria-hidden="true">
      <i style={{ "--w": browser / scale } as CSSProperties} />
      <i style={{ "--w": talvy / scale } as CSSProperties} />
    </div>
  );
}

export function Benchmark(): ReactElement {
  const rows = [
    ...race.tasks.map((task) => ({ label: task.label, browser: totalChars(task.browser), talvy: totalChars(task.talvy), calls: `${task.browser.length} calls, ${task.talvy.length} with Talvy` })),
    { label: "Tool definitions", browser: race.definitions.browser, talvy: race.definitions.talvy, calls: "Read once per session" },
  ];
  const total = rows.reduce((sum, row) => ({ browser: sum.browser + row.browser, talvy: sum.talvy + row.talvy }), { browser: 0, talvy: 0 });
  const scale = Math.max(...rows.flatMap((row) => [row.browser, row.talvy]));
  return (
    <section id="benchmark" className="section">
      <header className="section-head">
        <h2>Count it yourself.</h2>
        <p className="lead">Characters each approach hands to the model for the same three tasks on the example store. Talvy uses columnar payloads, SQL-pushed column projection, and compact tool definitions, and those definitions stay in the count.</p>
      </header>
      <div className="scroll-x">
        <table className="results">
          <thead>
            <tr><th scope="col">Task</th><th scope="col" className="bar-column"><span className="sr-only">Comparison</span></th><th scope="col">Browser</th><th scope="col" className="blue">Talvy</th></tr>
          </thead>
          <tbody>
            {rows.map((row) => (
              <tr key={row.label}>
                <th scope="row">{row.label}<span className="label">{row.calls}</span></th>
                <td className="bar-column"><Bars browser={row.browser} talvy={row.talvy} scale={scale} /></td>
                <td>{count(row.browser)}</td>
                <td>{count(row.talvy)}</td>
              </tr>
            ))}
          </tbody>
          <tfoot>
            <tr>
              <th scope="row">One session, all three</th>
              <td className="bar-column">{Math.round((1 - total.talvy / total.browser) * 100)}% less to read</td>
              <td>{count(total.browser)}</td>
              <td>{count(total.talvy)}</td>
            </tr>
          </tfoot>
        </table>
      </div>
      <div className="method">
        <p>The runs follow a script, with no model, so they repeat exactly. The browser gets its cheapest of three attempts. Measured {race.measuredOn} with <code>@talvy/benchmark</code>.</p>
        <p>Characters are not dollars. To see tokens, time and cost on your own app with your own model, write your tasks down and run <code>talvy benchmark</code>.</p>
      </div>
    </section>
  );
}
