import { mazeBoard, pointAlong, type Board } from "./board.ts";
import { floorAt, INK, project, type Pose, type Vec3 } from "./pose.ts";

export interface Box {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

const lerp = (a: number, b: number, t: number): number => a + (b - a) * t;

/** 0 to 1 while `x` crosses the range. */
const across = (from: number, to: number, x: number): number => Math.min(1, Math.max(0, (x - from) / (to - from)));

/** The same, eased at both ends. */
export function ramp(from: number, to: number, x: number): number {
  const t = across(from, to, x);
  return t * t * (3 - 2 * t);
}

const LIGHT: Vec3 = [-0.62, 1, 0.42];
const DAWN: Vec3 = [-1.6, 0.6, 0.9];

/** The hero's maze. Narrow screens get fewer columns, so that a wall is never just a few pixels wide. */
export const heroBoard = (narrow: boolean): Board => (narrow ? mazeBoard(21, 17, 2187) : mazeBoard(53, 15, 8553));

const VIEW = { yaw: -0.12, pitch: 0.9, lens: 0.015 } as const;
const WALL = 0.6;
/** Depth of the slab under the floor, as in board.wgsl. */
const PLINTH = 0.9;
/** Room around the board for its shadow. */
const MARGIN = 0.6;
const ROD = 0.13;
const AGENT = 0.38;
const TALVY = 0.42;

/** What the resting camera sees of the board, in board units from its focus. */
export function heroBounds(board: Board): Box {
  const view = { ...VIEW, centerPx: [0, 0], pxPerUnit: 1, focus: [board.width / 2, board.depth / 2] } as const;
  const corners = [0, board.width].flatMap((x) => [0, board.depth].flatMap((z) => [WALL, -PLINTH].map((y) => project(view, x, z, y))));
  const xs = corners.map(([x]) => x);
  const ys = corners.map(([, y]) => y);
  const x = Math.min(...xs) - MARGIN;
  const y = Math.min(...ys) - MARGIN;
  return { x, y, width: Math.max(...xs) + MARGIN - x, height: Math.max(...ys) + MARGIN - y };
}

/** The corridor nearest the middle, where the rod runs. */
const laneOf = (board: Board): number => 2 * Math.floor(board.depth / 4) + 1.5;

/** When the agent's ball starts to fall, both as the page opens and between two races. */
const DROP = 0.45;

/** Height of a ball that falls from 5 units up and bounces once. `t` has to be linear in time, or the ball floats. */
const fall = (t: number): number => (t < 0.65 ? 5 * (1 - (t / 0.65) ** 2) : 5 * ((t - 0.65) / 0.35) * ((1 - t) / 0.35) * 0.35);

export interface HeroInput {
  readonly width: number;
  readonly height: number;
  readonly box: Box;
  /** The page line that the rod turns into: its height, and where it bends down the page. */
  readonly line: { readonly y: number; readonly right: number };
  /** 0 is an empty page, 1 has the maze built and both balls at the start. */
  readonly arrival: number;
  /** 0 shows the maze, 1 leaves only the line. */
  readonly collapse: number;
  readonly tilt: readonly [number, number];
  readonly browser: number;
  readonly talvy: number;
  /** The race being cleared off the board before this one starts. */
  readonly last: LastRace | null;
}

export interface LastRace {
  readonly browser: number;
  readonly talvy: number;
  /** 0 is where it was interrupted, 1 has both balls at the start again. */
  readonly gone: number;
}

export function heroPose(board: Board, input: HeroInput): Pose {
  const { arrival, box, collapse, height, last, line, tilt, width } = input;
  const maze = board.routes[0];
  if (!maze) throw new Error("The hero needs a maze with a way through.");
  const lane = laneOf(board);
  const settle = 1 - (1 - arrival) ** 3;
  const turn = ramp(0.08, 0.72, collapse);
  const stretch = ramp(0.42, 0.9, collapse);
  const fade = 1 - ramp(0.05, 0.4, collapse);

  const bounds = heroBounds(board);
  const fit = Math.min(box.width / bounds.width, box.height / bounds.height);
  const pxPerUnit = lerp(fit, width < 700 ? 14 : 22, turn);
  const centerPx = [
    lerp(box.x + box.width / 2 - fit * (bounds.x + bounds.width / 2), width / 2, turn),
    lerp(box.y + box.height / 2 - fit * (bounds.y + bounds.height / 2), line.y, turn),
  ] as const;
  const focus = [board.width / 2, lerp(board.depth / 2, lane, turn)] as const;
  const bend = focus[0] + (line.right - centerPx[0]) / pxPerUnit;
  const from = focus[0] - (1.25 * centerPx[0]) / pxPerUnit - 4;

  const entry = lerp(from, 0, ramp(0.3, 1, arrival));
  const talvy = last ? last.talvy * (1 - ramp(0, 0.9, last.gone)) : input.talvy;
  const tip = lerp(entry + Math.max(talvy, turn) * board.width, bend, stretch);
  const radius = lerp(ROD, 1.5 / pxPerUnit, stretch);

  // The agent's ball goes out where it stopped and drops in again at the start. Run back along the path, it would jump several walls per frame.
  const time = last?.gone ?? arrival;
  const drop = across(DROP, 1, time);
  const leaving = last && time < DROP ? { at: last.browser, left: 1 - ramp(0, DROP, time) } : null;
  const travelled = leaving?.at ?? input.browser;
  const [mx, mz] = pointAlong(maze, travelled);
  const reach = AGENT + ROD;
  const overRod = ROD + Math.sqrt(Math.max(0, reach ** 2 - (mz - lane) ** 2));
  const rest = lerp(AGENT, Math.max(AGENT, overRod), ramp(mx - 0.5, mx + 0.5, tip));
  const landing = ramp(0, 1, arrival);

  const camera = {
    centerPx,
    pxPerUnit,
    focus,
    yaw: lerp(lerp(-0.22, VIEW.yaw, settle) + tilt[0] * 0.05, 0, turn),
    pitch: lerp(lerp(1, VIEW.pitch, settle) - tilt[1] * 0.04, 1.2, turn),
    lens: lerp(VIEW.lens, 0, turn),
  };
  const [lampX, lampZ] = floorAt(camera, ((tilt[0] + 1) / 2) * width, ((tilt[1] + 1) / 2) * height);

  return {
    ...camera,
    light: [lerp(DAWN[0], LIGHT[0], landing) + tilt[0] * 0.6, lerp(DAWN[1], LIGHT[1], landing), lerp(DAWN[2], LIGHT[2], landing) + tilt[1] * 0.3],
    lamp: { x: lampX, z: lampZ, strength: landing },
    rise: Math.min(across(0, 0.85, arrival), 1 - ramp(0.06, 0.66, collapse)),
    wallHeight: WALL,
    inkWidth: 0.17,
    routes: [{ progress: travelled, ink: INK.path, strength: fade * (leaving?.left ?? ramp(0.9, 1, drop)), ahead: 0 }],
    gates: [],
    marbles: [
      { x: mx, y: rest + (leaving ? 0 : fall(drop)), z: mz, radius: AGENT * fade * (leaving?.left ?? ramp(0, 0.2, drop)), ink: INK.path },
      { x: tip, y: lerp(TALVY, 0, stretch), z: lane, radius: lerp(TALVY, 9.5 / pxPerUnit, stretch), ink: INK.blue },
    ],
    rod: { z: lane, from, to: tip, radius, flatness: stretch },
  };
}

const LANE_PITCH = 0.95;

export interface ColumnsInput {
  readonly width: number;
  readonly height: number;
  /** Height of one table row, which is also the distance between lanes. */
  readonly rowPx: number;
  /** 0 closed to 1 open, per lane. The gate goes down first and only then does the ink run. */
  readonly open: readonly number[];
  readonly sensitive: number;
  readonly tilt: number;
}

export function columnsPose(board: Board, { width, height, rowPx, open, sensitive, tilt }: ColumnsInput): Pose {
  return {
    centerPx: [width / 2, height / 2],
    pxPerUnit: rowPx / (2 * Math.sin(LANE_PITCH)),
    focus: [board.width / 2, board.depth / 2],
    yaw: tilt * 0.03,
    pitch: LANE_PITCH,
    lens: 0,
    light: LIGHT,
    lamp: null,
    rise: 1,
    wallHeight: 0.95,
    inkWidth: 0.16,
    routes: open.map((amount, lane) => ({ progress: 0.49 + 0.51 * ramp(0.35, 1, amount), ink: lane === sensitive ? INK.red : INK.blue, strength: 1, ahead: 0.5 })),
    gates: open.map((amount) => 1 - ramp(0, 0.45, amount)),
    marbles: [],
    rod: null,
  };
}

export const GATE_X = 30.5;

/** Zoomed in on wide screens, so the ends of the lane stay out of view. */
const gateZoom = (width: number): number => (width < 700 ? 34 : Math.max(50, width / 56));

/** How far from the gate a marble is out of view, in board units. */
export const gateReach = (width: number): number => width / 2 / gateZoom(width) + 1.5;

export interface GateInput {
  readonly width: number;
  readonly height: number;
  /** 0 closed to 1 fully down. */
  readonly open: number;
  /** Marble positions along the lane. */
  readonly marbles: readonly number[];
  /** Where the ink ends. */
  readonly ink: number;
  readonly tilt: readonly [number, number];
}

export function gatePose(board: Board, { width, height, open, marbles, ink, tilt }: GateInput): Pose {
  return {
    centerPx: [width / 2, height / 2],
    pxPerUnit: gateZoom(width),
    focus: [GATE_X, board.depth / 2],
    yaw: -0.15 + tilt[0] * 0.04,
    pitch: 0.94 - tilt[1] * 0.04,
    lens: 0.012,
    light: [LIGHT[0] + tilt[0] * 0.4, LIGHT[1], LIGHT[2]],
    lamp: null,
    rise: 1,
    wallHeight: 1.1,
    inkWidth: 0.15,
    routes: [{ progress: ink / board.width, ink: INK.blue, strength: 1, ahead: 0.5 }],
    gates: [1 - open],
    marbles: marbles.map((x) => ({ x, y: 0.42, z: 3.5, radius: 0.42, ink: INK.blue })),
    rod: null,
  };
}
