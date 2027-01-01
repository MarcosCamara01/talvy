export interface ScriptAttributeReader {
  getAttribute(name: string): string | null;
}

const BAD_CHARS = /[\\\u0000-\u001f\u007f]/;

function readDocProp(prop: "currentScript" | "head" | "documentElement"): unknown {
  if (typeof document === "undefined") return null;
  try {
    const desc =
      typeof Document !== "undefined"
        ? Object.getOwnPropertyDescriptor(Document.prototype, prop)
        : undefined;
    return typeof desc?.get === "function" ? desc.get.call(document) : Reflect.get(document, prop);
  } catch {
    return null;
  }
}

export function getSafeCurrentScript(): ScriptAttributeReader | null {
  const s = readDocProp("currentScript");
  if (typeof HTMLScriptElement !== "undefined") return s instanceof HTMLScriptElement ? s : null;
  return typeof s === "object" && s !== null && typeof Reflect.get(s, "getAttribute") === "function"
    ? (s as ScriptAttributeReader)
    : null;
}

export function getSafeAppendTarget(): { appendChild(node: Node): void } | null {
  for (const prop of ["head", "documentElement"] as const) {
    const t = readDocProp(prop);
    if (
      t !== null &&
      typeof t === "object" &&
      (typeof Node === "undefined" || t instanceof Node) &&
      typeof Reflect.get(t, "appendChild") === "function"
    ) {
      return t as { appendChild(node: Node): void };
    }
  }
  return null;
}

export function validateSameOriginAssetUrl(raw: string | null): string | null {
  if (raw === null) return null;
  const v = raw.trim();
  if (!v || BAD_CHARS.test(v)) return null;
  const hasOrigin =
    typeof location !== "undefined" &&
    (location.protocol === "http:" || location.protocol === "https:") &&
    location.origin !== "null";
  if (v.startsWith("/")) {
    if (v.startsWith("//")) return null;
    if (hasOrigin) {
      try {
        const u = new URL(v, location.origin);
        if (u.origin !== location.origin || u.username || u.password) return null;
      } catch {
        return null;
      }
    }
    return v;
  }
  if (!hasOrigin) return null;
  try {
    const u = new URL(v);
    return (u.protocol === "http:" || u.protocol === "https:") &&
      u.origin === location.origin &&
      !u.username &&
      !u.password
      ? u.href
      : null;
  } catch {
    return null;
  }
}
