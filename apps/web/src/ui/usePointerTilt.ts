import { useEffect, useRef, type RefObject } from "react";

/** Pointer position over the page, from -1 to 1, eased toward its target by `step`. */
export function usePointerTilt(): { readonly tilt: RefObject<[number, number]>; readonly step: (dt: number) => void } {
  const tilt = useRef<[number, number]>([0, 0]);
  const target = useRef<[number, number]>([0, 0]);
  useEffect(() => {
    if (!matchMedia("(hover: hover) and (pointer: fine)").matches) return;
    const move = (event: PointerEvent): void => {
      target.current = [(event.clientX / innerWidth) * 2 - 1, (event.clientY / innerHeight) * 2 - 1];
    };
    addEventListener("pointermove", move, { passive: true });
    return () => removeEventListener("pointermove", move);
  }, []);
  const step = (dt: number): void => {
    const ease = 1 - Math.exp(-dt * 6);
    for (const axis of [0, 1] as const) {
      const gap = target.current[axis] - tilt.current[axis];
      tilt.current[axis] = Math.abs(gap) < 0.001 ? target.current[axis] : tilt.current[axis] + gap * ease;
    }
  };
  return { tilt, step };
}
