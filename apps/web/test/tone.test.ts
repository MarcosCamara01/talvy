import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { TONES, type Theme } from "../src/board/tone.ts";

const css = readFileSync(new URL("../src/app/globals.css", import.meta.url), "utf8");
const [light = "", dark = ""] = css.split("@media (prefers-color-scheme: dark)");

function token(theme: Theme, name: string): string {
  const value = new RegExp(`--${name}: (#[0-9a-f]+);`).exec(theme === "light" ? light : dark)?.[1];
  if (!value) throw new Error(`--${name} is not set for ${theme}.`);
  return value.length === 4 ? value.replace(/[0-9a-f]/g, "$&$&") : value;
}

const hex = (rgb: readonly number[]): string => `#${rgb.map((v) => Math.round(v * 255).toString(16).padStart(2, "0")).join("")}`;
const grey = (v: number): string => hex([v, v, v]);

describe.each(["light", "dark"] as const)("%s boards", (theme) => {
  it("use the page's own colours where the two meet", () => {
    const tone = TONES[theme];
    expect(grey(tone.page)).toBe(token(theme, "page"));
    expect(grey(tone.top)).toBe(token(theme, "panel"));
    expect(hex(tone.blue)).toBe(token(theme, "blue"));
  });
});
