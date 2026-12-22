import type { ReactElement } from "react";
import { breakSql } from "./format";

/** A query that can change without moving the page. It keeps the room that `longest` takes. */
export function Sql({ sql, longest, label }: { sql: string; longest: string; label: string }): ReactElement {
  return (
    <pre className="code plain steady" tabIndex={0} aria-label={label} data-longest={breakSql(longest)}>
      <span>{breakSql(sql)}</span>
    </pre>
  );
}
