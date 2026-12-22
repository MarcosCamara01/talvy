export type Theme = "light" | "dark";

/** The colours of a board. Everything but the blue is a grey from 0 to 1. */
export interface Tone {
  /** The page's `--blue`. The line crosses from the board to the page, so they have to match. */
  readonly blue: readonly [number, number, number];
  /** The page's `--page`. */
  readonly page: number;
  /** The page's `--panel`, so that a board inside a panel looks cut into it. */
  readonly top: number;
  readonly side: number;
  readonly floor: number;
  /** What is left of a grey that faces away from the light. */
  readonly shade: number;
  /** Light caught by the rounded edges. */
  readonly rim: number;
  /** A route nobody has travelled yet. */
  readonly route: number;
  /** The browser agent's trail and its ball. */
  readonly path: number;
  readonly marble: number;
  readonly gateTop: number;
  readonly gateSide: number;
  /** How much of the page's light the board's shadow takes away. */
  readonly shadow: number;
  /** How much the floor mirrors. */
  readonly gloss: number;
  /** The rod's light on what surrounds it. White surfaces can only lose the other colours, dark ones can only gain blue. */
  readonly tint: number;
  readonly glow: number;
  /** How much brighter the board gets under the lamp. White has no room for it. */
  readonly lamp: number;
}

export const TONES: Record<Theme, Tone> = {
  light: { blue: [0, 0.42, 1], page: 250 / 255, top: 1, side: 0.93, floor: 0.95, shade: 0.74, rim: 0, route: 0.8, path: 0.09, marble: 0.045, gateTop: 0.12, gateSide: 0.07, shadow: 0.2, gloss: 0.1, tint: 0.75, glow: 0, lamp: 0 },
  dark: { blue: [0.17, 0.51, 1], page: 10 / 255, top: 26 / 255, side: 0.085, floor: 0.04, shade: 0.35, rim: 0.22, route: 0.15, path: 0.93, marble: 0.9, gateTop: 0.93, gateSide: 0.72, shadow: 0.8, gloss: 0.5, tint: 0, glow: 0.55, lamp: 1.3 },
};
