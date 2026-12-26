import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const CURRENT_DIR = dirname(fileURLToPath(import.meta.url));

let cachedBundlePromise: Promise<string> | null = null;

export function getTalvyClientBundle(): Promise<string> {
  if (cachedBundlePromise === null) {
    cachedBundlePromise = build({
      stdin: {
        contents: 'import "@talvy/client";',
        resolveDir: CURRENT_DIR,
        loader: "ts",
      },
      bundle: true,
      format: "esm",
      platform: "browser",
      target: "es2022",
      write: false,
    }).then((result) => {
      const output = result.outputFiles?.[0]?.text;
      if (output === undefined) {
        throw new Error("Failed to bundle @talvy/client for browser delivery.");
      }
      return output;
    });
  }
  return cachedBundlePromise;
}
