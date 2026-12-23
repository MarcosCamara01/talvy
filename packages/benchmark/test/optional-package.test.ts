import { describe, expect, it } from "vitest";
import { loadOptionalPackage } from "../src/optional-package.js";

describe("an optional package", () => {
  it("loads when it is installed", async () => {
    const { z } = await loadOptionalPackage("zod", "this test", () => import("zod"));
    expect(z.string().parse("here")).toBe("here");
  });

  it("says how to install it where npx finds it too", async () => {
    // npx keeps the CLI in a folder of its own, so a package of the project is out of reach there.
    const missing = "@talvy/not-installed";
    const load = loadOptionalPackage(missing, "the live page audit", () => import(/* @vite-ignore */ missing));

    await expect(load).rejects.toThrow(`${missing} is required for the live page audit.`);
    await expect(load).rejects.toThrow(`npm install --save-dev @talvy/cli ${missing}`);
    await expect(load).rejects.toThrow(`npx -p @talvy/cli -p ${missing} talvy`);
  });

  it("passes on the error of a package that is installed but broken", async () => {
    const load = loadOptionalPackage("broken", "this test", () => Promise.reject(new SyntaxError("Unexpected token")));
    await expect(load).rejects.toThrow(new SyntaxError("Unexpected token"));
  });
});
