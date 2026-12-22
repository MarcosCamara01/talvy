#!/usr/bin/env node
// Renders the still images shown before the 3D boards load, and in their place when they cannot, with the site's own shader and poses.
import { mkdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { prepareShader } from "@vgpu/wgsl/prepare";
import sharp from "sharp";
import { effect, frame, init, target, texture } from "vgpu/node";
import { encodeBoard, gateBoard } from "../src/board/board.ts";
import { BEST } from "../src/board/effort.ts";
import { frameUniforms } from "../src/board/pose.ts";
import { GATE_X, gatePose, heroBoard, heroBounds, heroPose } from "../src/board/scenes.ts";
import { TONES } from "../src/board/tone.ts";

const shaderPath = fileURLToPath(new URL("../src/board/board.wgsl", import.meta.url));
// next/og cannot decode WebP.
const socialBoard = fileURLToPath(new URL("../src/app/_social/maze.jpg", import.meta.url));
const outDir = fileURLToPath(new URL("../public/board/", import.meta.url));

const shader = prepareShader(readFileSync(shaderPath, "utf8"), shaderPath);

/** Border around the maze for its shadow, as a share of the picture. The page scales the picture up by the same amount. */
const BORDER = 0.07;

function mazeStill(name, narrow, progress) {
  const board = heroBoard(narrow);
  const bounds = heroBounds(board);
  const width = narrow ? 390 : 990;
  const height = Math.round((width * bounds.height) / bounds.width);
  const box = { x: width * BORDER, y: height * BORDER, width: width * (1 - 2 * BORDER), height: height * (1 - 2 * BORDER) };
  const pose = heroPose(board, { width, height, box, line: { y: 0, right: 0 }, arrival: 1, collapse: 0, tilt: [0, 0], browser: progress, talvy: progress, last: null });
  return { name: `${name}${narrow ? "-narrow" : ""}`, board, pose, width, height, scale: narrow ? 3 : 2 };
}

const gate = { width: 1440, height: 480 };
const gateStill = (name, open, marble) => ({ name, board: gateBoard(), pose: gatePose(gateBoard(), { ...gate, open, marbles: [marble], ink: marble, tilt: [0, 0] }), ...gate, scale: 2 });

const posters = [
  ...[false, true].flatMap((narrow) => [mazeStill("maze-start", narrow, 0), mazeStill("maze-finished", narrow, 1)]),
  gateStill("gate-closed", 0, GATE_X - 3.2),
  gateStill("gate-open", 1, GATE_X + 4),
];

// The board's shadow reaches past the picture, so its edges fade into the page.
const feather = (width, height, page) =>
  Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}"><defs>${[["l", 0, 0, 1, 0], ["r", 1, 0, 0, 0], ["t", 0, 0, 0, 1], ["b", 0, 1, 0, 0]]
    .map(([id, x1, y1, x2, y2]) => `<linearGradient id="${id}" x1="${x1}" y1="${y1}" x2="${x2}" y2="${y2}"><stop stop-color="${page}"/><stop offset="${"lr".includes(id) ? 0.045 : 0.07}" stop-color="${page}" stop-opacity="0"/></linearGradient>`)
    .join("")}</defs>${["l", "r", "t", "b"].map((id) => `<rect width="100%" height="100%" fill="url(#${id})"/>`).join("")}</svg>`);

for (const theme of Object.keys(TONES)) mkdirSync(`${outDir}${theme}`, { recursive: true });
mkdirSync(fileURLToPath(new URL("./", `file://${socialBoard}`)), { recursive: true });
const gpu = await init();
const jobs = Object.entries(TONES).flatMap(([theme, tone]) => posters.map((poster) => ({ theme, tone, ...poster })));
for (const { theme, tone, name, board, pose, width, height, scale } of jobs) {
  const size = [width * scale, height * scale];
  const cells = texture(gpu, { kind: "2d", size: [board.width, board.depth], format: "rgba8unorm", usage: ["texture_binding", "copy_dst"] });
  gpu.gpu.queue.writeTexture({ texture: cells.gpu }, encodeBoard(board), { bytesPerRow: board.width * 4 }, [board.width, board.depth]);
  const canvas = target(gpu, { size, format: "rgba8unorm" });
  const picture = effect(gpu, shader, { set: { cells, tone, frame: frameUniforms(board, pose, scale, 2 * BEST.samples) } });
  frame(gpu, (f) => f.pass(canvas, picture));
  const pixels = await canvas.color.read({ mipLevel: 0, region: "all" });
  const picturePng = await sharp(Buffer.from(pixels.buffer, pixels.byteOffset, pixels.byteLength), { raw: { width: size[0], height: size[1], channels: 4 } })
    .composite(name.startsWith("maze") ? [{ input: feather(...size, `rgb(${Array(3).fill(Math.round(tone.page * 255))})`) }] : [])
    .removeAlpha()
    .png()
    .toBuffer();
  const still = sharp(picturePng);
  const info = await still.clone().webp({ quality: 88 }).toFile(`${outDir}${theme}/${name}.webp`);
  if (theme === "light" && name === "maze-finished") await still.clone().jpeg({ quality: 90 }).toFile(socialBoard);
  console.log(theme, name, `${info.width}x${info.height}`, `${Math.round(info.size / 1024)} KB`);
}
gpu.dispose();
