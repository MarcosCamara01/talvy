"use client";

import { useEffect, useRef, useState, type ReactElement } from "react";
import type { Board } from "../board/board";
import type { Director } from "../board/stage";

export type BoardStatus = "loading" | "live" | "off";

interface BoardCanvasProps {
  readonly board: Board;
  readonly direct: Director;
  readonly onStatus?: (status: BoardStatus) => void;
}

/** A WebGPU view of `board`. It stays transparent, and reports "off", when WebGPU is missing or the visitor prefers less motion. */
export function BoardCanvas({ board, direct, onStatus }: BoardCanvasProps): ReactElement {
  const canvas = useRef<HTMLCanvasElement>(null);
  const latest = useRef({ direct, onStatus });
  const [status, setStatus] = useState<BoardStatus>("loading");

  useEffect(() => {
    latest.current = { direct, onStatus };
  });

  useEffect(() => {
    latest.current.onStatus?.(status);
  }, [status]);

  useEffect(() => {
    const element = canvas.current;
    if (!element) return;
    if (!("gpu" in navigator) || matchMedia("(prefers-reduced-motion: reduce)").matches) {
      setStatus("off");
      return;
    }
    let stop: (() => void) | undefined;
    let left = false;
    const near = new IntersectionObserver(
      ([entry]) => {
        if (!entry?.isIntersecting) return;
        near.disconnect();
        void import("../board/stage")
          .then(({ startStage }) => startStage(element, board, (dt, size) => latest.current.direct(dt, size), () => setStatus("off")))
          .then((dispose) => {
            if (left) return dispose();
            stop = dispose;
            setStatus("live");
          })
          .catch((error: unknown) => {
            console.warn("The 3D board is off.", error);
            setStatus("off");
          });
      },
      { rootMargin: "400px" },
    );
    near.observe(element);
    return () => {
      left = true;
      near.disconnect();
      stop?.();
    };
  }, [board]);

  return <canvas ref={canvas} className="board-canvas" data-status={status} aria-hidden="true" />;
}
