import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createMemorySessionStore, createSourceEntity, createTalvyRuntime, defineAction } from "@talvy/core";
import { expect, it } from "vitest";
import { z } from "zod";
import { createTalvyMcpServer } from "../src/index.js";

it("tells the agent that an action ran when it returned a bigint", async () => {
  const orders = createSourceEntity({
    name: "orders",
    schema: z.object({ id: z.string() }),
    expose: ["id"],
    source: { list: async () => [{ id: "o1" }] },
    actions: {
      refund: defineAction({
        risk: "reversible",
        params: {},
        authorize: () => true,
        execute: async () => ({ id: 9007199254740993n }),
      }),
    },
  });
  const server = createTalvyMcpServer({
    name: "shop",
    version: "1.0.0",
    runtime: createTalvyRuntime({ entities: [orders], store: createMemorySessionStore() }),
    resolveContext: () => ({ tenantId: "acme", userId: "ana", sessionId: "s1", roles: [] }),
  });
  const client = new Client({ name: "agent", version: "1.0.0" });
  const [left, right] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(left), client.connect(right)]);

  const result = await client.callTool({ name: "talvy_act", arguments: { entity: "orders", action: "refund", ids: ["o1"] } });

  expect(result.structuredContent).toMatchObject({ status: "executed", data: { id: "9007199254740993" } });
});
