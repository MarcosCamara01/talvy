import { validateOrigin } from "@talvy/next";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { NextResponse } from "next/server";
import { createBaselineMcpServer } from "../../../benchmark/baseline-mcp-server";
import { getStoreDb } from "../../../db/client";
import { getServerTalvyContext } from "../../../talvy/auth";

export const runtime = "nodejs";

export async function POST(req: Request): Promise<Response> {
  if (!validateOrigin(req)) {
    return NextResponse.json({ error: { code: "FORBIDDEN", message: "Cross-origin request rejected" } }, { status: 403 });
  }
  const shopper = await getServerTalvyContext(req);
  if (shopper === null) {
    return NextResponse.json({ error: "Sign in first." }, { status: 401 });
  }
  const { db } = await getStoreDb();
  const server = await createBaselineMcpServer(db, shopper);
  const transport = new WebStandardStreamableHTTPServerTransport({ enableJsonResponse: true });
  await server.connect(transport);
  try {
    return await transport.handleRequest(req);
  } finally {
    await server.close();
  }
}
