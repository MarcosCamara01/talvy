import { highlight } from "sugar-high";
import type { ReactElement } from "react";

/** `highlight` escapes its input, and every caller passes a file from this repo or a query from the demo runtime. */
export function Code({ code, label }: { code: string; label?: string }): ReactElement {
  return (
    <pre className="code" tabIndex={0} aria-label={label}>
      <code dangerouslySetInnerHTML={{ __html: highlight(code) }} />
    </pre>
  );
}
