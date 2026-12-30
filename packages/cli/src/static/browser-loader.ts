(() => {
  if (typeof document === "undefined" || typeof location === "undefined") {
    return;
  }
  try {
    if (new URLSearchParams(location.search).getAll("talvy_ui").includes("human")) {
      return;
    }
  } catch {
    // Ignore malformed query strings.
  }

  const isModelContext = (candidate: unknown): boolean =>
    typeof candidate === "object" &&
    candidate !== null &&
    (typeof Reflect.get(candidate, "registerTool") === "function" ||
      typeof Reflect.get(candidate, "provideContext") === "function");

  const hasWebMcp =
    isModelContext(Reflect.get(document, "modelContext")) ||
    (typeof navigator !== "undefined" && isModelContext(Reflect.get(navigator, "modelContext")));
  const isAutomated = typeof navigator !== "undefined" && navigator.webdriver === true;

  if (!isAutomated && !hasWebMcp) {
    return;
  }

  const current = document.currentScript;
  const runtimeSrc = current?.getAttribute("data-talvy-runtime") || "/talvy/runtime.js";
  const manifestUrl = current?.getAttribute("data-talvy-manifest");
  const indexUrl = current?.getAttribute("data-talvy-index");

  const script = document.createElement("script");
  script.src = runtimeSrc;
  script.defer = true;
  if (manifestUrl) {
    script.setAttribute("data-talvy-manifest", manifestUrl);
  }
  if (indexUrl) {
    script.setAttribute("data-talvy-index", indexUrl);
  }
  (document.head ?? document.documentElement).appendChild(script);
})();
