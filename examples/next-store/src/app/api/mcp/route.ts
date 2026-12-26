import { validateOrigin } from "@talvy/next";
import { NextResponse } from "next/server";
import { createTalvyMcpHttpHandler } from "@talvy/mcp";
import { getServerTalvyContext } from "../../../talvy/auth";
import { getStoreRuntime } from "../../../talvy/runtime";

export const runtime = "nodejs";

async function handleMcpRequest(req: Request): Promise<Response> {
  if (!validateOrigin(req)) {
    return NextResponse.json({ error: { code: "FORBIDDEN", message: "Cross-origin request rejected" } }, { status: 403 });
  }
  const { runtime: talvyRuntime } = await getStoreRuntime();
  const handler = createTalvyMcpHttpHandler({
    name: "talvy-next-store",
    version: "0.1.0",
    runtime: talvyRuntime,
    getContext: getServerTalvyContext,
  });
  return handler(req);
}

export async function GET(req: Request): Promise<Response> {
  return handleMcpRequest(req);
}

export async function POST(req: Request): Promise<Response> {
  return handleMcpRequest(req);
}

export async function DELETE(req: Request): Promise<Response> {
  return handleMcpRequest(req);
}
