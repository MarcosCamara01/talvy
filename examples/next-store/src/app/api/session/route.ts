import { validateOrigin } from "@talvy/next";
import { NextResponse } from "next/server";
import { z } from "zod";
import {
  buildSessionSetCookieHeader,
  getServerTalvyContext,
  mintSessionToken,
} from "../../../talvy/auth";

export const runtime = "nodejs";

const createSessionBodySchema = z.strictObject({});

export async function GET(req: Request): Promise<NextResponse> {
  const ctx = await getServerTalvyContext(req);
  if (ctx === null) {
    return NextResponse.json({ authenticated: false });
  }
  return NextResponse.json({
    authenticated: true,
    tenantId: ctx.tenantId,
    userId: ctx.userId,
    sessionId: ctx.sessionId,
  });
}

export async function POST(req: Request): Promise<NextResponse> {
  if (!validateOrigin(req)) {
    return NextResponse.json({ error: { code: "FORBIDDEN", message: "Cross-origin request rejected" } }, { status: 403 });
  }
  let rawBody: unknown = {};
  const rawText = await req.text();
  if (rawText.trim().length > 0) {
    try {
      rawBody = JSON.parse(rawText);
    } catch {
      return NextResponse.json(
        {
          error: {
            code: "INVALID_INPUT",
            message: "Invalid JSON request body",
          },
        },
        { status: 400 },
      );
    }
  }

  const parsed = createSessionBodySchema.safeParse(rawBody);
  if (!parsed.success) {
    return NextResponse.json(
      {
        error: {
          code: "INVALID_INPUT",
          message: "Invalid session creation payload",
        },
      },
      { status: 400 },
    );
  }

  const { token, ctx } = await mintSessionToken();
  const response = NextResponse.json({
    authenticated: true,
    tenantId: ctx.tenantId,
    userId: ctx.userId,
    sessionId: ctx.sessionId,
  });
  response.headers.append("set-cookie", buildSessionSetCookieHeader(token));
  return response;
}
