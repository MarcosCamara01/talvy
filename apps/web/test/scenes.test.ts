import { describe, expect, it } from "vitest";
import { columnsBoard } from "../src/board/board.ts";
import { floorAt, project } from "../src/board/pose.ts";
import { columnsPose, heroBoard, heroPose, type HeroInput } from "../src/board/scenes.ts";
import { CHARS_PER_SECOND, race, runnerAt, totalChars } from "../src/race/race.ts";

const hero = (collapse: number, width = 1440): HeroInput => ({
  width,
  height: 900,
  box: { x: 0, y: 300, width, height: 440 },
  line: { y: 558, right: width - 132 },
  arrival: 1,
  collapse,
  tilt: [0.4, -0.2],
  browser: 0.5,
  talvy: 0.2,
  last: null,
});
const progress = Array.from({ length: 21 }, (_, i) => i / 20);

describe("heroPose", () => {
  const board = heroBoard(false);

  it.each([1440, 390])("hands the rod over to the page line at %ipx", (width) => {
    const input = hero(1, width);
    const pose = heroPose(heroBoard(width < 860), input);
    const { rod } = pose;
    if (!rod) throw new Error("The rod is gone.");
    expect(pose).toMatchObject({ rise: 0, yaw: 0, lens: 0 });
    expect(rod.flatness).toBe(1);
    expect(2 * rod.radius * pose.pxPerUnit).toBeCloseTo(3, 5);
    const [x, y] = project(pose, rod.to, rod.z);
    expect(x).toBeCloseTo(input.line.right, 5);
    expect(y).toBeCloseTo(input.line.y, 5);
    const ball = pose.marbles[1];
    expect(project(pose, ball?.x ?? 0, ball?.z ?? 0, ball?.y)).toEqual([x, y]);
  });

  it("keeps the ball on the tip, and the tail off screen, at every point of the scroll and the arrival", () => {
    for (const width of [390, 1440, 3440]) {
      for (const t of progress) {
        for (const input of [hero(t, width), { ...hero(0, width), browser: 0, talvy: 0, arrival: t }]) {
          const pose = heroPose(board, input);
          expect(pose.marbles[1]?.x).toBe(pose.rod?.to);
          expect(project(pose, pose.rod?.from ?? 0, pose.rod?.z ?? 0)[0]).toBeLessThan(0);
        }
      }
    }
  });

  it("starts from an empty page and lands both balls on the floor", () => {
    const at = (arrival: number) => heroPose(board, { ...hero(0), browser: 0, talvy: 0, arrival });
    expect(at(0).rise).toBe(0);
    expect(at(0).marbles[0]?.radius).toBe(0);
    expect(at(1).rise).toBe(1);
    for (const ball of at(1).marbles) expect(ball.y).toBeCloseTo(ball.radius, 5);
  });

  it("drops the agent's ball with no hover, and never moves it further than its own width in a frame", () => {
    const frames = 60 * 0.9;
    const last = { browser: 0.87, talvy: 1 };
    const balls = Array.from({ length: frames + 1 }, (_, i) => heroPose(board, { ...hero(0), browser: 0, talvy: 0, last: { ...last, gone: i / frames } }).marbles[0]);
    balls.forEach((ball, i) => {
      const before = balls[i - 1];
      if (!ball || !before || ball.radius < 0.05 || before.radius < 0.05) return;
      expect(Math.hypot(ball.x - before.x, ball.y - before.y, ball.z - before.z)).toBeLessThan(2 * ball.radius + 0.1);
    });
    const falling = balls.flatMap((ball, i) => (ball && ball.y > 1 && i > 0 ? [(balls[i - 1]?.y ?? 0) - ball.y] : [])).slice(1);
    expect(falling).toEqual(falling.toSorted((a, b) => a - b));
  });

  it("clears the last race from where it stopped, and leaves the board as the next one finds it", () => {
    const next = { ...hero(0), browser: 0, talvy: 0 };
    const last = { browser: 0.6, talvy: 1 };
    expect(heroPose(board, { ...next, last: { ...last, gone: 0 } })).toEqual(heroPose(board, { ...hero(0), ...last }));
    const cleared = heroPose(board, { ...next, last: { ...last, gone: 1 } });
    const ready = heroPose(board, next);
    expect(cleared.rod?.to).toBeCloseTo(ready.rod?.to ?? Number.NaN, 5);
    expect(cleared.marbles[0]).toEqual(ready.marbles[0]);
  });

  it("lifts the agent over the rod instead of through it", () => {
    for (const t of Array.from({ length: 2000 }, (_, i) => i / 2000)) {
      const { marbles: [agent], rod } = heroPose(board, { ...hero(0), browser: t, talvy: 1 });
      if (!agent || !rod) throw new Error("The board is empty.");
      expect(Math.hypot(agent.z - rod.z, agent.y - rod.radius)).toBeGreaterThanOrEqual(agent.radius + rod.radius - 1e-9);
    }
  });

  it("fits the board inside its box before any scroll", () => {
    const pose = heroPose(board, { ...hero(0), tilt: [0, 0] });
    for (const x of [0, board.width]) {
      for (const z of [0, board.depth]) {
        const [px, py] = project(pose, x, z);
        expect(px).toBeGreaterThanOrEqual(0);
        expect(px).toBeLessThanOrEqual(1440);
        expect(py).toBeGreaterThanOrEqual(300);
        expect(py).toBeLessThanOrEqual(740);
      }
    }
  });

  it("puts the lamp under the pointer", () => {
    const pose = heroPose(board, hero(0));
    const [px, py] = project(pose, pose.lamp?.x ?? 0, pose.lamp?.z ?? 0);
    expect(px).toBeCloseTo(0.7 * 1440, 5);
    expect(py).toBeCloseTo(0.4 * 900, 5);
    expect(floorAt(pose, px, py)[0]).toBeCloseTo(pose.lamp?.x ?? 0, 5);
  });
});

