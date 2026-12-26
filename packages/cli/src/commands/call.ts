import { createMcpToolkit } from "@talvy/benchmark";
import { z } from "zod";

export async function runCallCommand({ url, input, tool }: {
  readonly url: string;
  readonly input: string;
  readonly tool: string;
}) {
  const endpoint = new URL(url);
  const local = ["localhost", "127.0.0.1", "[::1]"].includes(endpoint.hostname);
  if (endpoint.username || endpoint.password ||
      (endpoint.protocol !== "https:" && !(local && endpoint.protocol === "http:"))) {
    throw new Error("Use HTTPS or a local HTTP endpoint without credentials in the URL.");
  }
  const args = z.record(z.string(), z.unknown()).parse(JSON.parse(input));
  const token = process.env["TALVY_TOKEN"];
  const cookie = process.env["TALVY_COOKIE"];
  const client = await createMcpToolkit({
    transport: "http", url,
    headers: token ? { authorization: `Bearer ${token}` } : cookie ? { cookie } : {},
  });
  try {
    const value = await client.callTool(tool, args);
    return { value, failed: client.getToolCalls()[0]?.isError === true };
  } finally {
    await client.close();
  }
}
