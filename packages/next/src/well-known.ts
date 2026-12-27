import type { TalvyContext } from "@talvy/core";
import { createTalvyWellKnownFetchHandler, type TalvyWellKnownOptions } from "@talvy/core/http";
import { NextResponse, type NextRequest } from "next/server.js";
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
    if (req !== undefined) {
      const method = req.method.toUpperCase();
      if (method !== "GET" && method !== "HEAD") {
        return NextResponse.json(
          { error: { code: "INVALID_INPUT", message: "Method not allowed" } },
          {
            status: 405,
            headers: {
              allow: "GET, HEAD",
              "cache-control": "no-store",
              "content-type": "application/json; charset=utf-8",
              "x-content-type-options": "nosniff",
            },
          },
        );
      }
    }

    return toNextResponse(await answer(req));
  };
}
