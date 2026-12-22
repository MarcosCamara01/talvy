import type { Board } from "./board.ts";

export const INK = { path: 0, blue: 1, red: 2 } as const;
export type Ink = (typeof INK)[keyof typeof INK];

export type Vec3 = readonly [number, number, number];
type Vec4 = readonly [number, number, number, number];

export interface RouteState {
  readonly progress: number;
  readonly ink: Ink;
  readonly strength: number;
  /** How visible the part nobody has travelled yet is. */
  readonly ahead: number;
}

export interface Marble {
  readonly x: number;
  /** Height of its centre above the floor. A marble at rest has `y` equal to `radius`. */
  readonly y: number;
  readonly z: number;
  readonly radius: number;
  readonly ink: Ink;
}

/** A glowing rod that lies along x and pushes the walls beside it down. */
export interface Rod {
  readonly z: number;
  readonly from: number;
  readonly to: number;
  readonly radius: number;
  /** 0 is a lit rod, 1 is a flat line in the page's blue. */
  readonly flatness: number;
}

/** Everything one frame depends on. Lengths are in board units unless a name ends in `Px`. */
export interface Pose {
  /** Where `focus` lands on the canvas. */
  readonly centerPx: readonly [number, number];
  readonly pxPerUnit: number;
  readonly focus: readonly [number, number];
  readonly yaw: number;
  readonly pitch: number;
  /** Perspective, as 1 over the distance from the eye to `focus`. 0 is a parallel view. */
  readonly lens: number;
  /** Direction towards the light. */
  readonly light: Vec3;
  /** Where the pool of extra light sits, and its strength from 0 to 1. */
  readonly lamp: { readonly x: number; readonly z: number; readonly strength: number } | null;
  /** 1 shows the board at full height, 0 leaves only the ink on the page. */
  readonly rise: number;
  readonly wallHeight: number;
  readonly inkWidth: number;
  readonly routes: readonly RouteState[];
  /** Height factor per gate, 1 closed and 0 open. */
  readonly gates: readonly number[];
  readonly marbles: readonly Marble[];
  readonly rod: Rod | null;
}

function padded(rows: readonly Vec4[], length: number): Vec4[] {
  return Array.from({ length }, (_, i) => rows[i] ?? [0, 0, 0, 0]);
}

/** The `Frame` struct in board.wgsl. `scale` is device pixels per CSS pixel, `samples` is rays per pixel. */
export function frameUniforms(board: Board, pose: Pose, scale: number, samples: number) {
  const { rod } = pose;
  const ink = (marble: number): Ink => pose.marbles[marble]?.ink ?? INK.path;
  return {
    center: [pose.centerPx[0] * scale, pose.centerPx[1] * scale] as const,
    focus: pose.focus,
    extent: [board.width, board.depth] as const,
    zoom: pose.pxPerUnit * scale,
    lens: pose.lens,
    light: pose.light,
    samples,
    yaw: pose.yaw,
    pitch: pose.pitch,
    rise: pose.rise,
    wallHeight: pose.wallHeight,
    inkWidth: pose.inkWidth,
    flatness: rod?.flatness ?? 0,
    lamp: [pose.lamp?.x ?? 0, pose.lamp?.z ?? 0, pose.lamp?.strength ?? 0] as const,
    rod: rod ? ([rod.z, rod.from, rod.to, rod.radius] as const) : ([0, 0, 0, 0] as const),
    routes: padded(pose.routes.map((r, i) => [1 + r.progress * ((board.routes[i]?.length ?? 1) - 1), r.ink, r.strength, r.ahead]), 8),
    gates: padded(pose.gates.map((g) => [g, 0, 0, 0]), 8),
    marbles: padded(pose.marbles.map((m) => [m.x, m.y, m.z, m.radius]), 4),
    inks: [ink(0), ink(1), ink(2), ink(3)] as const,
  };
}

type Camera = Pick<Pose, "centerPx" | "pxPerUnit" | "focus" | "yaw" | "pitch" | "lens">;

/** Canvas position, in CSS pixels, of a point on the board. */
export function project({ centerPx, pxPerUnit, focus, yaw, pitch, lens }: Camera, x: number, z: number, y = 0): [number, number] {
  const dx = x - focus[0];
  const dz = z - focus[1];
  const right = dx * Math.cos(yaw) - dz * Math.sin(yaw);
  const nearer = dx * Math.sin(yaw) + dz * Math.cos(yaw);
  const down = nearer * Math.sin(pitch) - y * Math.cos(pitch);
  const away = -nearer * Math.cos(pitch) - y * Math.sin(pitch);
  const size = pxPerUnit / (1 + lens * away);
  return [centerPx[0] + right * size, centerPx[1] + down * size];
}

/** The point on the floor under a canvas position. The inverse of `project`. */
export function floorAt({ centerPx, pxPerUnit, focus, yaw, pitch, lens }: Camera, px: number, py: number): [number, number] {
  const across = (px - centerPx[0]) / pxPerUnit;
  const down = (py - centerPx[1]) / pxPerUnit;
  const nearer = down / (Math.sin(pitch) + down * lens * Math.cos(pitch));
  const right = across * (1 - lens * nearer * Math.cos(pitch));
  return [focus[0] + right * Math.cos(yaw) + nearer * Math.sin(yaw), focus[1] - right * Math.sin(yaw) + nearer * Math.cos(yaw)];
}
