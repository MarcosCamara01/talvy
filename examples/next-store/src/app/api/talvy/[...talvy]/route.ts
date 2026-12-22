import { createTalvyHandler, type TalvyNextRouteContext } from "@talvy/next";
import type { NextRequest, NextResponse } from "next/server";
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
  const handler = await buildHandler();
  return handler.POST(req, routeCtx);
}
