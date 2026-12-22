import { effect, frame, init, surface, texture, type Gpu } from "vgpu";
import { encodeBoard, type Board } from "./board.ts";
import shader from "./board.wgsl";
import { BEST, createTuner } from "./effort.ts";
import { frameUniforms, type Pose } from "./pose.ts";
import { TONES, type Theme } from "./tone.ts";

/** Returns the pose for this frame. `dt` is seconds since the last one, capped so a paused tab does not jump. */
export type Director = (dt: number, size: { readonly width: number; readonly height: number }) => Pose;

let sharedGpu: Promise<Gpu> | null = null;

/** Draws `board` into `canvas` while it is on screen, and only when the pose or the colour scheme has changed. Once nothing moves, one last frame gets the full effort. */
export async function startStage(canvas: HTMLCanvasElement, board: Board, direct: Director, onLost: () => void): Promise<() => void> {
  sharedGpu ??= init();
  const gpu = await sharedGpu;
  const cells = texture(gpu, { kind: "2d", size: [board.width, board.depth], format: "rgba8unorm", usage: ["texture_binding", "copy_dst"] });
  gpu.gpu.queue.writeTexture({ texture: cells.gpu }, encodeBoard(board), { bytesPerRow: board.width * 4 }, [board.width, board.depth]);
  const dark = matchMedia("(prefers-color-scheme: dark)");
  const target = surface(gpu, canvas, { autoResize: false });
  const picture = effect(gpu, shader, { set: { cells } });
  const tuner = createTuner();
  let measuring = false;

  const draw = (pose: Pose, theme: Theme, samples: number): void => {
    frame(gpu, (f) => {
      picture.set({ frame: frameUniforms(board, pose, target.size[0] / canvas.clientWidth, samples), tone: TONES[theme] });
      f.pass(target, picture);
    });
    if (measuring) return;
    measuring = true;
    const sent = performance.now();
    void gpu.gpu.queue.onSubmittedWorkDone().then(() => {
      measuring = false;
      if (samples === tuner.effort().samples) tuner.report(performance.now() - sent);
    });
  };

  let raf = 0;
  let last = 0;
  let scene = "";
  let drawn = "";
  const tick = (now: number): void => {
    raf = requestAnimationFrame(tick);
    const dt = Math.min(0.05, (now - last) / 1000);
    last = now;
    const width = canvas.clientWidth;
    const height = canvas.clientHeight;
    if (width === 0 || height === 0) return;
    const pose = direct(dt, { width, height });
    const theme = dark.matches ? "dark" : "light";
    const next = JSON.stringify([width, height, devicePixelRatio, theme, pose]);
    const resting = next === scene;
    scene = next;

    const effort = tuner.effort();
    const samples = resting && effort.detail === 1 ? BEST.samples : effort.samples;
    const scale = Math.min(2, devicePixelRatio) * effort.detail;
    const size = [Math.round(width * scale), Math.round(height * scale)] as const;
    const key = `${samples} ${size} ${scene}`;
    if (key === drawn || (resting && effort.detail < 1)) return;
    drawn = key;
    if (target.size[0] !== size[0] || target.size[1] !== size[1]) target.resize(size);
    draw(pose, theme, samples);
  };

  const visibility = new IntersectionObserver(([entry]) => {
    cancelAnimationFrame(raf);
    if (!entry?.isIntersecting) return;
    last = performance.now();
    raf = requestAnimationFrame(tick);
  });
  visibility.observe(canvas);

  let stopped = false;
  void gpu.lost.then(() => {
    sharedGpu = null;
    if (!stopped) onLost();
  });
  return () => {
    stopped = true;
    visibility.disconnect();
    cancelAnimationFrame(raf);
    target.dispose();
  };
}
