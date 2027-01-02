(() => {
  const d = typeof document < "u" ? document : null;
  const l = typeof location < "u" ? location : null;
  if (!d || !l) return;
  try {
    if (new URLSearchParams(l.search).getAll("talvy_ui").includes("human")) return;
  } catch {}
  const R = Reflect.get;
  const fn = (x: unknown): boolean => typeof x === "function";
  const isNode = (x: unknown): boolean => {
    try {
      return typeof Node === "function" && x instanceof Node;
    } catch {
      return false;
    }
  };
  const prop = (k: "modelContext" | "currentScript" | "head" | "documentElement"): unknown => {
    try {
      const g =
        typeof Document === "function"
          ? Object.getOwnPropertyDescriptor(Document.prototype, k)?.get
          : null;
      return fn(g) ? (g as () => unknown).call(d) : R(d, k);
    } catch {
      return null;
    }
  };
  const okCtx = (c: unknown): boolean => {
    try {
      return (
        !!c &&
        typeof c === "object" &&
        !isNode(c) &&
        typeof R(c, "nodeType") !== "number" &&
        (fn(R(c, "registerTool")) || fn(R(c, "provideContext")))
      );
    } catch {
      return false;
    }
  };
  const n = typeof navigator < "u" ? navigator : null;
  const navCtx = (): unknown => {
    try {
      return n ? R(n, "modelContext") : null;
    } catch {
      return null;
    }
  };
  if (!(n?.webdriver === true || okCtx(prop("modelContext")) || okCtx(navCtx()))) {
    return;
  }
  const s = prop("currentScript");
  const cur = (() => {
    try {
      if (typeof HTMLScriptElement === "function") return s instanceof HTMLScriptElement ? s : null;
    } catch {}
    return s && typeof s === "object" && fn(R(s, "getAttribute"))
      ? (s as { getAttribute(name: string): string | null })
      : null;
  })();
  const http = (l.protocol === "http:" || l.protocol === "https:") && l.origin !== "null";
  const safe = (raw: string | null): string | null | undefined => {
    if (raw === null) return undefined;
    const v = raw.trim();
    if (!v) return undefined;
    if (/[\\\u0000-\u001f\u007f]/.test(v)) return null;
    const rel = v[0] === "/";
    if (rel && v[1] === "/") return null;
    if (!http) return rel ? v : null;
    try {
      const u = rel ? new URL(v, l.origin) : new URL(v);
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
      (typeof Node !== "function" || isNode(t)) &&
      fn(R(t, "appendChild")),
  );
  if (!tgt) return;
  const el = d.createElement("script");
  el.src = rt ?? (http ? `${l.origin}/talvy/runtime.js` : "/talvy/runtime.js");
  el.defer = true;
  if (mf) el.setAttribute("data-talvy-manifest", mf);
  if (ix) el.setAttribute("data-talvy-index", ix);
  tgt.appendChild(el);
})();
