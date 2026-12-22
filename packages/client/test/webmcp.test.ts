import { describe, expect, it, vi } from "vitest";
import { createTalvyClient, type TalvyClientTransport } from "../src/rpc.js";
import type { TalvyDiscoveryManifest } from "../src/protocol.js";
import {
  registerTalvyWebMcp,
  type BrowserModelContext,
  type WebMcpToolDefinition,
} from "../src/webmcp.js";

const sampleManifest: TalvyDiscoveryManifest = {
  schemaVersion: "1.0",
  name: "Talvy Store",
  description: "Demo catalog",
  endpoints: {
    rpc: "/api/talvy",
    mcp: "/api/mcp",
    manifest: "/.well-known/talvy.json",
  },
  capabilities: {
    zeroInferenceUi: true,
    twoTierConfirmation: true,
    lazyRelations: true,
    webMcp: true,
    mcp: true,
  },
  entities: [
    {
      name: "products",
      description: "Catalog products",
      key: "id",
      exposedFields: ["id", "name", "priceCents"],
      filters: ["category", "priceCents_lte", "name_contains"],
      orderBy: ["id:asc", "priceCents:asc", "priceCents:desc"],
      aggregates: ["count", "sum_priceCents"],
      lazyRelations: ["reviews"],
      actions: [
        {
          name: "addToCart",
          description: "Add product to cart",
          risk: "reversible",
          paramsSchema: {
            type: "object",
            properties: { quantity: { type: "integer" } },
          },
        },
        {
          name: "deleteProduct",
          description: "Delete product",
          risk: "irreversible",
          paramsSchema: {
            type: "object",
            properties: { reason: { type: "string" } },
            required: ["reason"],
          },
        },
      ],
    },
  ],
};

function createStubTransport() {
  const queryCalls: unknown[] = [];
  const expandCalls: unknown[] = [];
  const actCalls: unknown[] = [];
  const confirmCalls: unknown[] = [];

  const transport: TalvyClientTransport = {
    async query(req) {
      queryCalls.push(req);
      return {
        card: {
          kind: "talvy_card",
          entity: req.entity,
          query: req.params ?? {},
          rows: [{ id: 1, name: "Studio Headphones", priceCents: 14900 }],
          ids: [1],
          total: 1,
          aggregate: { kind: "count" },
          count: 1,
          ref: "ref_1",
        },
        sqlQueries: 1,
      };
    },
    async expand(req) {
      expandCalls.push(req);
      return {
        entity: req.entity,
        relations: req.relations,
        items: [{ id: 1, data: { reviews: [{ id: 10, rating: 5 }] } }],
        sqlQueries: 1,
      };
    },
    async act(req) {
      actCalls.push(req);
      if (req.action === "deleteProduct") {
        return {
          result: {
            status: "awaiting_human_confirmation",
            done: false,
            confirmation: {
              confirmationId: "conf_webmcp_1",
              entity: req.entity,
              action: req.action,
              summary: "Delete 1 product",
              ids: [1],
              total: null,
              expiresAt: "2026-12-22T14:00:00.000Z",
            },
          },
          sqlQueries: 1,
        };
      }
      return {
        result: {
          status: "executed",
          done: true,
          receiptId: "rcpt_1",
          entity: req.entity,
          action: req.action,
          ids: req.ids ?? [1],
          total: null,
        },
        sqlQueries: 1,
      };
    },
    async confirm(req) {
      confirmCalls.push(req);
      throw new Error("confirm should never be invoked automatically by WebMCP");
    },
    async getState() {
      return { state: {} };
    },
  };

  return { transport, queryCalls, expandCalls, actCalls, confirmCalls };
}

