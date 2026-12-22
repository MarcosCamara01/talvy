import { createTalvyMcpHttpHandler } from "@talvy/mcp";
import { getServerTalvyContext } from "../../../talvy/auth";
import { getStoreRuntime } from "../../../talvy/runtime";

export const runtime = "nodejs";

async function handleMcpRequest(req: Request): Promise<Response> {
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
