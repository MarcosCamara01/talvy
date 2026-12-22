import { GATE_X, type GateInput } from "./scenes.ts";

export type Phase = "waiting" | "confirmed" | "refused";

interface Ball {
  readonly x: number;
  readonly speed: number;
}

/** The moving parts of the confirmation gate. Positions are along the lane. */
export interface GateScene {
  readonly phase: Phase;
  /** 0 closed to 1 fully down. */
  readonly open: number;
  /** The ball in front of the gate, if one has been called in. */
  readonly ball: Ball | null;
  /** Balls that were let through and are still in view. */
  readonly sent: readonly Ball[];
  /** Where the ink ends. */
  readonly ink: number;
}

export interface GateStep {
  readonly dt: number;
  readonly phase: Phase;
  /** How much of the hold is done, 0 to 1. */
  readonly held: number;
  /** Distance from the gate to where a ball is out of view. */
  readonly reach: number;
}

const QUEUE_X = GATE_X - 3.2;
const STOP_X = GATE_X - 0.95;
const CLEAR_X = GATE_X + 1.4;
const BRAKE = 35;

export const RESTING: GateScene = { phase: "waiting", open: 0, ball: { x: QUEUE_X, speed: 0 }, sent: [], ink: QUEUE_X };

const roll = ({ x, speed }: Ball, push: number, dt: number): Ball => ({ x: x + (speed + push * dt) * dt, speed: speed + push * dt });

/** Rolls to `to`, braking in time to stop there. */
function park({ x, speed }: Ball, to: number, dt: number): Ball {
  const gap = to - x;
  const wanted = Math.sign(gap) * Math.sqrt(2 * BRAKE * Math.abs(gap));
  const next = speed + Math.max(-2 * BRAKE * dt, Math.min(2 * BRAKE * dt, wanted - speed));
  return Math.abs(gap) <= Math.abs(next) * dt + 0.002 ? { x: to, speed: 0 } : { x: x + next * dt, speed: next };
}

function slam(ball: Ball, dt: number): Ball {
  const { x, speed } = roll(ball, 46, dt);
  if (x <= STOP_X) return { x, speed };
  return { x: STOP_X, speed: speed < 1.5 ? 0 : -0.32 * speed };
}

/** The scene `dt` seconds later. Everything moves on from where it is, whatever the phase was. */
export function stepGate(scene: GateScene, { dt, phase, held, reach }: GateStep): GateScene {
  const letThrough = phase !== "waiting" && scene.phase === "waiting";
  let ball = letThrough ? null : scene.ball;
  const sent = (letThrough && scene.ball ? [...scene.sent, scene.ball] : scene.sent).map((passing) => roll(passing, 20, dt));
  const blocked = sent.some(({ x }) => x < CLEAR_X);

  if (phase === "waiting") ball = park(ball ?? { x: GATE_X - reach, speed: 25 }, QUEUE_X, dt);
  if (phase === "refused") ball = slam(ball ?? { x: GATE_X - reach, speed: 6 }, dt);

  const goal = blocked ? 1 : phase === "waiting" ? held : 0;
  const open = scene.open + Math.max(-6 * dt, Math.min(6 * dt, (goal - scene.open) * (1 - Math.exp(-dt * 14))));
  return {
    phase,
    open: Math.abs(goal - open) < 0.002 ? goal : open,
    ball,
    sent: sent.filter(({ x }) => x < GATE_X + reach),
    ink: phase === "waiting" ? Math.max(ball?.x ?? 0, scene.ink - 80 * dt) : Math.max(scene.ink, ...sent.map(({ x }) => x)),
  };
}

export const gateMarbles = ({ ball, sent }: GateScene): GateInput["marbles"] => [...sent, ...(ball ? [ball] : [])].map(({ x }) => x);
