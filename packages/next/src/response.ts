import { NextResponse } from "next/server.js";

export interface ToNextResponseOptions {
  readonly noStore?: boolean;
}

/** `NextResponse` adds `cookies` and the types that route handlers of existing apps rely on. */
export function toNextResponse<TBody = unknown>(
  response: Response,
  options?: ToNextResponseOptions,
): NextResponse<TBody> {
  const headers = new Headers(response.headers);
  headers.set("x-content-type-options", "nosniff");

  if (options?.noStore === true) {
    headers.set("cache-control", "no-store");
  }

  const contentType = headers.get("content-type");
  if (contentType !== null && contentType.trim().toLowerCase() === "application/json") {
    headers.set("content-type", "application/json; charset=utf-8");
  }

  return new NextResponse<TBody>(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}
