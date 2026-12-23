import {
  createDiscoveryManifest,
  talvyDiscoveryManifestSchema,
  type CreateDiscoveryManifestOptions,
  type TalvyContext,
  type TalvyDiscoveryManifest,
  type TalvyRuntime,
} from "@talvy/core";
import { NextResponse, type NextRequest } from "next/server.js";
import { toErrorResponse } from "./security.js";

const DEFAULT_CACHE_CONTROL =
  "public, max-age=60, stale-while-revalidate=300";

export type TalvyWellKnownHandlerOptions<TCtx extends TalvyContext = TalvyContext> =
  | ({
      readonly runtime: TalvyRuntime<TCtx>;
      readonly cacheControl?: string;
    } & CreateDiscoveryManifestOptions<TCtx>)
  | {
      readonly manifest: TalvyDiscoveryManifest;
      readonly cacheControl?: string;
    };

export type TalvyWellKnownHandler = (
  req?: NextRequest | Request,
) => Promise<NextResponse> | NextResponse;

export function createTalvyWellKnownHandler<TCtx extends TalvyContext = TalvyContext>(
  options: TalvyWellKnownHandlerOptions<TCtx>,
): TalvyWellKnownHandler {
  const cacheControl = options.cacheControl ?? DEFAULT_CACHE_CONTROL;

  const manifest: TalvyDiscoveryManifest =
    "manifest" in options
      ? talvyDiscoveryManifestSchema.parse(options.manifest)
      : createDiscoveryManifest(options.runtime, options);

  const serializedBody = JSON.stringify(manifest);

  return function GET(): NextResponse {
    try {
      return new NextResponse(serializedBody, {
        status: 200,
        headers: {
          "content-type": "application/json; charset=utf-8",
          "cache-control": cacheControl,
        },
      });
    } catch (error) {
      return toErrorResponse(error);
    }
  };
}
