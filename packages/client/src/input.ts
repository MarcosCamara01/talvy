import { TalvyError } from "@talvy/core/client";

export function isReservedKey(key: string): boolean {
  return key === "__proto__" || key === "constructor" || key === "prototype";
}

export function parseUrlSafe(value: string, base?: string): URL | null {
  try {
    return base !== undefined ? new URL(value, base) : new URL(value);
  } catch {
    return null;
  }
}

export function checkedUrl(value: string): string {
  const path = value.trim();
  const url = parseUrlSafe(path, "https://talvy.invalid/");
  if (!url || !["http:", "https:"].includes(url.protocol) || /[\u0000-\u001f\\]/u.test(path) || path.startsWith("//")) {
    throw new TalvyError("INVALID_INPUT", "Invalid Talvy endpoint");
  }
  return path;
}