describe("@talvy/client/webmcp", () => {
  it("gracefully returns supported: false when navigator.modelContext is unavailable (SSR/unsupported browser)", async () => {
    const reg = await registerTalvyWebMcp({
      manifest: sampleManifest,
      modelContext: null,
    });
    expect(reg.supported).toBe(false);
    expect(reg.registeredTools).toEqual([]);
    expect(() => reg.dispose()).not.toThrow();
  });

  it("registers select, expand, and action tools via registerTool, delegates to TalvyClient RPC, preserves irreversible confirmation staging, and unregisters on dispose", async () => {
    const toolsByName = new Map<string, WebMcpToolDefinition>();
    const unregistered: string[] = [];

    const mockModelContext: BrowserModelContext = {
      registerTool(tool) {
        toolsByName.set(tool.name, tool);
      },
      unregisterTool(name) {
        unregistered.push(name);
        toolsByName.delete(name);
      },
    };

    const { transport, queryCalls, expandCalls, actCalls, confirmCalls } =
      createStubTransport();
    const client = createTalvyClient({ transport });

    const reg = await registerTalvyWebMcp({
      manifest: sampleManifest,
      client,
      modelContext: mockModelContext,
    });

    expect(reg.supported).toBe(true);
    expect(reg.registeredTools).toEqual([
      "products_select",
      "products_expand",
      "products_addToCart",
      "products_deleteProduct",
    ]);

    const selectTool = toolsByName.get("products_select");
    const expandTool = toolsByName.get("products_expand");
    const addTool = toolsByName.get("products_addToCart");
    const deleteTool = toolsByName.get("products_deleteProduct");

    expect(selectTool?.annotations).toEqual({
      readOnlyHint: true,
      destructiveHint: false,
    });
    expect(expandTool?.annotations).toEqual({
      readOnlyHint: true,
      destructiveHint: false,
    });
    expect(addTool?.annotations).toEqual({
      readOnlyHint: false,
      destructiveHint: false,
    });
    expect(deleteTool?.annotations).toEqual({
      readOnlyHint: false,
      destructiveHint: true,
    });

    const selectOut = await selectTool?.execute({ category: "audio" });
    expect(queryCalls).toEqual([{ entity: "products", params: { category: "audio" } }]);
    expect(selectOut).toMatchObject({ sqlQueries: 1 });

    const expandOut = await expandTool?.execute({
      ref: "ref_1",
      relations: ["reviews"],
      limitPerParent: 3,
    });
    expect(expandCalls).toEqual([
      { entity: "products", ref: "ref_1", relations: ["reviews"], limitPerParent: 3 },
    ]);
    expect(expandOut).toMatchObject({ entity: "products", sqlQueries: 1 });

    const addOut = await addTool?.execute({ ids: [1], params: { quantity: 2 } });
    expect(actCalls[0]).toEqual({
      entity: "products",
      action: "addToCart",
      ids: [1],
      params: { quantity: 2 },
    });
    expect(addOut).toMatchObject({ result: { status: "executed" } });

    // Irreversible action MUST remain server-staged and NEVER invoke client.confirm()
    const deleteOut = await deleteTool?.execute({
      ids: [1],
      params: { reason: "obsolete" },
    });
    expect(deleteOut).toMatchObject({
      result: { status: "awaiting_human_confirmation", done: false },
    });
    expect(confirmCalls).toEqual([]);

    reg.dispose();
    expect(unregistered).toEqual([
      "products_select",
      "products_expand",
      "products_addToCart",
      "products_deleteProduct",
    ]);
    expect(toolsByName.size).toBe(0);
  });

  it("supports provideContext fallback and fetches/validates manifestUrl strictly", async () => {
    let provided: readonly WebMcpToolDefinition[] = [];
    let cleared = false;

    const provideOnlyContext: BrowserModelContext = {
      provideContext({ tools }) {
        provided = tools;
      },
      clearContext() {
        cleared = true;
        provided = [];
      },
    };

    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === "https://store.example/.well-known/talvy.json") {
        return new Response(JSON.stringify(sampleManifest), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response("Not found", { status: 404 });
    });

    const reg = await registerTalvyWebMcp({
      baseUrl: "https://store.example",
      fetch: fetchMock,
      modelContext: provideOnlyContext,
    });

    expect(reg.supported).toBe(true);
    expect(provided.map((t) => t.name)).toEqual([
      "products_select",
      "products_expand",
      "products_addToCart",
      "products_deleteProduct",
    ]);

    reg.dispose();
    expect(cleared).toBe(true);

    // Reject invalid manifest payloads at boundary
    const badFetch = vi.fn(async () => {
      return new Response(JSON.stringify({ schemaVersion: "9.9", bad: true }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    });

    await expect(
      registerTalvyWebMcp({
        manifestUrl: "/.well-known/talvy.json",
        fetch: badFetch,
        modelContext: provideOnlyContext,
      }),
    ).rejects.toThrow(/failed schema validation/i);
  });
});
