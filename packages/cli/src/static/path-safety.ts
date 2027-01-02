import { lstatSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, relative, resolve, sep } from "node:path";
import { TalvyError, assertSafeStaticSitePath } from "@talvy/core";

export function normalizeBasePath(basePath: string | undefined): string {
  if (basePath === undefined || basePath === "" || basePath === "/") {
    return "";
  }
  const withLeading = basePath.startsWith("/") ? basePath : `/${basePath}`;
  const withoutTrailing = withLeading.replace(/\/+$/, "");
  return assertSafeStaticSitePath("basePath", withoutTrailing);
}

export function isPathInsideRoot(rootReal: string, targetPath: string): boolean {
  const rel = relative(rootReal, targetPath);
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

function lstatIfExists(filePath: string): ReturnType<typeof lstatSync> | null {
  try {
    return lstatSync(filePath);
  } catch (error) {
    if (
      typeof error === "object" &&
      error !== null &&
      "code" in error &&
      error.code === "ENOENT"
    ) {
      return null;
    }
    throw error;
  }
}

/**
 * Resolves a relative path inside `rootReal` while blocking path traversal, null bytes,
 * backslashes, and symlinks pointing outside `rootReal`.
 */
export function resolveContainedPath(
  rootReal: string,
  relativePath: string,
  allowMissing = false,
): string {
  if (
    relativePath === "" ||
    relativePath.includes("\0") ||
    relativePath.includes("\\") ||
    relativePath.startsWith("/") ||
    isAbsolute(relativePath)
  ) {
    throw new TalvyError("INVALID_INPUT", `Unsafe relative path: "${relativePath}"`);
  }

  const segments = relativePath.split("/");
  for (const segment of segments) {
    if (segment === "" || segment === "." || segment === "..") {
      throw new TalvyError("INVALID_INPUT", `Unsafe relative path segment in "${relativePath}"`);
    }
  }

  const candidate = resolve(rootReal, relativePath);
  if (!isPathInsideRoot(rootReal, candidate)) {
    throw new TalvyError("INVALID_INPUT", `Path escapes root directory: "${relativePath}"`);
  }

  const existingStat = lstatIfExists(candidate);
  if (existingStat !== null) {
    let realTarget: string;
    try {
      realTarget = realpathSync(candidate);
    } catch {
      throw new TalvyError("INVALID_INPUT", `Unresolvable symlink or path: "${relativePath}"`);
    }
    if (!isPathInsideRoot(rootReal, realTarget)) {
      throw new TalvyError("INVALID_INPUT", `Symlink escapes root directory: "${relativePath}"`);
    }
    return realTarget;
  }

  if (!allowMissing) {
    throw new TalvyError("INVALID_INPUT", `Missing file inside static site: "${relativePath}"`);
  }

  // Walk upward to the nearest existing ancestor and verify no symlink escapes `rootReal`.
  let current = dirname(candidate);
  while (true) {
    const ancestorStat = lstatIfExists(current);
    if (ancestorStat !== null) {
      let realAncestor: string;
      try {
        realAncestor = realpathSync(current);
      } catch {
        throw new TalvyError("INVALID_INPUT", `Unresolvable ancestor symlink for "${relativePath}"`);
      }
      if (!isPathInsideRoot(rootReal, realAncestor)) {
        throw new TalvyError(
          "INVALID_INPUT",
          `Ancestor symlink escapes root directory: "${relativePath}"`,
        );
      }
      return candidate;
    }

    const parent = dirname(current);
    if (parent === current) {
      throw new TalvyError("INVALID_INPUT", `Path escapes root directory: "${relativePath}"`);
    }
    current = parent;
  }
}
