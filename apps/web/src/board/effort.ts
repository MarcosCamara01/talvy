/** What a frame may cost. `detail` scales the canvas resolution, `samples` is rays per pixel. */
export interface Effort {
  readonly detail: number;
  readonly samples: number;
}

/** Each step costs about twice the one before. */
const STEPS: readonly Effort[] = [
  { detail: 0.5, samples: 1 },
  { detail: 0.7, samples: 1 },
  { detail: 1, samples: 1 },
  { detail: 1, samples: 2 },
  { detail: 1, samples: 4 },
  { detail: 1, samples: 6 },
];
export const BEST = STEPS[STEPS.length - 1] as Effort;
const FIRST = 3;

/** A frame at 60 Hz has 16.7 ms, and the page needs some of it. */
const SLOW_MS = 11;
const QUICK_MS = 5;

/** Finds the most effort this GPU can keep up with. A step that proved too slow is not tried again. */
export function createTuner(): { readonly effort: () => Effort; readonly report: (gpuMs: number) => void } {
  let step = FIRST;
  let limit = STEPS.length - 1;
  let slow = 0;
  let quick = 0;
  return {
    effort: () => STEPS[step] as Effort,
    report: (gpuMs) => {
      slow = gpuMs > SLOW_MS ? slow + 1 : 0;
      quick = gpuMs < QUICK_MS ? quick + 1 : 0;
      if (slow === 3) {
        step = Math.max(0, step - 1);
        limit = step;
        slow = 0;
      } else if (quick === 10) {
        step = Math.min(limit, step + 1);
        quick = 0;
      }
    },
  };
}
