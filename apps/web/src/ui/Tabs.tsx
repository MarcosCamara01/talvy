"use client";

import { useId, useRef, useState, type KeyboardEvent, type ReactElement, type ReactNode } from "react";

interface Tab {
  readonly id: string;
  readonly title: string;
  readonly note: string;
  readonly body: ReactNode;
}

export function Tabs({ tabs, label }: { tabs: readonly Tab[]; label: string }): ReactElement {
  const base = useId();
  const [active, setActive] = useState(0);
  const list = useRef<HTMLDivElement>(null);
  const move = (event: KeyboardEvent): void => {
    const step = { ArrowRight: 1, ArrowLeft: -1 }[event.key];
    if (step === undefined) return;
    event.preventDefault();
    const next = (active + step + tabs.length) % tabs.length;
    setActive(next);
    list.current?.querySelectorAll<HTMLButtonElement>("[role=tab]")[next]?.focus();
  };
  return (
    <div className="panel tabs">
      <div ref={list} className="tab-list" role="tablist" aria-label={label} onKeyDown={move}>
        {tabs.map((tab, i) => (
          <button key={tab.id} type="button" role="tab" id={`${base}-${tab.id}`} aria-controls={`${base}-${tab.id}-panel`} aria-selected={i === active} tabIndex={i === active ? 0 : -1} onClick={() => setActive(i)}>
            {tab.title}
          </button>
        ))}
      </div>
      <div className="tab-stack">
        {tabs.map((tab, i) => (
          <div key={tab.id} role="tabpanel" id={`${base}-${tab.id}-panel`} aria-labelledby={`${base}-${tab.id}`} data-active={i === active} inert={i !== active}>
            {tab.body}
            <p className="tab-note">{tab.note}</p>
          </div>
        ))}
      </div>
    </div>
  );
}