describe("columnsPose", () => {
  it("lines every lane up with its table row", () => {
    const board = columnsBoard(8);
    const pose = columnsPose(board, { width: 500, height: 352, rowPx: 44, open: Array(8).fill(1), sensitive: 7, tilt: 0 });
    for (let lane = 0; lane < 8; lane += 1) expect(project(pose, 30.5, lane * 2 + 1.5)[1]).toBeCloseTo(44 * lane + 22, 5);
  });
});

describe("columnsPose lanes", () => {
  it("runs the ink only once its gate is down, both ways", () => {
    const board = columnsBoard(1);
    for (const amount of progress) {
      const { gates, routes } = columnsPose(board, { width: 500, height: 44, rowPx: 44, open: [amount], sensitive: 0, tilt: 0 });
      if ((routes[0]?.progress ?? 0) > 0.52) expect(gates[0]).toBeLessThan(0.1);
    }
  });
});

describe("runnerAt", () => {
  it("keeps the agent's ball slower than its own width per frame", () => {
    for (const narrow of [false, true]) {
      const steps = (heroBoard(narrow).routes[0]?.length ?? 0) - 1;
      for (const { browser } of race.tasks) {
        const at = Array.from({ length: 60 * 12 }, (_, i) => runnerAt(browser, i / 60).progress * steps);
        const fastest = Math.max(...at.slice(1).map((x, i) => x - (at[i] ?? 0)));
        if (browser.length === Math.max(...race.tasks.map((task) => task.browser.length))) expect(fastest).toBeLessThan(0.76);
      }
    }
  });

  it("reads every recorded call and stops at the measured total", () => {
    for (const task of race.tasks) {
      for (const calls of [task.browser, task.talvy]) {
        const total = totalChars(calls);
        expect(runnerAt(calls, 0)).toEqual({ progress: 0, call: 0, chars: 0 });
        expect(runnerAt(calls, total / CHARS_PER_SECOND + 1)).toEqual({ progress: 1, call: calls.length, chars: total });
      }
    }
  });
});
