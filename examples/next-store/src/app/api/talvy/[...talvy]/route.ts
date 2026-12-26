import { createTalvyHandler, type TalvyNextRouteContext } from "@talvy/next";
import { TALVY_ROUTES, TALVY_SOURCE_HEADER, TALVY_WEBMCP_SOURCE } from "@talvy/client/protocol";
import { NextResponse, type NextRequest } from "next/server";
import { getServerTalvyContext } from "../../../../talvy/auth";
import { getStoreRuntime } from "../../../../talvy/runtime";

export const runtime = "nodejs";

async function buildHandler() {
  const { runtime: talvyRuntime, getLiveState } = await getStoreRuntime();

  return createTalvyHandler({
    runtime: talvyRuntime,
    getContext: (req) => getServerTalvyContext(req),
    getLiveState: (ctx) => getLiveState(ctx),
    afterActionCard: async (ctx, entity) => {
      if (entity === "cartItems") {
        const refreshed = await talvyRuntime.query(
          ctx,
          "cartItems",
          {},
          { actor: "human", recordUiEvent: false },
        );
        return refreshed.card;
      }
      if (entity === "products") {
        const refreshed = await talvyRuntime.query(
          ctx,
          "products",
          { limit: 8 },
          { actor: "human", recordUiEvent: false },
        );
        return refreshed.card;
      }
      return undefined;
    },
  });
}

export async function GET(
  req: NextRequest,
  routeCtx: TalvyNextRouteContext,
): Promise<NextResponse> {
  const handler = await buildHandler();
  return handler.GET(req, routeCtx);
}

export async function POST(
  req: NextRequest,
  routeCtx: TalvyNextRouteContext,
): Promise<NextResponse> {
  const { talvy } = await routeCtx.params;
  const source = req.headers.get(TALVY_SOURCE_HEADER)?.trim().toLowerCase();
  if (talvy?.[0] === TALVY_ROUTES.confirm && source === TALVY_WEBMCP_SOURCE) {
    return NextResponse.json(
      { error: { code: "FORBIDDEN", message: "A shopper must confirm this action" } },
      { status: 403 },
    );
  }
  const handler = await buildHandler();
  return handler.POST(req, routeCtx);
}
