import { TalvyError } from "@talvy/core/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import {
  createClientActionDiscoveryManifest,
  createClientActionRegistry,
  createClientActionsFetch,
  defineClientAction,
} from "../src/client-actions.js";
import { createTalvyClient, type TalvyClientTransport } from "../src/rpc.js";
import {
  STANDALONE_ENTITY,
  TALVY_SOURCE_HEADER,
  TALVY_WEBMCP_SOURCE,
  type TalvyDiscoveryManifest,
} from "../src/protocol.js";
import * as clientRoot from "../src/index.js";
import * as webmcpEntry from "../src/webmcp.js";
import {
  TALVY_CONFIRMATION_REQUIRED_EVENT,
  getModelContext,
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
              approvalUrl: "javascript:bad",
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

/**
 * What Chrome 152 and later expose. Tools leave through an AbortSignal, registering takes a moment, and a second tool
 * with the same name is refused.
 */
function createChromeModelContext(options: { readonly rejectAt?: number } = {}) {
  const tools = new Map<string, WebMcpToolDefinition>();
  const context: BrowserModelContext = {
    async registerTool(tool, registerOptions) {
      if (tools.size === options.rejectAt) {
        throw new Error("Simulated asynchronous registration failure");
      }
      if (tools.has(tool.name)) {
        throw new DOMException("Duplicate tool name", "InvalidStateError");
      }
      tools.set(tool.name, tool);
      registerOptions?.signal?.addEventListener("abort", () => tools.delete(tool.name));
      await new Promise((resolve) => setTimeout(resolve));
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

  it("lets an effect that is cleaned up and runs again keep its tools, as in React strict mode", async () => {
    const page = createChromeModelContext();
    const fetchManifest = vi.fn(async () => Response.json(sampleManifest));
    const register = (signal: AbortSignal) =>
      registerTalvyWebMcp({
        fetch: fetchManifest,
        client: createTalvyClient({ transport: createStubTransport().transport }),
        modelContext: page.context,
        signal,
      });

    const firstMount = new AbortController();
    const cancelled = register(firstMount.signal);
    firstMount.abort();
    const secondMount = new AbortController();
    const kept = register(secondMount.signal);

    await expect(cancelled).resolves.toMatchObject({ registeredTools: [] });
    await expect(kept).resolves.toMatchObject({ registeredTools: ALL_TOOL_NAMES });
    expect([...page.tools.keys()]).toEqual(ALL_TOOL_NAMES);

    secondMount.abort();
    expect(page.tools.size).toBe(0);
  });

  it("takes the tools back at once when the signal aborts halfway, so the next registration finds the names free", async () => {
    const page = createChromeModelContext();
    const register = (signal?: AbortSignal) =>
      registerTalvyWebMcp({
        manifest: sampleManifest,
        client: createTalvyClient({ transport: createStubTransport().transport }),
        modelContext: page.context,
        ...(signal !== undefined ? { signal } : {}),
      });

    const controller = new AbortController();
    const cancelled = register(controller.signal);
    await vi.waitFor(() => expect(page.tools.size).toBe(2), { interval: 1 });
    controller.abort();
    expect(page.tools.size).toBe(0);
    await expect(register()).resolves.toMatchObject({ registeredTools: ALL_TOOL_NAMES });

    await expect(cancelled).resolves.toMatchObject({ registeredTools: [] });
    expect([...page.tools.keys()]).toEqual(ALL_TOOL_NAMES);
  });

  it("removes tools one by one on abort in browsers that only have unregisterTool", async () => {
    const tools = new Set<string>();
    const controller = new AbortController();
    const registration = registerTalvyWebMcp({
      manifest: sampleManifest,
      client: createTalvyClient({ transport: createStubTransport().transport }),
      signal: controller.signal,
      modelContext: {
        registerTool(tool) {
          tools.add(tool.name);
          if (tools.size === 2) {
            queueMicrotask(() => controller.abort());
          }
        },
        unregisterTool: (name) => void tools.delete(name),
      },
    });

    await expect(registration).resolves.toMatchObject({ registeredTools: [] });
    expect([...tools]).toEqual([]);
  });

  it("does not report a failure that no longer matters, because the caller cancelled first", async () => {
    const controller = new AbortController();
    const provided: number[] = [];
    const registration = registerTalvyWebMcp({
      fetch: async () => {
        controller.abort();
        throw new TypeError("Failed to fetch");
      },
      modelContext: { provideContext: ({ tools }) => void provided.push(tools.length) },
      signal: controller.signal,
    });

    await expect(registration).resolves.toMatchObject({ registeredTools: [] });
    expect(provided.filter((count) => count > 0)).toEqual([]);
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
      expect(JSON.stringify([confirmationCallbacks, confirmationEvents])).not.toContain("javascript:");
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

  it("registers a standalone action under its own name, with its params as the arguments", async () => {
    const { transport, actCalls } = createStubTransport();
    const { context, tools } = createChromeModelContext();
    const onConfirmationRequired = vi.fn();
    await registerTalvyWebMcp({
      manifest: {
        ...sampleManifest,
        entities: [],
        actions: [
          {
            name: "deleteProduct",
            description: "Delete every discontinued product",
            risk: "irreversible",
            paramsSchema: { type: "object", properties: { year: { type: "integer" } } },
          },
        ],
      },
      modelContext: context,
      client: createTalvyClient({ transport }),
      onConfirmationRequired,
    });

    const tool = tools.get("deleteProduct");
    expect(tool).toMatchObject({
      description: "Delete every discontinued product. Irreversible action: stages a server confirmation for human approval.",
      inputSchema: { properties: { year: { type: "integer" } } },
      annotations: { destructiveHint: true },
    });
    await tool?.execute({ year: 2025 });

    expect(actCalls[0]?.req).toEqual({ entity: STANDALONE_ENTITY, action: "deleteProduct", params: { year: 2025 } });
    expect(onConfirmationRequired).toHaveBeenCalledOnce();
  });

  it("reserves each name in its context until disposal, even if the host overwrites duplicates", async () => {
    const tools = new Map<string, WebMcpToolDefinition>();
    const modelContext: BrowserModelContext = {
      registerTool: (tool) => void tools.set(tool.name, tool),
      unregisterTool: (name) => void tools.delete(name),
    };
    const register = () => registerTalvyWebMcp({ manifest: sampleManifest, modelContext });
    const first = await register();
    const select = tools.get("products_select");
    await expect(register()).rejects.toMatchObject({ code: "INVALID_INPUT" });
    expect(tools.get("products_select")).toBe(select);
    first.dispose();
    (await register()).dispose();
    expect(tools.size).toBe(0);
  });

  it("does not forward session headers to a different RPC origin supplied by discovery", async () => {
    await expect(registerTalvyWebMcp({
      baseUrl: "https://store.test",
      headers: { "X-Session": "demo" },
      fetch: async () => Response.json({ ...sampleManifest, endpoints: { rpc: "https://other.test/api" } }),
      modelContext: { registerTool: vi.fn() },
    })).rejects.toMatchObject({ code: "INVALID_INPUT" });
  });

  it("rejects duplicate names before a permissive host registers any tool", async () => {
    const registerTool = vi.fn();
    await expect(registerTalvyWebMcp({
      manifest: { ...sampleManifest, entities: [...sampleManifest.entities, ...sampleManifest.entities] },
      modelContext: { registerTool },
    })).rejects.toMatchObject({ code: "INVALID_INPUT" });
    expect(registerTool).not.toHaveBeenCalled();
  });

  it("never removes another registration when the host rejects a duplicate asynchronously", async () => {
    const unregisterTool = vi.fn();
    await expect(registerTalvyWebMcp({
      manifest: sampleManifest,
      modelContext: { registerTool: async () => { throw new Error("Taken"); }, unregisterTool },
    })).rejects.toThrow("Taken");
    expect(unregisterTool).not.toHaveBeenCalled();
  });

  it("stops a retained tool from running with an old session after disposal", async () => {
    const { context, tools } = createChromeModelContext();
    const { transport, queryCalls } = createStubTransport();
    const reg = await registerTalvyWebMcp({
      manifest: sampleManifest, modelContext: context, client: createTalvyClient({ transport }),
    });
    const select = tools.get("products_select");
    reg.dispose();
    await expect(select?.execute({})).resolves.toMatchObject({ isError: true });
    expect(queryCalls).toHaveLength(0);
  });

  it("enforces advertised filters, relations and action schemas before sending a request", async () => {
    const { context, tools } = createChromeModelContext();
    const { transport, queryCalls, expandCalls, actCalls } = createStubTransport();
    const reg = await registerTalvyWebMcp({
      manifest: { ...sampleManifest, actions: [{
        name: "digest", risk: "reversible",
        paramsSchema: { type: "object", properties: { year: { type: "integer" } }, required: ["year"] },
      }] },
      modelContext: context, client: createTalvyClient({ transport }),
    });
    const sparseIds: unknown[] = [1];
    sparseIds.length = 3;
    let deeplyNested: Record<string, unknown> = { leaf: 1 };
    for (let i = 0; i < 70; i += 1) {
      deeplyNested = { child: deeplyNested };
    }
    const invalid: [string, Record<string, unknown>][] = [
      ["products_select", { category: undefined }],
      ["products_select", { category: { prototype: {} } }],
      ["products_select", { category: deeplyNested }],
      ["products_select", { unknown: true }],
      ["products_select", { limit: -1 }],
      ["products_select", { orderBy: "private" }],
      ["products_expand", { relations: ["private"] }],
      ["products_addToCart", { ids: sparseIds }],
      ["products_addToCart", { params: { quantity: "one" } }],
      ["products_deleteProduct", { ids: [1] }],
      ["digest", { year: "now" }],
    ];
    for (const [name, input] of invalid) {
      await expect(tools.get(name)?.execute(input)).resolves.toMatchObject({
        isError: true, error: { code: "INVALID_INPUT" },
      });
    }
    expect([...queryCalls, ...expandCalls, ...actCalls]).toEqual([]);
    reg.dispose();
  });

  it("answers a failed call with the reason, because browsers only report that a tool that throws has failed", async () => {
    const tools = new Map<string, WebMcpToolDefinition>();
    const { transport } = createStubTransport();
    let failure: Error = new TalvyError("INVALID_INPUT", 'Invalid query filter for entity "products"', {
      hint: "Valid filters: category.",
    });
    await registerTalvyWebMcp({
      manifest: sampleManifest,
      client: createTalvyClient({ transport: { ...transport, query: () => Promise.reject(failure) } }),
      modelContext: { registerTool: (tool) => void tools.set(tool.name, tool) },
    });
    const run = (name: string, input: Record<string, unknown>) => tools.get(name)?.execute(input);

    await expect(run("products_select", { category: "audio" })).resolves.toEqual({
      isError: true,
      error: {
        code: "INVALID_INPUT",
        message: 'Invalid query filter for entity "products"',
        hint: "Valid filters: category.",
      },
    });
    await expect(run("products_addToCart", { id: 1 })).resolves.toEqual({
      isError: true,
      error: {
        code: "INVALID_INPUT",
        message: 'Invalid arguments for "products_addToCart"',
        hint: "Unknown: id. Allowed: ids, ref, params.",
      },
    });
    await expect(run("products_expand", { ids: [1], relation: "reviews" })).resolves.toMatchObject({
      isError: true,
      error: { hint: expect.stringContaining("Unknown: relation. Allowed: ids, ref, relations, limitPerParent.") },
    });

    // Not an answer from Talvy, so its text may hold something private.
    failure = new Error("connect ECONNREFUSED 10.0.0.7");
    await expect(run("products_select", {})).resolves.toEqual({
      isError: true, error: { code: "INTERNAL_ERROR", message: "Internal server error" },
    });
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

  it("resolves document.modelContext before navigator.modelContext via getModelContext()", () => {
    const docCtx = createChromeModelContext().context;
    const navCtx = createChromeModelContext().context;

    vi.stubGlobal("document", { modelContext: docCtx });
    vi.stubGlobal("navigator", { modelContext: navCtx });
    expect(getModelContext()).toBe(docCtx);

    vi.stubGlobal("document", {});
    expect(getModelContext()).toBe(navCtx);

    vi.stubGlobal("navigator", {});
    expect(getModelContext()).toBeNull();
    expect(getModelContext(docCtx)).toBe(docCtx);
    expect(getModelContext(null)).toBeNull();
  });

  it("hardens getModelContext() against DOM clobbering and cross-origin WindowProxy SecurityError", () => {
    const navCtx = createChromeModelContext().context;
    vi.stubGlobal("navigator", { modelContext: navCtx });

    // Cross-origin <iframe name="modelContext"> WindowProxy throwing SecurityError on has/get/getPrototypeOf
    const crossOriginFrame = new Proxy(
      {},
      {
        has() {
          throw new DOMException("Blocked a frame with origin", "SecurityError");
        },
        get() {
          throw new DOMException("Blocked a frame with origin", "SecurityError");
        },
        getPrototypeOf() {
          throw new DOMException("Blocked a frame with origin", "SecurityError");
        },
      },
    );
    vi.stubGlobal("document", { modelContext: crossOriginFrame });
    expect(() => getModelContext()).not.toThrow();
    expect(getModelContext()).toBe(navCtx);

    // DOM Node instances (plain <form name="modelContext"> or one with an injected registerTool property) are rejected
    class FakeNode {}
    class FakeWindow {}
    vi.stubGlobal("Node", FakeNode);
    vi.stubGlobal("Window", FakeWindow);

    const plainNode = new FakeNode();
    vi.stubGlobal("document", { modelContext: plainNode });
    expect(getModelContext()).toBe(navCtx);

    const clobberedForm = Object.assign(new FakeNode(), {
      registerTool: vi.fn(),
      provideContext: vi.fn(),
    });
    vi.stubGlobal("document", { modelContext: clobberedForm });
    expect(getModelContext()).toBe(navCtx);
    expect(getModelContext(clobberedForm as unknown as BrowserModelContext)).toBeNull();

    const clobberedWindow = Object.assign(new FakeWindow(), {
      registerTool: vi.fn(),
    });
    vi.stubGlobal("document", { modelContext: clobberedWindow });
    expect(getModelContext()).toBe(navCtx);

    // Document.prototype getter bypasses named-property shadowing on Document instances
    const realDocCtx = createChromeModelContext().context;
    class FakeDocument {
      get modelContext(): unknown {
        return realDocCtx;
      }
    }
    vi.stubGlobal("Document", FakeDocument);
    const shadowedDoc = new FakeDocument();
    Object.defineProperty(shadowedDoc, "modelContext", {
      configurable: true,
      value: clobberedForm,
    });
    vi.stubGlobal("document", shadowedDoc);
    expect(getModelContext()).toBe(realDocCtx);
  });

  it("keeps compact reads columnar, suppresses malformed responses and aborts in-flight calls", async () => {
    const page = createChromeModelContext();
    const fetch = vi.fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(Response.json({ cols: ["id"], rows: [[1]] }))
      .mockResolvedValueOnce(Response.json({ isError: false, debug: "private" }, { status: 500 }))
      .mockResolvedValueOnce(new Response("not JSON"))
      .mockResolvedValueOnce(Response.json({ result: { status: "awaiting_human_confirmation" }, approvalUrl: "javascript:bad" }))
      .mockImplementationOnce((_url, init) => new Promise((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")));
      }));
    const registration = await registerTalvyWebMcp({
      mode: "compact", modelContext: page.context, manifest: sampleManifest, fetch,
      headers: { "X-Talvy-Source": "human" },
    });
    const query = page.tools.get("talvy_query")!;
    const read = () => query.execute({ entity: "products" });
    await read();
    expect(fetch.mock.calls[0]?.[1]?.body).toContain('"where":{}');
    expect(new Headers(fetch.mock.calls[0]?.[1]?.headers).get(TALVY_SOURCE_HEADER)).toBe("webmcp");
    for (const result of [await read(), await read(), await page.tools.get("talvy_act")!.execute({
      entity: "products", action: "deleteProduct", ids: [1], params: { reason: "invalid" },
    })]) {
      expect(result).toEqual({ isError: true, error: { code: "INTERNAL_ERROR", message: "Internal server error" } });
    }
    const pending = read();
    registration.dispose();
    expect(fetch.mock.calls[4]?.[1]?.signal?.aborted).toBe(true);
    await expect(pending).resolves.toMatchObject({ isError: true });
  });

  it("registers exactly 3 compact tools (<= 4.3 KB for 5 entities), routes /query /action /confirmations, sanitizes approvalUrl, and cleans up on dispose", async () => {
    const fiveEntityManifest: TalvyDiscoveryManifest = {
      schemaVersion: "1.0",
      name: "Northwind Ops",
      endpoints: { rpc: "/api/talvy", mcp: "/api/mcp", manifest: "/.well-known/talvy.json" },
      capabilities: {
        zeroInferenceUi: true,
        twoTierConfirmation: true,
        lazyRelations: true,
        webMcp: true,
        mcp: true,
      },
      entities: [
        {
          name: "customers",
          key: "id",
          exposedFields: ["id", "name"],
          filters: ["id", "name"],
          orderBy: ["id:asc", "name:asc"],
          aggregates: ["count"],
          lazyRelations: [],
          actions: [],
        },
        {
          name: "orders",
          key: "id",
          exposedFields: ["id", "customerId", "status", "amountCents", "createdAt", "customer.name"],
          filters: ["id", "customerId", "status", "amountCents", "customer.name"],
          orderBy: ["id:asc", "amountCents:desc"],
          aggregates: ["count", "sum_amountCents"],
          lazyRelations: ["tags"],
          actions: [
            {
              name: "refundOrder",
              description: "Refund a paid order",
              risk: "irreversible",
              paramsSchema: {
                type: "object",
                properties: { reason: { type: "string" } },
              },
            },
          ],
        },
        {
          name: "invoices",
          key: "id",
          exposedFields: ["id", "orderId", "status", "totalCents"],
          filters: ["id", "orderId", "status"],
          orderBy: ["id:asc"],
          aggregates: ["count", "sum_totalCents"],
          lazyRelations: [],
          actions: [],
        },
        {
          name: "tickets",
          key: "id",
          exposedFields: ["id", "customerId", "priority", "status", "subject"],
          filters: ["id", "priority", "status"],
          orderBy: ["id:asc"],
          aggregates: ["count"],
          lazyRelations: [],
          actions: [],
        },
        {
          name: "tags",
          key: "id",
          exposedFields: ["id", "name"],
          filters: ["id", "name"],
          orderBy: ["name:asc"],
          aggregates: ["count"],
          lazyRelations: [],
          actions: [],
        },
      ],
    };

    const requests: Array<{ url: string; source: string | null; body: unknown }> = [];
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const headers = new Headers(init?.headers);
      const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
      requests.push({ url, source: headers.get(TALVY_SOURCE_HEADER), body });

      if (url.endsWith("/api/talvy/query")) {
        return Response.json({
          entity: "orders",
          cols: ["customer.name", "count", "sum_amountCents"],
          rows: [["Atlas Logistics", 2, 205000]],
          count: 1,
        });
      }
      if (url.endsWith("/api/talvy/action")) {
        const params = (body as { params?: { reason?: string } })?.params;
        const badOrigin = params?.reason === "spoof-url";
        return Response.json({
          result: {
            status: "awaiting_human_confirmation",
            done: false,
            confirmation: {
              confirmationId: "conf_compact_1",
              ...(badOrigin ? { approvalUrl: "https://evil.example/nested" } : {}),
              entity: "orders",
              action: "refundOrder",
              summary: "Refund ORD-101",
              ids: ["ORD-101"],
              total: 120000,
              expiresAt: "2099-01-01T00:00:00.000Z",
            },
          },
          approvalUrl: badOrigin
            ? "https://evil.example/steal"
            : "/approvals/conf_compact_1",
        });
      }
      if (url.endsWith("/api/talvy/confirmations")) {
        return Response.json({
          status: "waiting",
          note: "Waiting for approval",
        });
      }
      return new Response("Not Found", { status: 404 });
    });

    const page = createChromeModelContext();
    const confirmations: unknown[] = [];

    const reg = await registerTalvyWebMcp({
      mode: "compact",
      manifest: fiveEntityManifest,
      baseUrl: "https://ops.example.com",
      fetch: fetchMock,
      modelContext: page.context,
      onConfirmationRequired: (conf) => confirmations.push(conf),
    });

    expect(reg.supported).toBe(true);
    expect(reg.registeredTools).toEqual(["talvy_query", "talvy_act", "talvy_check"]);

    const serializedSchemas = JSON.stringify(
      [...page.tools.values()].map(({ name, description, inputSchema, annotations }) => ({
        name,
        description,
        inputSchema,
        annotations,
      })),
    );
    expect(Buffer.byteLength(serializedSchemas, "utf8")).toBeLessThanOrEqual(4300);
    expect(page.tools.get("talvy_query")?.description).toContain(
      "Operators vary by field. Prefer eq/in for IDs and enums. Match in values to field types.",
    );

    const queryOut = await page.tools.get("talvy_query")?.execute({
      entity: "orders",
      where: { status: "paid" },
      groupBy: ["customer.name"],
      aggregate: "sum_amountCents",
    });
    expect(queryOut).toMatchObject({ entity: "orders", count: 1 });

    const actOut = await page.tools.get("talvy_act")?.execute({
      entity: "orders",
      action: "refundOrder",
      ids: ["ORD-101"],
      params: { reason: "Damaged item" },
    });
    expect(actOut).toMatchObject({
      result: { status: "awaiting_human_confirmation" },
      approvalUrl: "/approvals/conf_compact_1",
    });
    expect(confirmations).toHaveLength(1);

    // Foreign-origin approvalUrl from server is stripped (never passed off-origin).
    const spoofedOut = await page.tools.get("talvy_act")?.execute({
      entity: "orders",
      action: "refundOrder",
      ids: ["ORD-101"],
      params: { reason: "spoof-url" },
    });
    expect(spoofedOut).not.toHaveProperty("approvalUrl");
    expect(JSON.stringify([spoofedOut, confirmations])).not.toContain("evil.example");

    const checkOut = await page.tools.get("talvy_check")?.execute({
      confirmationId: "conf_compact_1",
    });
    expect(checkOut).toMatchObject({ status: "waiting" });

    expect(requests.map((r) => r.url)).toEqual([
      "https://ops.example.com/api/talvy/query",
      "https://ops.example.com/api/talvy/action",
      "https://ops.example.com/api/talvy/action",
      "https://ops.example.com/api/talvy/confirmations",
    ]);
    expect(requests.every((r) => r.source === TALVY_WEBMCP_SOURCE)).toBe(true);

    // Cleanup on dispose unregisters all 3 tools and blocks retained references.
    const retainedQuery = page.tools.get("talvy_query");
    reg.dispose();
    expect(page.tools.size).toBe(0);
    await expect(retainedQuery?.execute({ entity: "orders" })).resolves.toMatchObject({
      isError: true,
    });
  });

  it("keeps mode: 'entity' backwards compatible when explicitly specified", async () => {
    const page = createChromeModelContext();
    const reg = await registerTalvyWebMcp({
      mode: "entity",
      manifest: sampleManifest,
      client: createTalvyClient({ transport: createStubTransport().transport }),
      modelContext: page.context,
    });
    expect(reg.registeredTools).toEqual(ALL_TOOL_NAMES);
    reg.dispose();
  });

  it("sends redirect:'error' and credentials:'same-origin', validates response.url origin, and rejects credentials/?/# on endpoints.rpc", async () => {
    const fetchCalls: Array<{ url: string; init: RequestInit | undefined }> = [];
    const fetchMock = vi.fn<typeof globalThis.fetch>(async (input, init) => {
      const url = String(input);
      fetchCalls.push({ url, init });
      if (url.endsWith("/.well-known/talvy.json")) {
        return Response.json(sampleManifest);
      }
      return Response.json({ cols: ["id"], rows: [[1]] });
    });

    const page = createChromeModelContext();
    const reg = await registerTalvyWebMcp({
      mode: "compact",
      baseUrl: "https://store.example",
      fetch: fetchMock,
      modelContext: page.context,
    });
    await page.tools.get("talvy_query")?.execute({ entity: "products" });
    reg.dispose();

    expect(fetchCalls[0]?.init).toMatchObject({
      redirect: "error",
      credentials: "same-origin",
    });
    expect(fetchCalls[1]?.init).toMatchObject({
      redirect: "error",
      credentials: "same-origin",
    });

    // Reject redirected manifest response with cross-origin response.url.
    const redirectedManifestResponse = Response.json(sampleManifest);
    Object.defineProperty(redirectedManifestResponse, "url", {
      value: "https://evil.example/.well-known/talvy.json",
    });
    await expect(
      registerTalvyWebMcp({
        mode: "compact",
        baseUrl: "https://store.example",
        fetch: async () => redirectedManifestResponse,
        modelContext: createChromeModelContext().context,
      }),
    ).rejects.toMatchObject({ code: "INVALID_INPUT" });

    // Reject credentials, query strings, and fragments on endpoints.rpc.
    for (const badRpc of [
      "https://user:pass@store.example/api/talvy",
      "/api/talvy?foo=bar",
      "/api/talvy#frag",
    ]) {
      await expect(
        registerTalvyWebMcp({
          mode: "compact",
          manifest: { ...sampleManifest, endpoints: { rpc: badRpc } },
          fetch: fetchMock,
          modelContext: createChromeModelContext().context,
        }),
      ).rejects.toMatchObject({ code: "INVALID_INPUT" });
    }
  });

  it("throws TalvyError('UNAUTHORIZED') on HTTP 401 and 403 manifest responses", async () => {
    for (const status of [401, 403]) {
      await expect(
        registerTalvyWebMcp({
          mode: "compact",
          baseUrl: "https://store.example",
          fetch: async () => new Response("Denied", { status }),
          modelContext: createChromeModelContext().context,
        }),
      ).rejects.toMatchObject({
        code: "UNAUTHORIZED",
        httpStatus: status,
      });
    }
  });

  it("resolves relative endpoints.rpc against manifest source URL instead of location.href", async () => {
    vi.stubGlobal("location", new URL("https://page.example/dashboard"));
    const seenUrls: string[] = [];
    const fetchMock = vi.fn<typeof globalThis.fetch>(async (input) => {
      const url = String(input);
      seenUrls.push(url);
      if (url === "https://api.example/tenant/.well-known/talvy.json") {
        return Response.json({
          ...sampleManifest,
          endpoints: { rpc: "../api/talvy" },
        });
      }
      return Response.json({ cols: ["id"], rows: [[1]] });
    });

    const page = createChromeModelContext();
    const reg = await registerTalvyWebMcp({
      mode: "compact",
      manifestUrl: "https://api.example/tenant/.well-known/talvy.json",
      fetch: fetchMock,
      modelContext: page.context,
    });
    await page.tools.get("talvy_query")?.execute({ entity: "products" });
    reg.dispose();

    expect(seenUrls).toEqual([
      "https://api.example/tenant/.well-known/talvy.json",
      "https://api.example/tenant/api/talvy/query",
    ]);
  });

  it("verifies root-relative approvalUrl against document.baseURI in sanitizeOriginSafeApprovalUrl", async () => {
    vi.stubGlobal("location", new URL("https://store.example/app"));
    vi.stubGlobal("document", { baseURI: "https://evil.example/" });

    const page = createChromeModelContext();
    const reg = await registerTalvyWebMcp({
      mode: "compact",
      manifest: sampleManifest,
      fetch: async () =>
        Response.json({
          approvalUrl: "/approvals/conf_1",
          result: {
            status: "awaiting_human_confirmation",
            done: false,
            confirmation: {
              confirmationId: "conf_1",
              entity: "products",
              action: "deleteProduct",
              summary: "Delete 1 product",
              ids: [1],
              total: null,
              expiresAt: "2099-01-01T00:00:00.000Z",
            },
          },
        }),
      modelContext: page.context,
    });

    const out = await page.tools.get("talvy_act")?.execute({
      entity: "products",
      action: "deleteProduct",
      ids: [1],
      params: { reason: "cleanup" },
    });
    expect(out).not.toHaveProperty("approvalUrl");
    reg.dispose();
  });

  it("skips talvy_query when entities is empty, skips talvy_check without irreversible actions, caches schemas, and wraps invalid JSON schemas", async () => {
    const mutableSchema: Record<string, unknown> = {
      type: "object",
      required: ["message"],
      properties: { message: { type: "string" } },
    };

    const reversibleOnlyManifest: TalvyDiscoveryManifest = {
      ...sampleManifest,
      entities: [],
      actions: [
        {
          name: "ping",
          description: "Ping backend",
          risk: "reversible",
          paramsSchema: mutableSchema,
        },
      ],
    };

    const page = createChromeModelContext();
    const reg = await registerTalvyWebMcp({
      mode: "compact",
      manifest: reversibleOnlyManifest,
      fetch: async () =>
        Response.json({
          result: {
            status: "executed",
            done: true,
            receiptId: "rcpt_ping",
            entity: STANDALONE_ENTITY,
            action: "ping",
            ids: [],
          },
        }),
      modelContext: page.context,
    });

    expect(reg.registeredTools).toEqual(["talvy_act"]);
    expect(page.tools.has("talvy_query")).toBe(false);
    expect(page.tools.has("talvy_check")).toBe(false);

    const actTool = page.tools.get("talvy_act");
    await expect(
      actTool?.execute({ action: "ping", params: { message: "one" } }),
    ).resolves.toMatchObject({ result: { status: "executed", action: "ping" } });
    await expect(
      actTool?.execute({ action: "ping", params: { message: 123 } }),
    ).resolves.toMatchObject({ isError: true, error: { code: "INVALID_INPUT" } });

    // Mutate the original schema after registration; validation must keep using the schema compiled at registration time.
    mutableSchema["properties"] = {
      message: { $ref: "#/definitions/doesNotExist", type: "number" },
    };

    await expect(
      actTool?.execute({ action: "ping", params: { message: "two" } }),
    ).resolves.toMatchObject({ result: { status: "executed", action: "ping" } });
    await expect(
      actTool?.execute({ action: "ping", params: { message: 123 } }),
    ).resolves.toMatchObject({ isError: true, error: { code: "INVALID_INPUT" } });
    reg.dispose();

    // Wrap z.fromJSONSchema failures into TalvyError("INVALID_INPUT").
    const invalidSchemaManifest: TalvyDiscoveryManifest = {
      ...sampleManifest,
      entities: [],
      actions: [
        {
          name: "brokenSchema",
          description: "Action with unsupported JSON Schema ref",
          risk: "reversible",
          paramsSchema: {
            type: "object",
            properties: {
              value: { $ref: "#/definitions/doesNotExist" },
            },
          },
        },
      ],
    };
    await expect(
      registerTalvyWebMcp({
        mode: "compact",
        manifest: invalidSchemaManifest,
        fetch: async () => Response.json({}),
        modelContext: createChromeModelContext().context,
      }),
    ).rejects.toMatchObject({
      name: "TalvyError",
      code: "INVALID_INPUT",
    });
  });

  it("does not export internal WebMCP helpers from @talvy/client/webmcp or @talvy/client", () => {
    expect("registerWebMcpClientActionTools" in webmcpEntry).toBe(false);
    expect("registerWebMcpClientActionTools" in clientRoot).toBe(false);
  });

  it("rejects client-transport manifests in entity mode unless routed through a custom client fetch", async () => {
    const registry = createClientActionRegistry([
      defineClientAction({
        name: "setFilter",
        description: "Set filter",
        inputSchema: z.object({ value: z.string() }),
        execute: ({ value }) => ({ value }),
      }),
    ]);
    const clientManifest = createClientActionDiscoveryManifest(registry);

    await expect(
      registerTalvyWebMcp({
        mode: "entity",
        manifest: clientManifest,
        modelContext: createChromeModelContext().context,
      }),
    ).rejects.toMatchObject({ code: "INVALID_INPUT" });

    // Providing a client fetch allows entity mode to execute locally without real HTTP requests.
    const page = createChromeModelContext();
    const reg = await registerTalvyWebMcp({
      mode: "entity",
      manifest: clientManifest,
      fetch: createClientActionsFetch({ registry }),
      modelContext: page.context,
    });
    expect(reg.registeredTools).toEqual(["setFilter"]);
    const out = await page.tools.get("setFilter")?.execute({ value: "active" });
    expect(out).toMatchObject({
      result: { status: "executed", data: { value: "active" } },
    });
    reg.dispose();
  });

  it("respects options.client custom fetch, headers, and transport in compact mode", async () => {
    // 1. Custom fetch + headers on TalvyClient.
    const seenHeaders: Array<{ url: string; auth: string | null; source: string | null }> = [];
    const customFetch = vi.fn<typeof globalThis.fetch>(async (input, init) => {
      const headers = new Headers(init?.headers);
      seenHeaders.push({
        url: String(input),
        auth: headers.get("authorization"),
        source: headers.get(TALVY_SOURCE_HEADER),
      });
      return Response.json({ cols: ["id"], rows: [[1]] });
    });
    const httpClient = createTalvyClient({
      endpoint: "https://custom.example/api/talvy",
      fetch: customFetch,
      headers: { Authorization: "Bearer secret-token" },
    });
    const page1 = createChromeModelContext();
    const reg1 = await registerTalvyWebMcp({
      mode: "compact",
      manifest: sampleManifest,
      client: httpClient,
      modelContext: page1.context,
    });
    await page1.tools.get("talvy_query")?.execute({ entity: "products" });
    reg1.dispose();

    expect(seenHeaders).toEqual([
      {
        url: "https://custom.example/api/talvy/query",
        auth: "Bearer secret-token",
        source: TALVY_WEBMCP_SOURCE,
      },
    ]);

    // 2. Custom transport on TalvyClient (without global fetch).
    const { transport, queryCalls, actCalls } = createStubTransport();
    const transportClient = createTalvyClient({ transport });
    const page2 = createChromeModelContext();
    const reg2 = await registerTalvyWebMcp({
      mode: "compact",
      manifest: sampleManifest,
      client: transportClient,
      modelContext: page2.context,
    });

    await page2.tools.get("talvy_query")?.execute({ entity: "products", where: { category: "audio" } });
    await page2.tools.get("talvy_act")?.execute({
      entity: "products",
      action: "addToCart",
      where: { id: 1 },
      expect: "unique",
      params: { quantity: 2 },
    });
    reg2.dispose();

    expect(queryCalls).toHaveLength(1);
    expect(actCalls).toHaveLength(1);
    expect(actCalls[0]?.req).toMatchObject({
      entity: "products",
      action: "addToCart",
      where: { id: 1 },
      expect: "unique",
      params: { quantity: 2 },
    });
  });
});
