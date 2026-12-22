import { describe, expect, it } from "vitest";
import { heroBoard } from "../src/board/scenes.ts";
import { columnsBoard, encodeBoard, gateBoard, mazeBoard, pointAlong, type Board, type Point } from "../src/board/board.ts";

const heightAt = (board: Board, [x, z]: Point): number | undefined => board.heights[z * board.width + x];

describe.each([["wide", false], ["narrow", true]] as const)("the %s hero maze", (_, narrow) => {
  const board = heroBoard(narrow);
  const solution = board.routes[0] as Point[];
  const lane = 2 * Math.floor(board.depth / 4) + 1;

  it("is solved through open, adjacent cells from edge to edge", () => {
    expect(solution[0]?.[0]).toBe(0);
    expect(solution.at(-1)?.[0]).toBe(board.width - 1);
    solution.forEach((cell, i) => {
      expect(heightAt(board, cell)).toBe(0);
      const next = solution[i + 1];
      if (next) expect(Math.abs(next[0] - cell[0]) + Math.abs(next[1] - cell[1])).toBe(1);
    });
  });

  it("winds, and crosses the straight line without ever running along it", () => {
    expect(solution.length).toBeGreaterThan(board.width * 4);
    const onLane = solution.flatMap(([, z], i) => (z === lane ? [i] : []));
    expect(onLane.length).toBeGreaterThanOrEqual(5);
    for (const i of onLane) expect(solution[i + 1]?.[1]).not.toBe(lane);
  });

  it("is the same on every render", () => {
    expect(encodeBoard(heroBoard(narrow))).toEqual(encodeBoard(board));
  });
});

describe("columnsBoard", () => {
  it("gives every column its own lane and gate", () => {
    const board = columnsBoard(8);
    board.routes.forEach((route, lane) => {
      const gates = route.map(([x, z]) => board.gates[z * board.width + x]).filter(Boolean);
      expect(gates).toEqual([lane + 1]);
    });
  });

  it("refuses more lanes than the shader has slots for", () => {
    expect(() => encodeBoard(columnsBoard(9))).toThrow("at most 8");
  });
});

describe("encodeBoard", () => {
  it("packs height, order, exits, route and gate into one texel", () => {
    const board = gateBoard();
    const texels = encodeBoard(board);
    const middle = (3 * board.width + 30) * 4;
    expect([...texels.slice(middle, middle + 4)]).toEqual([255, 31, 0b0011, 1]);
  });

  it("counts steps past 255", () => {
    const board = mazeBoard(57, 23, 11);
    const texels = encodeBoard(board);
    const [x, z] = board.routes[0]?.[299] as Point;
    const at = (z * board.width + x) * 4;
    expect((texels[at + 1] ?? 0) + (((texels[at + 3] ?? 0) >> 4) << 8)).toBe(300);
  });
});

describe("pointAlong", () => {
  it("clamps progress and returns cell centres", () => {
    const route: Point[] = [[0, 0], [1, 0], [2, 0]];
    expect(pointAlong(route, -1)).toEqual([0.5, 0.5]);
    expect(pointAlong(route, 0.25)).toEqual([1, 0.5]);
    expect(pointAlong(route, 2)).toEqual([2.5, 0.5]);
  });
});
