import { createMemorySessionStore, createSourceEntity, createTalvyRuntime } from "@talvy/core";
import { expect, it } from "vitest";
import { z } from "zod";
import { createTalvyMcpHttpHandler } from "../src/index.js";

const notes = createSourceEntity({
  name: "notes",
  schema: z.object({ id: z.string() }),
  expose: ["id"],
  source: { list: async () => [{ id: "n1" }] },
});
const handler = createTalvyMcpHttpHandler({
  name: "notes",
  version: "1.0.0",
  runtime: createTalvyRuntime({ entities: [notes], store: createMemorySessionStore() }),
  getContext: () => ({ tenantId: "acme", userId: "eve", sessionId: "mcp", roles: [] }),
});
const send = (body: string) =>
  handler(
    new Request("https://notes.test/api/mcp", {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
      body,
    }),
  );
const call = (id: number) => ({
  jsonrpc: "2.0",
  id,
  method: "tools/call",
  params: { name: "talvy_query", arguments: { entity: "notes" } },
});

it("answers a batch of ten calls and refuses a larger one", async () => {
  const ten = Array.from({ length: 10 }, (_, id) => call(id));
  expect(await (await send(JSON.stringify(ten))).json()).toHaveLength(10);
  expect((await send(JSON.stringify([...ten, call(10)]))).status).toBe(400);
});

it("answers a batch that cancels its own call", async () => {
  const response = await send(
    JSON.stringify([call(1), { jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: 1 } }]),
  );
  expect(await response.json()).toMatchObject({ id: 1, result: { structuredContent: { count: 1 } } });
}, 2_000);

it("refuses a body over 1 MiB and leaves invalid JSON to the protocol", async () => {
  expect((await send(JSON.stringify({ ...call(1), padding: "x".repeat(1024 ** 2) }))).status).toBe(413);
  expect(await (await send("{")).json()).toMatchObject({ error: { code: -32700 } });
});
