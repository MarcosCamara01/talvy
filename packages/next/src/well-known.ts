import type { TalvyContext } from "@talvy/core";
import { createTalvyWellKnownFetchHandler, type TalvyWellKnownOptions } from "@talvy/core/http";
import type { NextRequest, NextResponse } from "next/server.js";
import { toNextResponse } from "./response.js";

export type TalvyWellKnownHandlerOptions<TCtx extends TalvyContext = TalvyContext> =
  TalvyWellKnownOptions<TCtx>;

export type TalvyWellKnownHandler = (
  req?: NextRequest | Request,
) => Promise<NextResponse> | NextResponse;

export function createTalvyWellKnownHandler<TCtx extends TalvyContext = TalvyContext>(
  options: TalvyWellKnownHandlerOptions<TCtx>,
): TalvyWellKnownHandler {
  const answer = createTalvyWellKnownFetchHandler(options);
  return async function GET(req) {
    return toNextResponse(await answer(req));
  };
}
