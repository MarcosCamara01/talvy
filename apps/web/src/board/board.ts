export type Point = readonly [x: number, z: number];

export interface Board {
  readonly width: number;
  readonly depth: number;
  /** Height above the floor per cell, 0 to 1. */
  readonly heights: Float32Array;
  /** Gate number per cell, 0 for none. A gate's height is scaled per frame. */
  readonly gates: Uint8Array;
  readonly routes: readonly (readonly Point[])[];
}

const WEST = 1;
const EAST = 2;
const NORTH = 4;
const SOUTH = 8;

const MAX_ROUTES = 8;
const MAX_STEPS = 0xfff;

/** Packs a board into one RGBA texel per cell: height, step (low byte), exits and route, gate and step (high bits). Steps count from 1. */
export function encodeBoard(board: Board): Uint8Array<ArrayBuffer> {
  const { width, depth, heights, gates, routes } = board;
  if (routes.length > MAX_ROUTES) throw new Error(`A board has at most ${MAX_ROUTES} routes.`);
  if (routes.some((route) => route.length > MAX_STEPS)) throw new Error(`A route has at most ${MAX_STEPS} cells.`);
  const texels = new Uint8Array(width * depth * 4);
  for (let cell = 0; cell < width * depth; cell += 1) {
    texels[cell * 4] = Math.round((heights[cell] ?? 0) * 255);
    texels[cell * 4 + 3] = gates[cell] ?? 0;
  }
  routes.forEach((route, routeIndex) => {
    route.forEach(([x, z], step) => {
      const before = route[step - 1] ?? ([x - 1, z] as const);
      const after = route[step + 1] ?? ([x + 1, z] as const);
      let exits = 0;
      for (const [nx, nz] of [before, after]) {
        if (nx < x) exits |= WEST;
        if (nx > x) exits |= EAST;
        if (nz < z) exits |= NORTH;
        if (nz > z) exits |= SOUTH;
      }
      const at = (z * width + x) * 4;
      texels[at + 1] = (step + 1) & 0xff;
      texels[at + 2] = exits | (routeIndex << 4);
      texels[at + 3] = (gates[z * width + x] ?? 0) | (((step + 1) >> 8) << 4);
    });
  });
  return texels;
}

/** Centre of the route cell reached at `progress`, in board units. */
export function pointAlong(route: readonly Point[], progress: number): Point {
  const at = Math.min(1, Math.max(0, progress)) * (route.length - 1);
  const index = Math.min(route.length - 2, Math.floor(at));
  const from = route[index];
  const to = route[index + 1];
  if (!from || !to) throw new Error("A route needs at least two cells.");
  const t = at - index;
  return [from[0] + (to[0] - from[0]) * t + 0.5, from[1] + (to[1] - from[1]) * t + 0.5];
}

function straight(width: number, z: number): Point[] {
  return Array.from({ length: width }, (_, x) => [x, z] as const);
}

function seededRandom(seed: number): () => number {
  let state = seed;
  return () => {
    state = (state * 16807) % 2147483647;
    return state / 2147483647;
  };
}

/** A maze of odd `width` and `depth`, solved by route 0. */
export function mazeBoard(width: number, depth: number, seed: number): Board {
  const random = seededRandom(seed);
  const heights = new Float32Array(width * depth).fill(1);
  const open = (x: number, z: number): void => void (heights[z * width + x] = 0);
  const isWall = (x: number, z: number): boolean => heights[z * width + x] === 1;

  const stack: Point[] = [[1, 1]];
  open(1, 1);
  while (stack.length > 0) {
    const [x, z] = stack[stack.length - 1] as Point;
    const options = ([[2, 0], [-2, 0], [0, 2], [0, -2]] as const).filter(([dx, dz]) => {
      const nx = x + dx;
      const nz = z + dz;
      return nx > 0 && nz > 0 && nx < width - 1 && nz < depth - 1 && isWall(nx, nz);
    });
    const step = options[Math.floor(random() * options.length)];
    if (!step) {
      stack.pop();
      continue;
    }
    open(x + step[0] / 2, z + step[1] / 2);
    open(x + step[0], z + step[1]);
    stack.push([x + step[0], z + step[1]]);
  }
  open(0, 1);
  open(width - 1, depth - 2);
  return { width, depth, heights, gates: new Uint8Array(width * depth), routes: [shortestPath(heights, width, depth, [0, 1], [width - 1, depth - 2])] };
}

export function shortestPath(heights: Float32Array, width: number, depth: number, start: Point, end: Point): Point[] {
  const key = ([x, z]: Point): number => z * width + x;
  const cameFrom = new Map<number, Point | null>([[key(start), null]]);
  const queue: Point[] = [start];
  for (let head = 0; head < queue.length; head += 1) {
    const here = queue[head] as Point;
    if (here[0] === end[0] && here[1] === end[1]) break;
    for (const [dx, dz] of [[1, 0], [-1, 0], [0, 1], [0, -1]] as const) {
      const next: Point = [here[0] + dx, here[1] + dz];
      if (next[0] < 0 || next[1] < 0 || next[0] >= width || next[1] >= depth) continue;
      if (heights[key(next)] !== 0 || cameFrom.has(key(next))) continue;
      cameFrom.set(key(next), here);
      queue.push(next);
    }
  }
  const path: Point[] = [];
  for (let at: Point | null | undefined = end; at; at = cameFrom.get(key(at))) path.unshift(at);
  if (path[0]?.[0] !== start[0] || path[0]?.[1] !== start[1]) throw new Error("The maze has no way through.");
  return path;
}

/** Parallel lanes, one per column, each with its own gate halfway along. */
export function columnsBoard(lanes: number): Board {
  const width = 61;
  const depth = lanes * 2 + 1;
  const heights = new Float32Array(width * depth);
  const gates = new Uint8Array(width * depth);
  for (let z = 0; z < depth; z += 2) heights.fill(0.3, z * width, (z + 1) * width);
  const routes = Array.from({ length: lanes }, (_, lane) => {
    const z = lane * 2 + 1;
    const at = z * width + (width - 1) / 2;
    heights[at] = 1;
    gates[at] = lane + 1;
    return straight(width, z);
  });
  return { width, depth, heights, gates, routes };
}

/** One lane cut through a solid block, closed by a single gate. */
export function gateBoard(): Board {
  const width = 61;
  const depth = 7;
  const lane = 3;
  const heights = new Float32Array(width * depth).fill(0.55);
  const gates = new Uint8Array(width * depth);
  heights.fill(0, lane * width, (lane + 1) * width);
  const at = lane * width + (width - 1) / 2;
  heights[at] = 1;
  gates[at] = 1;
  return { width, depth, heights, gates, routes: [straight(width, lane)] };
}
