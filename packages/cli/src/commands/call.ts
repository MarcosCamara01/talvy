import { createMcpToolkit } from "@talvy/benchmark";
import { z } from "zod";

function callHeaders(): Record<string, string> {
  const token = process.env["TALVY_TOKEN"];
  const cookie = process.env["TALVY_COOKIE"];
  if (token) {
    if (!/^[A-Za-z0-9._~+/-]+=*$/.test(token)) throw new Error("Invalid TALVY_TOKEN.");
    return { authorization: `Bearer ${token}` };
  }
  if (!cookie) return {};
  if (/[^\x20-\x7e]/.test(cookie) || !cookie.split(";").every((part) => /^[^\s=;]+=[^;]*$/.test(part.trim()))) {
    throw new Error("Invalid TALVY_COOKIE.");
  }
  return { cookie };
}

export async function runCallCommand({ url, input, tool }: {
  readonly url: string;
  readonly input: string;
  readonly tool: string;
}) {
  const endpoint = URL.parse(url);
  if (!endpoint || !/^https?:\/\//i.test(url) || /[\s\\#\p{Cc}]/u.test(url)) {
    throw new Error("Invalid MCP URL.");
  }
  const local = ["localhost", "127.0.0.1", "[::1]"].includes(endpoint.hostname);
  if (endpoint.username || endpoint.password ||
      (endpoint.protocol !== "https:" && !(local && endpoint.protocol === "http:"))) {
    throw new Error("Use HTTPS or a local HTTP endpoint without credentials in the URL.");
  }
  let args: Record<string, unknown>;
  try {
    args = z.record(z.string(), z.unknown()).parse(JSON.parse(input));
  } catch {
    throw new Error("Tool arguments must be a JSON object.");
  }
  const headers = callHeaders();
  try {
    const client = await createMcpToolkit({ transport: "http", url: endpoint.href, headers });
    try {
      const value = await client.callTool(tool, args);
      if (!client.getToolCalls()[0]?.isError) return { value, failed: false };
      // A server error may repeat request headers. Keep only the retry warning and receipt.
      const committed = z.object({
        error: z.object({ committed: z.literal(true), receiptId: z.string().regex(/^rcpt_[\w-]+$/) }),
      }).safeParse(value);
      return { value: committed.data ?? { error: { message: "MCP tool failed." } }, failed: true };
    } finally {
      await client.close();
    }
  } catch {
    throw new Error("MCP call failed. Check the endpoint, credentials and tool name.");
  }
}
