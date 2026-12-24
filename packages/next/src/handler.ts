import type { TalvyContext } from "@talvy/core";
import { answerTalvyRequest, type TalvyFetchHandlerConfig } from "@talvy/core/http";
import type { NextRequest, NextResponse } from "next/server.js";
import { toNextResponse } from "./response.js";

export interface TalvyNextRouteContext {
  readonly params: Promise<{
    readonly talvy?: readonly string[] | undefined;
  }>;
}

export interface TalvyNextHandlerConfig<TCtx extends TalvyContext>
  extends TalvyFetchHandlerConfig<TCtx, NextRequest> {}

export interface TalvyNextHandler {
  readonly GET: (
    req: NextRequest,
    routeCtx: TalvyNextRouteContext,
  ) => Promise<NextResponse>;
  readonly POST: (
    req: NextRequest,
    routeCtx: TalvyNextRouteContext,
  ) => Promise<NextResponse>;
}

/** The client API for `app/api/talvy/[...talvy]/route.ts`. Outside Next.js, use `createTalvyFetchHandler`. */
export function createTalvyHandler<TCtx extends TalvyContext>(
  config: TalvyNextHandlerConfig<TCtx>,
): TalvyNextHandler {
  const answer = async (
    req: NextRequest,
    { params }: TalvyNextRouteContext,
  ): Promise<NextResponse> => {
    const { talvy } = await params;
    const segment = Array.isArray(talvy) && talvy.length === 1 ? talvy[0] : undefined;
    return toNextResponse(await answerTalvyRequest(config, req, segment));
  };
  return { GET: answer, POST: answer };
}
