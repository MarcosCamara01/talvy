import { afterEach, describe, expect, it, vi } from "vitest";
import { createTalvyClient, type TalvyClientTransport } from "../src/rpc.js";
import {
  TALVY_SOURCE_HEADER,
  TALVY_WEBMCP_SOURCE,
  type TalvyDiscoveryManifest,
} from "../src/protocol.js";
import {
  TALVY_CONFIRMATION_REQUIRED_EVENT,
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
  const queryCalls: Array<{ readonly req: unknown; readonly options: unknown }> = [];
  const expandCalls: Array<{ readonly req: unknown; readonly options: unknown }> = [];
  const actCalls: Array<{ readonly req: unknown; readonly options: unknown }> = [];
  const confirmCalls: unknown[] = [];

  const transport: TalvyClientTransport = {
    async query(req, options) {
      queryCalls.push({ req, options });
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
    async expand(req, options) {
      expandCalls.push({ req, options });
      return {
        entity: req.entity,
        relations: req.relations,
        items: [{ id: 1, data: { reviews: [{ id: 10, rating: 5 }] } }],
        sqlQueries: 1,
      };
    },
    async act(req, options) {
      actCalls.push({ req, options });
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

/** What Chrome 152 and later expose: tools leave through an AbortSignal, and registering returns a promise. */
function createChromeModelContext(options: { readonly rejectAt?: number } = {}) {
  const tools = new Map<string, WebMcpToolDefinition>();
  const context: BrowserModelContext = {
    async registerTool(tool, registerOptions) {
      if (tools.size === options.rejectAt) {
        throw new Error("Simulated asynchronous registration failure");
      }
      tools.set(tool.name, tool);
      registerOptions?.signal?.addEventListener("abort", () => tools.delete(tool.name));
    },
  };
  return { context, tools };
}

const ALL_TOOL_NAMES = [
  "products_select",
  "products_expand",
  "products_addToCart",
  "products_deleteProduct",
];

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("@talvy/client/webmcp", () => {
  it("registers on document.modelContext, ignores the removed navigator name, and takes its tools back on dispose", async () => {
    const current = createChromeModelContext();
    const removed = createChromeModelContext();
    vi.stubGlobal("document", { modelContext: current.context });
    vi.stubGlobal("navigator", { modelContext: removed.context });

    const reg = await registerTalvyWebMcp({
      manifest: sampleManifest,
      client: createTalvyClient({ transport: createStubTransport().transport }),
    });

    expect(reg.supported).toBe(true);
    expect(reg.registeredTools).toEqual(ALL_TOOL_NAMES);
    expect([...current.tools.keys()]).toEqual(ALL_TOOL_NAMES);
    expect(removed.tools.size).toBe(0);

    reg.dispose();
    expect(current.tools.size).toBe(0);
    expect(() => reg.dispose()).not.toThrow();
  });

  it("still uses navigator.modelContext in browsers that only have the old name", async () => {
    const old = createChromeModelContext();
    vi.stubGlobal("document", {});
    vi.stubGlobal("navigator", { modelContext: old.context });

    const reg = await registerTalvyWebMcp({
      manifest: sampleManifest,
      client: createTalvyClient({ transport: createStubTransport().transport }),
    });

    expect(reg.supported).toBe(true);
    expect([...old.tools.keys()]).toEqual(ALL_TOOL_NAMES);
  });

  it("reports a registration that fails asynchronously and leaves no tool behind", async () => {
    const failing = createChromeModelContext({ rejectAt: 2 });

    await expect(
      registerTalvyWebMcp({
        manifest: sampleManifest,
        client: createTalvyClient({ transport: createStubTransport().transport }),
        modelContext: failing.context,
      }),
    ).rejects.toThrow("Simulated asynchronous registration failure");
    expect(failing.tools.size).toBe(0);
  });

  it("gracefully returns supported: false when the page has no model context (SSR/unsupported browser)", async () => {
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

    const confirmationCallbacks: unknown[] = [];
    const confirmationEvents: unknown[] = [];
    const eventTarget = new EventTarget();
    const originalDispatchDescriptor = Object.getOwnPropertyDescriptor(
      globalThis,
      "dispatchEvent",
    );
    Object.defineProperty(globalThis, "dispatchEvent", {
      configurable: true,
      writable: true,
      value: (event: Event) => eventTarget.dispatchEvent(event),
    });
    const onWindowEvent = (event: Event) => {
      if (event instanceof CustomEvent) {
        confirmationEvents.push(event.detail);
      }
    };
    eventTarget.addEventListener(TALVY_CONFIRMATION_REQUIRED_EVENT, onWindowEvent);

    const reg = await registerTalvyWebMcp({
      manifest: sampleManifest,
      client,
      modelContext: mockModelContext,
      onConfirmationRequired: (conf) => confirmationCallbacks.push(conf),
    });

    try {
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

      expect(selectTool?.inputSchema).toMatchObject({
        properties: { offset: { type: "integer", minimum: 0, maximum: 10_000 } },
      });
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

      const expectedWebMcpOpts = {
        headers: { [TALVY_SOURCE_HEADER]: TALVY_WEBMCP_SOURCE },
      };

      const selectOut = await selectTool?.execute({ category: "audio" });
      expect(queryCalls).toEqual([
        {
          req: { entity: "products", params: { category: "audio" } },
          options: expectedWebMcpOpts,
        },
      ]);
      expect(selectOut).toMatchObject({ sqlQueries: 1 });

      const expandOut = await expandTool?.execute({
        ref: "ref_1",
        relations: ["reviews"],
        limitPerParent: 3,
      });
      expect(expandCalls).toEqual([
        {
          req: {
            entity: "products",
            ref: "ref_1",
            relations: ["reviews"],
            limitPerParent: 3,
          },
          options: expectedWebMcpOpts,
        },
      ]);
      expect(expandOut).toMatchObject({ entity: "products", sqlQueries: 1 });

      const addOut = await addTool?.execute({ ids: [1], params: { quantity: 2 } });
      expect(actCalls[0]).toEqual({
        req: {
          entity: "products",
          action: "addToCart",
          ids: [1],
          params: { quantity: 2 },
        },
        options: expectedWebMcpOpts,
      });
      expect(addOut).toMatchObject({ result: { status: "executed" } });

      // Irreversible action MUST remain server-staged, notify host UI, and NEVER auto-confirm
      const deleteOut = await deleteTool?.execute({
        ids: [1],
        params: { reason: "obsolete" },
      });
      expect(deleteOut).toMatchObject({
        result: { status: "awaiting_human_confirmation", done: false },
      });
      expect(confirmCalls).toEqual([]);
      expect(confirmationCallbacks).toHaveLength(1);
      expect(confirmationCallbacks[0]).toMatchObject({
        confirmationId: "conf_webmcp_1",
      });
      expect(confirmationEvents).toHaveLength(1);
      expect(confirmationEvents[0]).toMatchObject({
        confirmationId: "conf_webmcp_1",
      });

      reg.dispose();
      expect(unregistered).toEqual([
        "products_select",
        "products_expand",
        "products_addToCart",
        "products_deleteProduct",
      ]);
      expect(toolsByName.size).toBe(0);
    } finally {
      eventTarget.removeEventListener(TALVY_CONFIRMATION_REQUIRED_EVENT, onWindowEvent);
      if (originalDispatchDescriptor !== undefined) {
        Object.defineProperty(globalThis, "dispatchEvent", originalDispatchDescriptor);
      } else {
        Reflect.deleteProperty(globalThis, "dispatchEvent");
      }
    }
  });

  it("rolls back already-registered tools if registerTool throws partway and never calls clearContext() on dispose", async () => {
    const registered: string[] = [];
    const unregistered: string[] = [];
    const failingContext: BrowserModelContext = {
      registerTool(tool) {
        if (registered.length === 2) {
          throw new Error("Simulated registration failure");
        }
        registered.push(tool.name);
      },
      unregisterTool(name) {
        unregistered.push(name);
      },
    };

    const { transport } = createStubTransport();
    const client = createTalvyClient({ transport });

    await expect(
      registerTalvyWebMcp({
        manifest: sampleManifest,
        client,
        modelContext: failingContext,
      }),
    ).rejects.toThrow("Simulated registration failure");

    // Rolled back in reverse order
    expect(unregistered).toEqual(["products_expand", "products_select"]);
  });

  it("supports provideContext fallback and fetches/validates manifestUrl strictly", async () => {
    const provideCalls: Array<readonly WebMcpToolDefinition[]> = [];
    let cleared = false;

    const provideOnlyContext: BrowserModelContext = {
      provideContext({ tools }) {
        provideCalls.push(tools);
      },
      clearContext() {
        cleared = true;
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
    expect(provideCalls).toHaveLength(1);
    expect(provideCalls[0]?.map((t) => t.name)).toEqual([
      "products_select",
      "products_expand",
      "products_addToCart",
      "products_deleteProduct",
    ]);

    reg.dispose();
    // Clears provided tools via provideContext({ tools: [] }) and never calls clearContext().
    expect(provideCalls).toHaveLength(2);
    expect(provideCalls[1]).toEqual([]);
    expect(cleared).toBe(false);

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
