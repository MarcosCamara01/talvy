"use client";

import { useId, useState, type ReactElement, type ReactNode } from "react";

export interface ReviewsToggleProps {
  readonly productName: string;
  readonly count: number;
  readonly children: ReactNode;
}

export function ReviewsToggle({ productName, count, children }: ReviewsToggleProps): ReactElement {
  const [open, setOpen] = useState(false);
  const panelId = useId();
  return (
    <>
      <button
        type="button"
        className="btn btn-sm"
        aria-expanded={open}
        aria-controls={panelId}
        aria-label={`Reviews (${count}): ${productName}`}
        onClick={() => setOpen(!open)}
      >
        Reviews ({count})
      </button>
      <div id={panelId} className="shop-reviews" hidden={!open}>
        {children}
      </div>
    </>
  );
}
