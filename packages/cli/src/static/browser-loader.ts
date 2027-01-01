(() => {
  const d = typeof document < "u" ? document : null;
  const l = typeof location < "u" ? location : null;
  if (!d || !l) return;
  try {
    if (new URLSearchParams(l.search).getAll("talvy_ui").includes("human")) return;
  } catch {}
  const okCtx = (c: unknown): boolean =>
    !!c &&
    typeof c === "object" &&
    (typeof Reflect.get(c, "registerTool") === "function" ||
      typeof Reflect.get(c, "provideContext") === "function");
  const n = typeof navigator < "u" ? navigator : null;
  if (!(n?.webdriver === true || okCtx(Reflect.get(d, "modelContext")) || (n && okCtx(Reflect.get(n, "modelContext"))))) {
    return;
  }
  const prop = (k: "currentScript" | "head" | "documentElement"): unknown => {
    try {
      const g = typeof Document < "u" ? Object.getOwnPropertyDescriptor(Document.prototype, k)?.get : null;
      return typeof g === "function" ? g.call(d) : Reflect.get(d, k);
    } catch {
      return null;
    }
  };
  const s = prop("currentScript");
  const cur =
    typeof HTMLScriptElement < "u"
      ? s instanceof HTMLScriptElement
        ? s
        : null
      : s && typeof s === "object" && typeof Reflect.get(s, "getAttribute") === "function"
        ? (s as { getAttribute(name: string): string | null })
        : null;
  const safe = (raw: string | null): string | null | undefined => {
    if (raw === null) return undefined;
    const v = raw.trim();
    if (!v) return undefined;
    if (/[\\\u0000-\u001f\u007f]/.test(v)) return null;
    const http = (l.protocol === "http:" || l.protocol === "https:") && l.origin !== "null";
    if (v[0] === "/") {
      if (v[1] === "/") return null;
      if (http) {
        try {
          const u = new URL(v, l.origin);
          if (u.origin !== l.origin || u.username || u.password) return null;
        } catch {
          return null;
        }
      }
      return v;
    }
    if (!http) return null;
    try {
      const u = new URL(v);
      return (u.protocol === "http:" || u.protocol === "https:") &&
        u.origin === l.origin &&
        !u.username &&
        !u.password
        ? u.href
        : null;
    } catch {
      return null;
    }
  };
  const rt = safe(cur?.getAttribute("data-talvy-runtime") ?? null);
  const mf = safe(cur?.getAttribute("data-talvy-manifest") ?? null);
  const ix = safe(cur?.getAttribute("data-talvy-index") ?? null);
  if (rt === null || mf === null || ix === null) return;
  const tgt = [prop("head"), prop("documentElement")].find(
    (t): t is Node =>
      !!t &&
      typeof t === "object" &&
      (typeof Node > "u" || t instanceof Node) &&
      typeof Reflect.get(t, "appendChild") === "function",
  );
  if (!tgt) return;
  const el = d.createElement("script");
  el.src = rt ?? "/talvy/runtime.js";
  el.defer = true;
  if (mf) el.setAttribute("data-talvy-manifest", mf);
  if (ix) el.setAttribute("data-talvy-index", ix);
  tgt.appendChild(el);
})();
