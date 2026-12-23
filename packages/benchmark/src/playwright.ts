import { loadOptionalPackage } from "./optional-package.js";

export function loadPlaywright(purpose: string): Promise<typeof import("playwright")> {
  return loadOptionalPackage("playwright", purpose, () => import("playwright"));
}
