import type { TalvyPublicErrorJson } from "@talvy/core";
import { toErrorResponse as toWebErrorResponse } from "@talvy/core/http";
import type { NextResponse } from "next/server.js";
import { toNextResponse } from "./response.js";

export { validateOrigin, type ValidateOriginOptions } from "@talvy/core/http";

export function toErrorResponse(error: unknown): NextResponse<TalvyPublicErrorJson> {
  return toNextResponse(toWebErrorResponse(error));
}
