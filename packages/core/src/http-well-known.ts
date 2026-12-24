import {
  talvyDiscoveryManifestSchema,
  type TalvyDiscoveryManifest,
} from "./discovery-schema.js";
import { createDiscoveryManifest, type CreateDiscoveryManifestOptions } from "./discovery.js";
import type { TalvyRuntime } from "./runtime.js";
import type { TalvyContext } from "./types.js";

const DEFAULT_CACHE_CONTROL = "public, max-age=60, stale-while-revalidate=300";

export type TalvyWellKnownOptions<TCtx extends TalvyContext = TalvyContext> =
  | ({
      readonly runtime: TalvyRuntime<TCtx>;
      readonly cacheControl?: string;
    } & CreateDiscoveryManifestOptions<TCtx>)
  | {
      readonly manifest: TalvyDiscoveryManifest;
      readonly cacheControl?: string;
    };

/** Serves the discovery manifest. Mount it on `GET /.well-known/talvy.json`. It is public, so it never sees a session. */
export function createTalvyWellKnownFetchHandler<TCtx extends TalvyContext = TalvyContext>(
  options: TalvyWellKnownOptions<TCtx>,
): (req?: Request) => Promise<Response> {
  const manifest: TalvyDiscoveryManifest =
    "manifest" in options
      ? talvyDiscoveryManifestSchema.parse(options.manifest)
      : createDiscoveryManifest(options.runtime, options);
  const body = JSON.stringify(manifest);
  const headers = {
    "content-type": "application/json; charset=utf-8",
    "cache-control": options.cacheControl ?? DEFAULT_CACHE_CONTROL,
  };
  return async () => new Response(body, { headers });
}
