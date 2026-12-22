import { createTalvyHandler, type TalvyNextRouteContext } from "@talvy/next";
import type { NextRequest, NextResponse } from "next/server";
import { createCatalogDemo } from "../../../../demo/runtime";

export async function POST(req: NextRequest, route: TalvyNextRouteContext): Promise<NextResponse> {
  const demo = await createCatalogDemo();
  const handler = createTalvyHandler({
    runtime: demo.runtime,
    getContext: () => demo.ctx,
    getLiveState: () => ({ sql: demo.sql }),
  });
  return handler.POST(req, route);
}
