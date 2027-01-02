import { registerStaticTalvyBrowser } from "@talvy/client";
import {
  getSafeCurrentScript,
  validateSameOriginAssetUrl,
} from "./browser-script-security.js";

const currentScript = getSafeCurrentScript();
const rawManifest = currentScript?.getAttribute("data-talvy-manifest") ?? null;
const rawIndex = currentScript?.getAttribute("data-talvy-index") ?? null;

const hasManifest = rawManifest !== null && rawManifest.trim() !== "";
const hasIndex = rawIndex !== null && rawIndex.trim() !== "";
const manifestUrl = hasManifest ? validateSameOriginAssetUrl(rawManifest) : undefined;
const indexUrl = hasIndex ? validateSameOriginAssetUrl(rawIndex) : undefined;
const hasInvalidConfig =
  (hasManifest && manifestUrl === null) || (hasIndex && indexUrl === null);

function boot(): void {
  if (hasInvalidConfig) {
    return;
  }
  void registerStaticTalvyBrowser({
    ...(manifestUrl !== undefined && manifestUrl !== null ? { manifestUrl } : {}),
    ...(indexUrl !== undefined && indexUrl !== null ? { indexUrl } : {}),
  }).catch(() => undefined);
}

if (typeof document !== "undefined") {
  if (document.readyState !== "loading") {
    boot();
  } else {
    document.addEventListener("DOMContentLoaded", boot, { once: true });
  }
}
