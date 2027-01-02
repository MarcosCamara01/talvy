import { TalvyError } from "@talvy/core/client";
import { parseUrlSafe } from "./browser-utils.js";

export function isReservedKey(key: string): boolean {
  return key === "__proto__" || key === "constructor" || key === "prototype";
}

export function checkedUrl(value: string): string {
  const path = value.trim();
  const url = parseUrlSafe(path, "https://talvy.invalid/");
  if (!url || !["http:", "https:"].includes(url.protocol) || /[\u0000-\u001f\\]/u.test(path) || path.startsWith("//")) {
    throw new TalvyError("INVALID_INPUT", "Invalid Talvy endpoint");
  }
  return path;
}
