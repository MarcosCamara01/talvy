import { describe, expect, it } from "vitest";
import { gateMarbles, RESTING, stepGate, type GateScene, type Phase } from "../src/board/gate.ts";
import { GATE_X, gateReach } from "../src/board/scenes.ts";

const dt = 1 / 60;
const RADIUS = 0.42;

/** Every frame of a visit in which each phase lasts the given number of frames. */
function play(phases: readonly (readonly [Phase, number, number?])[], width = 1440): GateScene[] {
  const frames = [RESTING];
  for (const [phase, count, held = 0] of phases) {
    for (let i = 0; i < count; i += 1) frames.push(stepGate(frames.at(-1) as GateScene, { dt, phase, held, reach: gateReach(width) }));
  }
  return frames;
}

const visits = {
  "a full visit": [["waiting", 70, 1], ["confirmed", 120], ["refused", 120], ["waiting", 120]],
  "one with no patience": [["waiting", 66, 1], ["confirmed", 2], ["waiting", 66, 1], ["confirmed", 6], ["refused", 9], ["waiting", 66, 1], ["confirmed", 1], ["refused", 60], ["waiting", 120]],
} satisfies Record<string, readonly (readonly [Phase, number, number?])[]>;

describe.each([390, 1440, 2560, 3440])("stepGate at %ipx", (width) => {
  const view = gateReach(width) - 1.5 + RADIUS;

  it.each(Object.entries(visits))("moves everything from where it is in %s", (_, phases) => {
    const frames = play(phases, width);
    frames.slice(1).forEach((now, i) => {
      const before = frames[i] as GateScene;
      expect(Math.abs(now.open - before.open)).toBeLessThan(0.101);
      const seen = gateMarbles(before);
      for (const x of gateMarbles(now)) {
        const step = Math.min(...seen.map((was) => Math.abs(x - was)), Math.abs(Math.abs(x - GATE_X) - gateReach(width)));
        expect(step).toBeLessThan(2.4 * RADIUS);
      }
      for (const x of seen) {
        if (Math.abs(x - GATE_X) < view) expect(Math.min(...gateMarbles(now).map((next) => Math.abs(next - x)))).toBeLessThan(2.4 * RADIUS);
      }
    });
    expect(frames.at(-1)).toEqual(RESTING);
  });
});

describe("stepGate", () => {
  it("never closes on a ball", () => {
    for (const phases of Object.values(visits)) {
      for (const { open, sent } of play(phases)) if (sent.some(({ x }) => Math.abs(x - GATE_X) < 0.5 + RADIUS)) expect(open).toBeGreaterThan(0.95);
    }
  });

  it("stops a spent confirmation at the gate", () => {
    const frames = play([["waiting", 70, 1], ["confirmed", 120], ["refused", 200]]);
    const { ball, open } = frames.at(-1) as GateScene;
    expect(Math.max(...frames.map((frame) => gateMarbles(frame).length))).toBeLessThanOrEqual(4);
    expect(ball).toEqual({ x: GATE_X - 0.95, speed: 0 });
    expect(open).toBe(0);
  });
});
