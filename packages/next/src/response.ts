import { NextResponse } from "next/server.js";

/** `NextResponse` adds `cookies` and the types that route handlers of existing apps rely on. */
export function toNextResponse<TBody = unknown>(response: Response): NextResponse<TBody> {
  return new NextResponse<TBody>(response.body, response);
}
