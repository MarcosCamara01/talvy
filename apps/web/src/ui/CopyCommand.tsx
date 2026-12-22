"use client";

import { useEffect, useState, type ReactElement } from "react";

/** `longest` is the longest command this can turn into. The page does not move when it does. */
export function CopyCommand({ command, longest = command }: { command: string; longest?: string }): ReactElement {
  const [result, setResult] = useState<"idle" | "copied" | "failed">("idle");
  useEffect(() => {
    if (result === "idle") return;
    const timer = setTimeout(() => setResult("idle"), 1600);
    return () => clearTimeout(timer);
  }, [result]);
  const copy = (): void => {
    navigator.clipboard.writeText(command).then(
      () => setResult("copied"),
      () => setResult("failed"),
    );
  };
  return (
    <div className="command">
      <code className="steady" data-longest={longest}><span>{command}</span></code>
      <button type="button" onClick={copy} aria-label={`Copy: ${command}`}>
        <span aria-live="polite">{{ idle: "Copy", copied: "Copied", failed: "Select and copy" }[result]}</span>
      </button>
    </div>
  );
}
