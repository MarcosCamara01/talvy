import { once } from "node:events";
import { createServer } from "node:http";
import { text } from "node:stream/consumers";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { ClientCapabilities } from "@modelcontextprotocol/sdk/types.js";
import { onTestFinished } from "vitest";

export async function listen(handler: (request: Request) => Promise<Response>) {
  const server = createServer(async (req, res) => {
    const abort = new AbortController();
    res.on("close", () => abort.abort());
    try {
      const headers = new Headers();
      for (const [name, values] of Object.entries(req.headersDistinct)) {
        for (const value of values ?? []) headers.append(name, value);
      }
      const response = await handler(new Request(url, {
        method: req.method ?? "GET",
        headers,
        signal: abort.signal,
        ...(req.method === "POST" ? { body: await text(req) } : {}),
      }));
      res.writeHead(response.status, Object.fromEntries(response.headers));
      res.flushHeaders();
      if (response.body) {
        const reader = response.body.getReader();
        for (let chunk = await reader.read(); !chunk.done; chunk = await reader.read()) {
          res.write(chunk.value);
        }
      }
      res.end();
    } catch (error) {
      res.destroy(error instanceof Error ? error : undefined);
    }
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  onTestFinished(async () => {
    server.close();
    server.closeAllConnections();
    await once(server, "close");
  });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Missing HTTP port");
  const url = new URL(`http://127.0.0.1:${address.port}/mcp`);

  async function connect(token: string, capabilities: ClientCapabilities = {}) {
    const client = new Client({ name: "test", version: "1" }, { capabilities });
    onTestFinished(() => client.close());
    await client.connect(new StreamableHTTPClientTransport(url, {
      requestInit: { headers: { authorization: `Bearer ${token}` } },
    }));
    return client;
  }
  return { url, connect };
}
