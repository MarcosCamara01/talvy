import { registerStaticTalvyBrowser } from "@talvy/client";

const currentScript =
  typeof document !== "undefined" ? document.currentScript : null;
const manifestUrl = currentScript?.getAttribute("data-talvy-manifest") ?? undefined;
const indexUrl = currentScript?.getAttribute("data-talvy-index") ?? undefined;

function boot(): void {
  void registerStaticTalvyBrowser({
    ...(manifestUrl !== undefined && manifestUrl !== "" ? { manifestUrl } : {}),
    ...(indexUrl !== undefined && indexUrl !== "" ? { indexUrl } : {}),
  }).catch(() => undefined);
}

if (typeof document !== "undefined") {
  if (document.readyState !== "loading") {
    boot();
  } else {
    document.addEventListener("DOMContentLoaded", boot, { once: true });
  }
}
