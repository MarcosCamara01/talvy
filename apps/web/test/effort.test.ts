import { describe, expect, it } from "vitest";
import { BEST, createTuner } from "../src/board/effort.ts";

/** A GPU where one ray per pixel at full resolution takes `ms`. */
function settle(ms: number, frames = 200) {
  const tuner = createTuner();
  const seen: string[] = [];
  for (let i = 0; i < frames; i += 1) {
    const { detail, samples } = tuner.effort();
    seen.push(`${detail}x${samples}`);
    tuner.report(ms * samples * detail ** 2);
  }
  return { effort: tuner.effort(), changes: seen.filter((step, i) => i > 0 && step !== seen[i - 1]).length };
}

describe("createTuner", () => {
  it("gives a fast GPU everything", () => {
    expect(settle(0.9).effort).toEqual(BEST);
  });

  it("drops the resolution on a slow one", () => {
    expect(settle(30).effort).toEqual({ detail: 0.5, samples: 1 });
  });

  it.each([0.5, 1, 2, 3, 5, 8, 13, 20, 40])("settles without going back and forth at %d ms a ray", (ms) => {
    expect(settle(ms).changes).toBeLessThanOrEqual(3);
  });

  it("ignores a single hiccup", () => {
    const tuner = createTuner();
    const before = tuner.effort();
    tuner.report(60);
    tuner.report(6);
    tuner.report(60);
    expect(tuner.effort()).toBe(before);
  });
});
