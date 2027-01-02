// @vitest-environment jsdom
import {
  STATIC_SITE_INDEX_VERSION,
  TALVY_SOURCE_HEADER,
  TALVY_WEBMCP_SOURCE,
  TalvyError,
  createStaticDiscoveryManifest,
  type PendingConfirmationView,
  type StaticSiteIndex,
  type TalvyDiscoveryManifest,
} from "@talvy/core/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import {
  createClientActionRegistry,
  defineClientAction,
  getDefaultClientActionRegistry,
  registerClientActions,
  registerStaticTalvyBrowser,
  registerTalvyAgentSurface,
  registerTalvyWebMcp,
  type BrowserModelContext,
  type WebMcpToolDefinition,
} from "../src/index.js";

const ORIGIN = "https://shop.example";

const publicBackendManifest: TalvyDiscoveryManifest = {
  schemaVersion: "1.0",
  name: "Hybrid Store",
  endpoints: { rpc: "/api/talvy" },
  capabilities: {
    zeroInferenceUi: true,
    twoTierConfirmation: true,
    lazyRelations: false,
    webMcp: true,
    mcp: true,
  },
  entities: [
    {
      name: "products",
      key: "id",
      exposedFields: ["id", "name", "priceCents"],
      filters: ["name"],
      orderBy: ["id", "name", "priceCents"],
      aggregates: ["count", "sum_priceCents"],
      lazyRelations: [],
      actions: [],
    },
  ],
};

const fullBackendManifest: TalvyDiscoveryManifest = {
  ...publicBackendManifest,
  entities: [
    ...publicBackendManifest.entities,
    {
      name: "orders",
      key: "id",
      exposedFields: ["id", "status", "totalCents"],
      filters: ["status"],
      orderBy: ["id", "status", "totalCents"],
      aggregates: ["count", "sum_totalCents"],
      lazyRelations: [],
      actions: [
        {
          name: "refund",
          risk: "reversible",
          description: "Refund an order",
          paramsSchema: { type: "object", properties: {}, additionalProperties: false },
        },
      ],
    },
  ],
};

const staticIndex: StaticSiteIndex = {
  schemaVersion: STATIC_SITE_INDEX_VERSION,
  name: "Store Guide",
  origin: ORIGIN,
  generatedAt: "2026-12-30T00:00:00.000Z",
  pages: [
    {
      id: "shipping",
      url: "/shipping",
      markdownUrl: "/talvy/pages/shipping.md",
      kind: "article",
      title: "Shipping Policy",
      date: null,
      author: null,
      category: "policy",
      excerpt: "Free shipping over $50",
      headings: ["Shipping Policy"],
      wordCount: 5,
      readingTimeMin: 1,
      tags: ["shipping"],
      searchText: "Shipping Policy Free shipping over $50",
    },
  ],
};

const staticManifest: TalvyDiscoveryManifest = createStaticDiscoveryManifest(staticIndex, {
  origin: ORIGIN,
});

function jsonResponse(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function createStaticFetchMock() {
  return vi.fn<typeof globalThis.fetch>(async (input) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (url.endsWith("/.well-known/talvy-static.json")) {
      return jsonResponse(staticManifest);
    }
    if (url.endsWith("/talvy/index.json")) {
      return jsonResponse(staticIndex);
    }
    if (url.endsWith("/talvy/pages/shipping.md")) {
      return new Response("# Shipping Policy\nFree shipping over $50.", {
        status: 200,
        headers: { "content-type": "text/markdown" },
      });
    }
    return new Response("Not Found", { status: 404 });
  });
}

function createBackendFetchMock(getManifest: () => TalvyDiscoveryManifest | null) {
  return vi.fn<typeof globalThis.fetch>(async (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (url.endsWith("/.well-known/talvy.json")) {
      const m = getManifest();
      return m ? jsonResponse(m) : jsonResponse({ error: { code: "UNAUTHORIZED", message: "Auth required" } }, 401);
    }
    const rawBody = typeof init?.body === "string" ? (JSON.parse(init.body) as Record<string, unknown>) : {};
    if (url.endsWith("/api/talvy/query")) {
      if (Array.isArray(rawBody["batch"])) {
        const results = (rawBody["batch"] as Record<string, unknown>[]).map((item) => ({
          entity: item["entity"],
          cols: ["id", "name"],
          rows: item["entity"] === "orders" ? [[101, "paid"]] : [[1, "Backpack"]],
        }));
        return jsonResponse({ results });
      }
      return jsonResponse({
        entity: rawBody["entity"],
        cols: ["id", "name"],
        rows: rawBody["entity"] === "orders" ? [[101, "paid"]] : [[1, "Backpack"]],
      });
    }
    if (url.endsWith("/api/talvy/action")) {
      return jsonResponse({
        result: {
          status: "executed",
          done: true,
          receiptId: "rcpt_backend_1",
          entity: rawBody["entity"],
          action: rawBody["action"],
          ids: rawBody["ids"] ?? [],
          data: { refunded: true },
        },
      });
    }
    return new Response("Not Found", { status: 404 });
  });
}

function setWebdriver(value: boolean): void {
  Object.defineProperty(window.navigator, "webdriver", {
    value,
    configurable: true,
  });
}

const cleanups: (() => void)[] = [];
function track<T extends { dispose(): void }>(reg: T): T {
  cleanups.push(() => reg.dispose());
  return reg;
}

beforeEach(() => {
  document.body.innerHTML = "<main id='app'>Storefront</main>";
  delete document.documentElement.dataset.talvySurface;
  window.history.replaceState(null, "", "/");
  setWebdriver(true);
});

afterEach(() => {
  while (cleanups.length > 0) {
    cleanups.pop()?.();
  }
  Reflect.deleteProperty(window, "talvy");
  Reflect.deleteProperty(document, "modelContext");
  Reflect.deleteProperty(navigator, "modelContext");
  delete document.documentElement.dataset.talvySurface;
  vi.restoreAllMocks();
});

describe("Unified browser composition host", () => {
  it.each([
    ["backend", "static", "client"] as const,
    ["client", "static", "backend"] as const,
    ["static", "backend", "client"] as const,
  ])(
    "composes backend, static pages, and client actions in order %s -> %s -> %s with batch splitting and reference-counted disposal",
    async (first, second, third) => {
      const backendFetch = createBackendFetchMock(() => fullBackendManifest);
      const staticFetch = createStaticFetchMock();
      const clientRegistry = createClientActionRegistry();
      const shippingAction = defineClientAction({
        name: "calculateShipping",
        description: "Estimate shipping cost from weight",
        readOnly: true,
        inputSchema: z.object({ weightKg: z.number().positive() }),
        execute: ({ weightKg }) => ({ costCents: Math.round(weightKg * 500) }),
      });

      const handles: Record<"backend" | "static" | "client", { dispose(): void } | null> = {
        backend: null,
        static: null,
        client: null,
      };

      const registerStep = async (kind: "backend" | "static" | "client") => {
        if (kind === "backend") {
          handles.backend = track(
            await registerTalvyAgentSurface({
              baseUrl: ORIGIN,
              fetch: backendFetch,
            }),
          );
        } else if (kind === "static") {
          handles.static = track(
            await registerStaticTalvyBrowser({
              baseUrl: ORIGIN,
              manifestUrl: "/.well-known/talvy-static.json",
              fetch: staticFetch,
              clientActions: createClientActionRegistry(),
            }),
          );
        } else {
          handles.client = track(
            await registerClientActions([shippingAction], {
              registry: clientRegistry,
            }),
          );
        }
      };

      await registerStep(first);
      await registerStep(second);
      await registerStep(third);

      // Exactly one surface and dataset="surface".
      expect(document.querySelectorAll("[data-talvy-agent-surface]").length).toBe(1);
      expect(document.documentElement.dataset.talvySurface).toBe("surface");

      const api = Reflect.get(window, "talvy") as {
        describe(): Promise<TalvyDiscoveryManifest>;
        query(req: Record<string, unknown>): Promise<Record<string, unknown>>;
        act(req: Record<string, unknown>): Promise<Record<string, unknown>>;
      };
      expect(api).toBeDefined();

      const described = await api.describe();
      expect(described.entities.map((e) => e.name)).toEqual(["products", "orders", "pages"]);
      expect(described.actions?.map((a) => a.name)).toEqual(["calculateShipping"]);

      // Single-entity routing to backend and static.
      const productRes = await api.query({ entity: "products" });
      expect(productRes["rows"]).toEqual([[1, "Backpack"]]);
      const pageRes = await api.query({ entity: "pages", where: { id: "shipping" } });
      expect(JSON.stringify(pageRes)).toContain("Shipping Policy");

      // Cross-slice batch splits across backend and static and preserves exact index order.
      const batchRes = await api.query({
        batch: [
          { entity: "products" },
          { entity: "pages" },
          { entity: "orders" },
        ],
      });
      const results = batchRes["results"] as Record<string, unknown>[];
      expect(results).toHaveLength(3);
      expect(results[0]).toMatchObject({ entity: "products", rows: [[1, "Backpack"]] });
      expect(JSON.stringify(results[1])).toContain("Shipping Policy");
      expect(results[2]).toMatchObject({ entity: "orders", rows: [[101, "paid"]] });

      // Client action executes locally without hitting backend /api/talvy/action.
      const backendCallsBefore = backendFetch.mock.calls.length;
      const calcRes = await api.act({ action: "calculateShipping", params: { weightKg: 3 } });
      expect(calcRes["result"]).toMatchObject({ status: "executed", data: { costCents: 1500 } });
      expect(backendFetch.mock.calls.length).toBe(backendCallsBefore);

      // Backend entity action executes on backend RPC.
      const refundRes = await api.act({ entity: "orders", action: "refund", ids: [101] });
      expect(refundRes["result"]).toMatchObject({ status: "executed", data: { refunded: true } });

      // Disposing static keeps backend + clientActions alive and updates describe().
      handles.static!.dispose();
      expect(document.querySelectorAll("[data-talvy-agent-surface]").length).toBe(1);
      expect((await api.describe()).entities.map((e) => e.name)).toEqual(["products", "orders"]);
      expect((await api.describe()).actions?.map((a) => a.name)).toEqual(["calculateShipping"]);

      // Disposing backend keeps clientActions alive and updates guide.
      handles.backend!.dispose();
      expect(document.querySelectorAll("[data-talvy-agent-surface]").length).toBe(1);
      expect((await api.describe()).entities).toEqual([]);
      expect((await api.describe()).actions?.map((a) => a.name)).toEqual(["calculateShipping"]);

      // Disposing the last slice unmounts DOM, removes window.talvy, and clears dataset.
      handles.client!.dispose();
      expect(document.querySelector("[data-talvy-agent-surface]")).toBeNull();
      expect(Reflect.get(window, "talvy")).toBeUndefined();
      expect(document.documentElement.dataset.talvySurface).toBeUndefined();
      expect((document.getElementById("app") as HTMLElement).hidden).toBe(false);
    },
  );

  it("upgrades and downgrades live catalog via registration.refresh() across SPA login and logout", async () => {
    let activeManifest: TalvyDiscoveryManifest | null = publicBackendManifest;
    const backendFetch = createBackendFetchMock(() => activeManifest);

    const reg = track(
      await registerTalvyAgentSurface({
        baseUrl: ORIGIN,
        fetch: backendFetch,
      }),
    );
    expect(reg.state.kind).toBe("surface-active");
    expect((await reg.api!.describe()).entities.map((e) => e.name)).toEqual(["products"]);
    expect(document.querySelector("[data-talvy-agent-surface] pre")?.textContent).not.toContain("orders");

    // User signs in -> refresh() upgrades manifest and DOM guide.
    activeManifest = fullBackendManifest;
    await reg.refresh();
    expect((await reg.api!.describe()).entities.map((e) => e.name)).toEqual(["products", "orders"]);
    expect(document.querySelector("[data-talvy-agent-surface] pre")?.textContent).toContain("orders");

    // User signs out -> 401 refresh clears private entities fail-closed.
    activeManifest = null;
    await reg.refresh();
    expect((await reg.api!.describe()).entities).toEqual([]);
    expect(document.querySelector("[data-talvy-agent-surface] pre")?.textContent).not.toContain("orders");

    // Switch to human updates dataset to "human", dispose clears it.
    reg.switchToStandardUi();
    expect(document.documentElement.dataset.talvySurface).toBe("human");
    reg.dispose();
    expect(document.documentElement.dataset.talvySurface).toBeUndefined();
  });

  it("rejects duplicate backend registrations on the same globalName", async () => {
    track(
      await registerTalvyAgentSurface({
        manifest: publicBackendManifest,
        baseUrl: ORIGIN,
        fetch: createBackendFetchMock(() => publicBackendManifest),
      }),
    );

    await expect(
      registerTalvyAgentSurface({
        manifest: fullBackendManifest,
        baseUrl: ORIGIN,
        fetch: createBackendFetchMock(() => fullBackendManifest),
      }),
    ).rejects.toMatchObject({
      code: "INVALID_INPUT",
      message: "Talvy global or surface target is already registered",
    });
  });

  it("respects ?talvy_ui=human in registerTalvyWebMcp and composes backend + static + client actions across registerTool and provideContext hosts", async () => {
    // ?talvy_ui=human skips WebMCP registration cleanly.
    window.history.replaceState(null, "", "/?talvy_ui=human");
    const humanTools = new Map<string, WebMcpToolDefinition>();
    const humanContext: BrowserModelContext = {
      registerTool(tool) {
        humanTools.set(tool.name, tool);
      },
      unregisterTool(name) {
        humanTools.delete(name);
      },
    };
    const skipped = await registerTalvyWebMcp({
      mode: "compact",
      manifest: fullBackendManifest,
      baseUrl: ORIGIN,
      fetch: createBackendFetchMock(() => fullBackendManifest),
      modelContext: humanContext,
    });
    expect(skipped.supported).toBe(false);
    expect(humanTools.size).toBe(0);

    // Clear override and test registerTool host composition.
    window.history.replaceState(null, "", "/");
    const registered = new Map<string, WebMcpToolDefinition>();
    const registerContext: BrowserModelContext = {
      registerTool(tool) {
        registered.set(tool.name, tool);
      },
      unregisterTool(name) {
        registered.delete(name);
      },
    };

    const backendReg = track(
      await registerTalvyWebMcp({
        mode: "compact",
        manifest: fullBackendManifest,
        baseUrl: ORIGIN,
        fetch: createBackendFetchMock(() => fullBackendManifest),
        modelContext: registerContext,
      }),
    );
    expect(document.documentElement.dataset.talvySurface).toBe("webmcp");

    const staticReg = track(
      await registerStaticTalvyBrowser({
        baseUrl: ORIGIN,
        manifestUrl: "/.well-known/talvy-static.json",
        fetch: createStaticFetchMock(),
        clientActions: createClientActionRegistry(),
        modelContext: registerContext,
      }),
    );
    expect(staticReg.kind).toBe("webmcp");

    const calcAction = defineClientAction({
      name: "calcTax",
      description: "Compute tax",
      readOnly: true,
      inputSchema: z.object({ subtotal: z.number() }),
      execute: ({ subtotal }) => ({ tax: Math.round(subtotal * 0.1) }),
    });
    const clientReg = track(
      await registerClientActions([calcAction], {
        registry: createClientActionRegistry(),
        modelContext: registerContext,
      }),
    );
    expect(clientReg.kind).toBe("webmcp");

    expect([...registered.keys()].sort()).toEqual(["calcTax", "talvy_act", "talvy_query"]);

    // Merged talvy_query handles backend, static, and cross-slice batch.
    const queryTool = registered.get("talvy_query")!;
    expect(queryTool.description).toContain("products");
    expect(queryTool.description).toContain("pages");
    const batchOut = (await queryTool.execute({
      batch: [{ entity: "products" }, { entity: "pages" }],
    })) as { results: Record<string, unknown>[] };
    expect(batchOut.results[0]).toMatchObject({ entity: "products", rows: [[1, "Backpack"]] });
    expect(JSON.stringify(batchOut.results[1])).toContain("Shipping Policy");

    const taxOut = (await registered.get("calcTax")!.execute({ subtotal: 200 })) as {
      result: { data: { tax: number } };
    };
    expect(taxOut.result.data).toEqual({ tax: 20 });

    // Disposing static keeps backend talvy_query alive (downgraded to backend entities only).
    staticReg.dispose();
    expect(registered.get("talvy_query")?.description).toContain("products");
    expect(registered.get("talvy_query")?.description).not.toContain("pages");

    backendReg.dispose();
    clientReg.dispose();
    expect(registered.size).toBe(0);
    expect(document.documentElement.dataset.talvySurface).toBeUndefined();

    // provideContext-only host composes all 3 slices cleanly without throwing.
    let latestProvided: readonly WebMcpToolDefinition[] = [];
    const provideContextHost: BrowserModelContext = {
      provideContext({ tools }) {
        latestProvided = tools;
      },
    };
    const pBackend = track(
      await registerTalvyWebMcp({
        mode: "compact",
        manifest: publicBackendManifest,
        baseUrl: ORIGIN,
        fetch: createBackendFetchMock(() => publicBackendManifest),
        modelContext: provideContextHost,
      }),
    );
    const pStatic = track(
      await registerStaticTalvyBrowser({
        baseUrl: ORIGIN,
        manifestUrl: "/.well-known/talvy-static.json",
        fetch: createStaticFetchMock(),
        clientActions: createClientActionRegistry(),
        modelContext: provideContextHost,
      }),
    );
    const pClient = track(
      await registerClientActions([calcAction], {
        registry: createClientActionRegistry(),
        modelContext: provideContextHost,
      }),
    );
    expect(latestProvided.map((t) => t.name).sort()).toEqual(["calcTax", "talvy_act", "talvy_query"]);
    pBackend.dispose();
    pStatic.dispose();
    pClient.dispose();
    expect(latestProvided).toEqual([]);
  });

  it("restores human DOM when the last surface slice detaches while an api-only slice stays active", async () => {
    const app = document.getElementById("app") as HTMLElement;
    const apiOnlyClient = track(
      await registerClientActions(
        [
          defineClientAction({
            name: "ping",
            description: "Ping",
            readOnly: true,
            inputSchema: z.object({}),
            execute: () => ({ ok: true }),
          }),
        ],
        {
          registry: createClientActionRegistry(),
          mode: "api-only",
          detectAutomatedBrowser: () => true,
        },
      ),
    );
    expect(apiOnlyClient.kind).toBe("agent-surface");
    expect(document.documentElement.dataset.talvySurface).toBe("api-only");
    expect(app.hidden).toBe(false);

    const backendSurface = track(
      await registerTalvyAgentSurface({
        manifest: publicBackendManifest,
        baseUrl: ORIGIN,
        fetch: createBackendFetchMock(() => publicBackendManifest),
        mode: "surface",
        detectAutomatedBrowser: () => true,
      }),
    );
    expect(backendSurface.state.kind).toBe("surface-active");
    expect(document.documentElement.dataset.talvySurface).toBe("surface");
    expect(app.hidden).toBe(true);

    // Detaching the surface slice while api-only client actions remain must restore human UI.
    backendSurface.dispose();
    expect(document.documentElement.dataset.talvySurface).toBe("api-only");
    expect(app.hidden).toBe(false);
    expect(document.querySelector('[data-talvy-agent-surface="js-pure"]')).toBeNull();
    apiOnlyClient.dispose();
  });

  it("aligns colliding standalone action precedence between describe() and act()", async () => {
    const backendManifestWithAction: TalvyDiscoveryManifest = {
      ...publicBackendManifest,
      actions: [
        {
          name: "quote",
          risk: "reversible",
          description: "Backend quote action",
          paramsSchema: { type: "object", properties: {}, additionalProperties: false },
        },
      ],
    };
    const backendFetch: typeof globalThis.fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.endsWith("/api/talvy/action")) {
        const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        return new Response(
          JSON.stringify({
            result: {
              status: "executed",
              done: true,
              receiptId: "rcpt_quote_1",
              entity: "$standalone",
              action: body["action"],
              ids: [],
              data: { source: "backend", action: body["action"] },
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response("not found", { status: 404 });
    };

    const backend = track(
      await registerTalvyAgentSurface({
        manifest: backendManifestWithAction,
        baseUrl: ORIGIN,
        fetch: backendFetch,
        mode: "api-only",
        detectAutomatedBrowser: () => true,
      }),
    );
    const client = track(
      await registerClientActions(
        [
          defineClientAction({
            name: "quote",
            description: "Client quote action",
            readOnly: true,
            inputSchema: z.object({}),
            execute: () => ({ source: "client" }),
          }),
        ],
        {
          registry: createClientActionRegistry(),
          mode: "api-only",
          detectAutomatedBrowser: () => true,
        },
      ),
    );

    const described = (await backend.api!.describe()).actions?.find((a) => a.name === "quote");
    expect(described?.description).toBe("Backend quote action");
    const result = await backend.api!.act({ action: "quote" });
    expect(result).toMatchObject({ result: { status: "executed", data: { source: "backend", action: "quote" } } });

    backend.dispose();
    client.dispose();
  });

  it("activates after initial 401 on refresh() and clears identity badge on sign-out", async () => {
    let signedIn = false;
    const authFetch: typeof globalThis.fetch = async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.endsWith("/.well-known/talvy.json")) {
        if (!signedIn) {
          return new Response(JSON.stringify({ error: { code: "UNAUTHORIZED", message: "Sign in" } }), {
            status: 401,
            headers: { "content-type": "application/json" },
          });
        }
        return new Response(JSON.stringify(fullBackendManifest), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response("not found", { status: 404 });
    };

    const reg = track(
      await registerTalvyAgentSurface({
        baseUrl: ORIGIN,
        identity: "alice@example.com",
        fetch: authFetch,
        mode: "surface",
        detectAutomatedBrowser: () => true,
      }),
    );
    expect(reg.state).toEqual({ kind: "inactive", reason: "unauthenticated" });
    expect(reg.api).toBeNull();

    // SPA sign-in followed by refresh() activates the live surface.
    signedIn = true;
    await reg.refresh();
    expect(reg.state.kind).toBe("surface-active");
    expect((await reg.api!.describe()).entities.map((e) => e.name)).toEqual(["products", "orders"]);
    const badge = document.querySelector('[data-talvy-agent-surface="js-pure"] header span') as HTMLElement | null;
    expect(badge?.textContent).toBe("alice@example.com");
    expect(badge?.hidden).toBe(false);

    // SPA sign-out followed by refresh() fails closed and hides the identity badge.
    signedIn = false;
    await reg.refresh();
    expect((await reg.api!.describe()).entities).toEqual([]);
    expect(badge?.textContent).toBe("");
    expect(badge?.hidden).toBe(true);
    reg.dispose();
  });

  it("scopes client and static registration handles to their own slice, cleans up listeners/registry, and blocks disposed switchToStandardUi", async () => {
    const backendFetch = createBackendFetchMock(() => fullBackendManifest);
    const staticFetch = createStaticFetchMock();
    const clientRegistry = createClientActionRegistry();
    const staticRegistry = createClientActionRegistry();

    const calcShipping = defineClientAction({
      name: "calcShipping",
      description: "Calculate shipping",
      readOnly: true,
      inputSchema: z.object({ kg: z.number().positive() }),
      execute: ({ kg }) => ({ cents: kg * 100 }),
    });
    const toggleHelp = defineClientAction({
      name: "toggleHelp",
      description: "Toggle help drawer",
      readOnly: true,
      inputSchema: z.object({}),
      execute: () => ({ open: true }),
    });

    const clientController = new AbortController();
    const staticController = new AbortController();
    const clientRemoveSpy = vi.spyOn(clientController.signal, "removeEventListener");
    const staticRemoveSpy = vi.spyOn(staticController.signal, "removeEventListener");

    const backendReg = track(
      await registerTalvyAgentSurface({
        baseUrl: ORIGIN,
        fetch: backendFetch,
      }),
    );
    const staticReg = track(
      await registerStaticTalvyBrowser({
        baseUrl: ORIGIN,
        manifestUrl: "/.well-known/talvy-static.json",
        fetch: staticFetch,
        clientActions: staticRegistry,
        actions: [toggleHelp],
        signal: staticController.signal,
      }),
    );
    const clientReg = track(
      await registerClientActions([calcShipping], {
        registry: clientRegistry,
        signal: clientController.signal,
      }),
    );

    expect(staticReg.kind).toBe("agent-surface");
    expect(clientReg.kind).toBe("agent-surface");
    if (staticReg.kind !== "agent-surface" || clientReg.kind !== "agent-surface") {
      throw new Error("Expected agent-surface registrations");
    }

    expect(clientRegistry.has("calcShipping")).toBe(true);
    expect(staticRegistry.has("toggleHelp")).toBe(true);

    // Disposing clientReg.registration only detaches the client slice and removes its registry entry + abort listener.
    clientReg.registration.dispose();
    expect(clientReg.registration.state).toEqual({ kind: "inactive", reason: "disposed" });
    expect(clientReg.registration.api).toBeNull();
    expect(clientRegistry.has("calcShipping")).toBe(false);
    expect(clientRemoveSpy).toHaveBeenCalledWith("abort", expect.any(Function));
    expect(backendReg.state.kind).toBe("surface-active");
    expect((await backendReg.api!.describe()).entities.map((e) => e.name)).toEqual([
      "products",
      "orders",
      "pages",
    ]);

    // A disposed slice handle cannot switch remaining active slices to human UI.
    clientReg.registration.switchToStandardUi();
    expect(backendReg.state.kind).toBe("surface-active");
    expect(document.documentElement.dataset.talvySurface).toBe("surface");
    expect(document.querySelectorAll("[data-talvy-agent-surface]").length).toBe(1);

    // Disposing staticReg.registration only detaches static slice, cleans up inline actions + listener, and keeps backend alive.
    staticReg.registration.dispose();
    expect(staticReg.registration.state).toEqual({ kind: "inactive", reason: "disposed" });
    expect(staticReg.registration.api).toBeNull();
    expect(staticRegistry.has("toggleHelp")).toBe(false);
    expect(staticRemoveSpy).toHaveBeenCalledWith("abort", expect.any(Function));
    expect(backendReg.state.kind).toBe("surface-active");
    expect((await backendReg.api!.describe()).entities.map((e) => e.name)).toEqual([
      "products",
      "orders",
    ]);

    staticReg.registration.switchToStandardUi();
    expect(backendReg.state.kind).toBe("surface-active");
    expect(document.documentElement.dataset.talvySurface).toBe("surface");

    // Backend query still succeeds after sibling handles were disposed.
    const productRes = await backendReg.api!.query({ entity: "products" });
    expect(productRes["rows"]).toEqual([[1, "Backpack"]]);

    // Aborting a slice's AbortSignal runs the same single-slice teardown without touching sibling backend.
    const abortableController = new AbortController();
    const abortableClient = track(
      await registerClientActions([calcShipping], {
        registry: clientRegistry,
        signal: abortableController.signal,
      }),
    );
    expect(clientRegistry.has("calcShipping")).toBe(true);
    abortableController.abort();
    expect(clientRegistry.has("calcShipping")).toBe(false);
    if (abortableClient.kind === "agent-surface") {
      expect(abortableClient.registration.state).toEqual({ kind: "inactive", reason: "disposed" });
      expect(abortableClient.registration.api).toBeNull();
    }
    expect(backendReg.state.kind).toBe("surface-active");

    backendReg.dispose();
    expect(Reflect.get(window, "talvy")).toBeUndefined();
  });

  it("coalesces concurrent refresh() on unauthenticated registration and respects AbortSignal disposal", async () => {
    let signedIn = false;
    let releaseManifest: (() => void) | null = null;
    let discoveryCalls = 0;

    const delayedFetch = vi.fn<typeof globalThis.fetch>(async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.endsWith("/.well-known/talvy.json")) {
        discoveryCalls += 1;
        if (!signedIn) {
          return jsonResponse({ error: { code: "UNAUTHORIZED", message: "Sign in" } }, 401);
        }
        await new Promise<void>((resolve) => {
          releaseManifest = resolve;
        });
        return jsonResponse(fullBackendManifest);
      }
      return new Response("Not Found", { status: 404 });
    });

    const reg = track(
      await registerTalvyAgentSurface({
        baseUrl: ORIGIN,
        fetch: delayedFetch,
      }),
    );
    expect(reg.state).toEqual({ kind: "inactive", reason: "unauthenticated" });
    expect(discoveryCalls).toBe(1);

    // Concurrent refresh() calls coalesce into a single activation without throwing duplicate errors.
    signedIn = true;
    const p1 = reg.refresh();
    const p2 = reg.refresh();
    await vi.waitFor(() => {
      expect(releaseManifest).not.toBeNull();
    });
    expect(discoveryCalls).toBe(2);
    releaseManifest!();
    await Promise.all([p1, p2]);

    expect(reg.state.kind).toBe("surface-active");
    expect(document.querySelectorAll("[data-talvy-agent-surface]").length).toBe(1);
    expect((await reg.api!.describe()).entities.map((e) => e.name)).toEqual(["products", "orders"]);
    reg.dispose();

    // Unauthenticated registration wired to AbortSignal transitions to disposed on abort.
    signedIn = false;
    const controller = new AbortController();
    const abortReg = track(
      await registerTalvyAgentSurface({
        baseUrl: ORIGIN,
        fetch: delayedFetch,
        signal: controller.signal,
      }),
    );
    expect(abortReg.state).toEqual({ kind: "inactive", reason: "unauthenticated" });
    const callsBeforeAbort = discoveryCalls;
    controller.abort();
    expect(abortReg.state).toEqual({ kind: "inactive", reason: "disposed" });
    expect(abortReg.api).toBeNull();
    await abortReg.refresh();
    expect(discoveryCalls).toBe(callsBeforeAbort);
  });

  it("enforces fail-closed auth revocation on sign-out, aborts in-flight RPC, blocks stale refresh resurrection, and restores identity on re-sign-in", async () => {
    let manifestResponseMode: "full" | "unauthorized" | "slow-full" = "full";
    let releaseSlowRefresh: (() => void) | null = null;
    let queryAborted = false;
    let blockNextQuery = false;
    const seenPostHeaders: Headers[] = [];

    const authFetch = vi.fn<typeof globalThis.fetch>(async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.endsWith("/.well-known/talvy.json")) {
        if (manifestResponseMode === "unauthorized") {
          return jsonResponse({ error: { code: "UNAUTHORIZED", message: "Signed out" } }, 401);
        }
        if (manifestResponseMode === "slow-full") {
          // Intentionally ignore abort signal to verify monotonic generation prevents resurrection.
          await new Promise<void>((resolve) => {
            releaseSlowRefresh = resolve;
          });
          return jsonResponse(fullBackendManifest);
        }
        return jsonResponse(fullBackendManifest);
      }

      if (init?.method === "POST") {
        seenPostHeaders.push(new Headers(init.headers));
      }

      if (url.endsWith("/api/talvy/query")) {
        if (blockNextQuery) {
          blockNextQuery = false;
          return new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener("abort", () => {
              queryAborted = true;
              reject(new DOMException("Aborted", "AbortError"));
            });
          });
        }
        return jsonResponse({ entity: "orders", cols: ["id", "status"], rows: [[101, "paid"]] });
      }
      if (url.endsWith("/api/talvy/confirmations")) {
        return jsonResponse({ confirmationId: "conf_1", status: "pending" });
      }
      return new Response("Not Found", { status: 404 });
    });

    const staticReg = track(
      await registerStaticTalvyBrowser({
        baseUrl: ORIGIN,
        manifestUrl: "/.well-known/talvy-static.json",
        fetch: createStaticFetchMock(),
        clientActions: createClientActionRegistry(),
      }),
    );
    const localAction = defineClientAction({
      name: "localPing",
      description: "Ping local client action",
      readOnly: true,
      inputSchema: z.object({}),
      execute: () => ({ pong: true }),
    });
    const clientReg = track(
      await registerClientActions([localAction], {
        registry: createClientActionRegistry(),
      }),
    );

    const reg = track(
      await registerTalvyAgentSurface({
        baseUrl: ORIGIN,
        identity: "alice@example.com",
        headers: { Authorization: "Bearer secret-token" },
        fetch: authFetch,
      }),
    );

    const badge = document.querySelector(
      '[data-talvy-agent-surface="js-pure"] header span',
    ) as HTMLElement | null;
    expect(badge?.textContent).toBe("alice@example.com");
    expect(badge?.hidden).toBe(false);

    // Start an in-flight backend query and a slow pre-sign-out refresh before sign-out.
    blockNextQuery = true;
    const inFlightQuery = reg.api!.query({ entity: "orders" });

    manifestResponseMode = "slow-full";
    const slowRefresh = reg.refresh();
    await vi.waitFor(() => {
      expect(releaseSlowRefresh).not.toBeNull();
    });

    // Fast 401 sign-out refresh overtakes the slow refresh and revokes the session.
    manifestResponseMode = "unauthorized";
    await reg.refresh();

    await expect(inFlightQuery).rejects.toThrow();
    expect(queryAborted).toBe(true);
    expect(badge?.textContent).toBe("");
    expect(badge?.hidden).toBe(true);

    // Slow pre-sign-out refresh resolving late MUST NOT resurrect stale authenticated entities.
    releaseSlowRefresh!();
    await slowRefresh;
    expect((await reg.api!.describe()).entities.map((e) => e.name)).toEqual(["pages"]);
    expect(badge?.textContent).toBe("");
    expect(badge?.hidden).toBe(true);

    // After sign-out, query(), batch query, act(), and check() fail closed locally with UNAUTHORIZED and 0 POSTs.
    const postCountAtSignOut = seenPostHeaders.length;
    const revokedError = await reg.api!.query({ entity: "orders" }).catch((err: unknown) => err);
    expect(revokedError).toBeInstanceOf(TalvyError);
    expect(revokedError).toMatchObject({ code: "UNAUTHORIZED" });
    await expect(
      reg.api!.query({ batch: [{ entity: "pages" }, { entity: "orders" }] }),
    ).rejects.toMatchObject({
      name: "TalvyError",
      code: "UNAUTHORIZED",
    });
    await expect(
      reg.api!.act({ entity: "orders", action: "refund", ids: [101] }),
    ).rejects.toMatchObject({
      name: "TalvyError",
      code: "UNAUTHORIZED",
    });
    await expect(reg.api!.act({ action: "serverOnlyAction" })).rejects.toMatchObject({
      name: "TalvyError",
      code: "UNAUTHORIZED",
    });
    await expect(reg.api!.check("conf_1")).rejects.toMatchObject({
      name: "TalvyError",
      code: "UNAUTHORIZED",
    });
    expect(seenPostHeaders.length).toBe(postCountAtSignOut);

    // Sibling public static pages and local client actions keep working while backend is revoked.
    const staticPageRes = await reg.api!.query({ entity: "pages", where: { id: "shipping" } });
    expect(JSON.stringify(staticPageRes)).toContain("Shipping Policy");
    const localRes = await reg.api!.act({ action: "localPing" });
    expect(localRes["result"]).toMatchObject({ status: "executed", data: { pong: true } });
    expect(seenPostHeaders.length).toBe(postCountAtSignOut);

    // Re-sign-in refresh restores entities, configured headers, fresh RPC signal, and identity badge.
    manifestResponseMode = "full";
    await reg.refresh();
    expect((await reg.api!.describe()).entities.map((e) => e.name)).toEqual([
      "products",
      "orders",
      "pages",
    ]);
    expect(badge?.textContent).toBe("alice@example.com");
    expect(badge?.hidden).toBe(false);

    const restoredQuery = await reg.api!.query({ entity: "orders" });
    expect(restoredQuery["rows"]).toEqual([[101, "paid"]]);
    expect(seenPostHeaders[seenPostHeaders.length - 1]?.get("authorization")).toBe(
      "Bearer secret-token",
    );
    const checkRes = await reg.api!.check("conf_1");
    expect(checkRes).toEqual({ confirmationId: "conf_1", status: "pending" });

    reg.dispose();
    staticReg.dispose();
    clientReg.dispose();
  });

  it("prevents orphaned talvy_query tools during async registerTool dispose race and serializes concurrent startup", async () => {
    const activeNamesSymbol = Symbol.for("talvy.webMcpActiveNames.v1");

    // 1. Dispose race: r2.dispose(); r1.dispose(); resolveSlow() leaves 0 orphaned tools and clean active set.
    const raceTools = new Map<string, WebMcpToolDefinition>();
    let delayNextQueryRegister = false;
    let resolveSlowRegister: (() => void) | null = null;
    const raceContext: BrowserModelContext = {
      registerTool(tool) {
        if (tool.name === "talvy_query" && delayNextQueryRegister) {
          delayNextQueryRegister = false;
          return new Promise<void>((resolve) => {
            resolveSlowRegister = () => {
              // Simulate a slow host that inserts the tool right as its promise resolves.
              raceTools.set(tool.name, tool);
              resolve();
            };
          });
        }
        raceTools.set(tool.name, tool);
      },
      unregisterTool(name) {
        raceTools.delete(name);
      },
    };

    const r1 = track(
      await registerTalvyWebMcp({
        mode: "compact",
        manifest: fullBackendManifest,
        baseUrl: ORIGIN,
        fetch: createBackendFetchMock(() => fullBackendManifest),
        modelContext: raceContext,
      }),
    );
    const r2 = track(
      await registerStaticTalvyBrowser({
        baseUrl: ORIGIN,
        manifestUrl: "/.well-known/talvy-static.json",
        fetch: createStaticFetchMock(),
        clientActions: createClientActionRegistry(),
        modelContext: raceContext,
      }),
    );
    expect(raceTools.has("talvy_query")).toBe(true);

    delayNextQueryRegister = true;
    r2.dispose();
    expect(resolveSlowRegister).not.toBeNull();
    r1.dispose();
    resolveSlowRegister!();
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(raceTools.has("talvy_query")).toBe(false);
    expect(raceTools.size).toBe(0);
    const activeMap = Reflect.get(globalThis, activeNamesSymbol) as
      | WeakMap<BrowserModelContext, Set<string>>
      | undefined;
    expect(activeMap?.get(raceContext)?.has("talvy_query")).toBe(false);

    // 2. Concurrent startup with async registerTool serializes cleanly without overlapping talvy_query registrations.
    const concurrentTools = new Map<string, WebMcpToolDefinition>();
    let inFlightQueryRegisters = 0;
    let maxConcurrentQueryRegisters = 0;
    let rejectFirstSuperseded = true;

    const asyncContext: BrowserModelContext = {
      async registerTool(tool, opts) {
        if (tool.name === "talvy_query") {
          inFlightQueryRegisters += 1;
          maxConcurrentQueryRegisters = Math.max(
            maxConcurrentQueryRegisters,
            inFlightQueryRegisters,
          );
          if (concurrentTools.has("talvy_query")) {
            inFlightQueryRegisters -= 1;
            throw new Error("Overlapping duplicate talvy_query registration");
          }
          await new Promise((resolve) => setTimeout(resolve, 5));
          inFlightQueryRegisters -= 1;
          if (opts?.signal?.aborted && rejectFirstSuperseded) {
            rejectFirstSuperseded = false;
            throw new DOMException("Superseded", "AbortError");
          }
        }
        concurrentTools.set(tool.name, tool);
        opts?.signal?.addEventListener("abort", () => {
          if (concurrentTools.get(tool.name) === tool) {
            concurrentTools.delete(tool.name);
          }
        });
      },
      unregisterTool(name) {
        concurrentTools.delete(name);
      },
    };

    const [cBackend, cStatic] = await Promise.all([
      registerTalvyWebMcp({
        mode: "compact",
        manifest: fullBackendManifest,
        baseUrl: ORIGIN,
        fetch: createBackendFetchMock(() => fullBackendManifest),
        modelContext: asyncContext,
      }),
      registerStaticTalvyBrowser({
        baseUrl: ORIGIN,
        manifestUrl: "/.well-known/talvy-static.json",
        fetch: createStaticFetchMock(),
        clientActions: createClientActionRegistry(),
        modelContext: asyncContext,
      }),
    ]);
    track(cBackend);
    track(cStatic);

    expect(maxConcurrentQueryRegisters).toBe(1);
    expect(cBackend.supported).toBe(true);
    expect(cBackend.registeredTools).toContain("talvy_query");
    expect(cStatic.kind).toBe("webmcp");
    if (cStatic.kind === "webmcp") {
      expect(cStatic.registration.registeredTools).toContain("talvy_query");
    }

    const composedQuery = concurrentTools.get("talvy_query");
    expect(composedQuery?.description).toContain("products");
    expect(composedQuery?.description).toContain("orders");
    expect(composedQuery?.description).toContain("pages");

    const composedBatch = (await composedQuery!.execute({
      batch: [{ entity: "products" }, { entity: "pages" }],
    })) as { results: Record<string, unknown>[] };
    expect(composedBatch.results[0]).toMatchObject({ entity: "products", rows: [[1, "Backpack"]] });
    expect(JSON.stringify(composedBatch.results[1])).toContain("Shipping Policy");

    cBackend.dispose();
    cStatic.dispose();
    await new Promise((resolve) => setTimeout(resolve, 15));
    expect(concurrentTools.size).toBe(0);
    expect(activeMap?.get(asyncContext)?.has("talvy_query")).toBe(false);
  });

  it("migrates DOM surface cleanly across slotA -> slotB -> slotA and restores vacated siblings", async () => {
    document.body.innerHTML =
      "<div id='slotA'><div id='a-ui'>Slot A UI</div></div><div id='slotB'><div id='b-ui'>Slot B UI</div></div>";
    const slotA = document.getElementById("slotA") as HTMLElement;
    const slotB = document.getElementById("slotB") as HTMLElement;
    const aUi = document.getElementById("a-ui") as HTMLElement;
    const bUi = document.getElementById("b-ui") as HTMLElement;

    const clientReg = track(
      await registerClientActions(
        [
          defineClientAction({
            name: "slotPing",
            description: "Ping",
            readOnly: true,
            inputSchema: z.object({}),
            execute: () => ({ ok: true }),
          }),
        ],
        {
          registry: createClientActionRegistry(),
          target: slotA,
        },
      ),
    );

    expect(slotA.querySelectorAll("[data-talvy-agent-surface]").length).toBe(1);
    expect(slotB.querySelectorAll("[data-talvy-agent-surface]").length).toBe(0);
    expect(aUi.hidden).toBe(true);
    expect(bUi.hidden).toBe(false);

    // Attaching backend on slotB migrates surface to slotB and restores slotA's hidden siblings.
    const backendReg = track(
      await registerTalvyAgentSurface({
        manifest: publicBackendManifest,
        baseUrl: ORIGIN,
        fetch: createBackendFetchMock(() => publicBackendManifest),
        target: slotB,
      }),
    );

    expect(slotA.querySelectorAll("[data-talvy-agent-surface]").length).toBe(0);
    expect(slotB.querySelectorAll("[data-talvy-agent-surface]").length).toBe(1);
    expect(aUi.hidden).toBe(false);
    expect(bUi.hidden).toBe(true);

    // Disposing backend migrates surface back to slotA and restores slotB's hidden siblings.
    backendReg.dispose();
    expect(slotA.querySelectorAll("[data-talvy-agent-surface]").length).toBe(1);
    expect(slotB.querySelectorAll("[data-talvy-agent-surface]").length).toBe(0);
    expect(aUi.hidden).toBe(true);
    expect(bUi.hidden).toBe(false);

    // Disposing client slice unmounts completely and restores slotA's siblings.
    clientReg.dispose();
    expect(slotA.querySelectorAll("[data-talvy-agent-surface]").length).toBe(0);
    expect(aUi.hidden).toBe(false);
    expect(bUi.hidden).toBe(false);
    expect(Reflect.get(window, "talvy")).toBeUndefined();
  });

  it("anchors default client action registry and mounted WebMCP registry actions on globalThis via Symbol.for", async () => {
    const defaultRegistry = getDefaultClientActionRegistry();
    const defaultRegistryMap = Reflect.get(
      globalThis,
      Symbol.for("talvy.defaultClientActionRegistry.v1"),
    ) as WeakMap<object, unknown> | undefined;
    expect(defaultRegistryMap).toBeInstanceOf(WeakMap);
    expect(defaultRegistryMap?.get(window)).toBe(defaultRegistry);

    const registered = new Map<string, WebMcpToolDefinition>();
    const context: BrowserModelContext = {
      registerTool(tool) {
        registered.set(tool.name, tool);
      },
      unregisterTool(name) {
        registered.delete(name);
      },
    };
    const customRegistry = createClientActionRegistry();
    const crossBundleAction = defineClientAction({
      name: "crossBundleTool",
      description: "Cross-bundle tool",
      readOnly: true,
      inputSchema: z.object({}),
      execute: () => ({ ok: true }),
    });

    const reg = track(
      await registerClientActions([crossBundleAction], {
        registry: customRegistry,
        modelContext: context,
      }),
    );

    const mountedMap = Reflect.get(
      globalThis,
      Symbol.for("talvy.mountedRegistryActions.v1"),
    ) as WeakMap<object, WeakMap<object, Set<string>>> | undefined;
    expect(mountedMap).toBeInstanceOf(WeakMap);
    expect(mountedMap?.get(context)?.get(customRegistry)?.has("crossBundleTool")).toBe(true);

    reg.dispose();
    expect(mountedMap?.get(context)?.get(customRegistry)?.has("crossBundleTool")).toBe(false);
  });

  it("handles irreversible backend actions in composed browser host and composed WebMCP without exposing confirm", async () => {
    const manifestWithDelete: TalvyDiscoveryManifest = {
      ...fullBackendManifest,
      entities: fullBackendManifest.entities.map((entity) =>
        entity.name === "orders"
          ? {
              ...entity,
              actions: [
                ...entity.actions,
                {
                  name: "deleteOrder",
                  risk: "irreversible",
                  description: "Permanently delete an order",
                  paramsSchema: {
                    type: "object",
                    properties: { reason: { type: "string" } },
                    required: ["reason"],
                    additionalProperties: false,
                  },
                },
              ],
            }
          : entity,
      ),
    };

    const recordedSources: { readonly url: string; readonly source: string | null }[] = [];
    const irreversibleFetch = vi.fn<typeof globalThis.fetch>(async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      recordedSources.push({
        url,
        source: new Headers(init?.headers).get(TALVY_SOURCE_HEADER),
      });
      if (url.endsWith("/api/talvy/action")) {
        return jsonResponse({
          approvalUrl: "/approve/conf_del_101",
          result: {
            status: "awaiting_human_confirmation",
            done: false,
            confirmation: {
              confirmationId: "conf_del_101",
              entity: "orders",
              action: "deleteOrder",
              summary: "Delete order 101",
              ids: [101],
              total: null,
              expiresAt: "2027-01-02T06:00:00.000Z",
            },
          },
        });
      }
      if (url.endsWith("/api/talvy/confirmations")) {
        return jsonResponse({
          confirmationId: "conf_del_101",
          status: "pending",
          entity: "orders",
          action: "deleteOrder",
        });
      }
      return new Response("Not Found", { status: 404 });
    });

    const helperAction = defineClientAction({
      name: "formatOrderId",
      description: "Format order ID",
      readOnly: true,
      inputSchema: z.object({ id: z.number() }),
      execute: ({ id }) => ({ formatted: `ORD-${id}` }),
    });

    // 1. Composed browser host (backend + static + clientActions).
    const hostConfirmations: PendingConfirmationView[] = [];
    const hostBackend = track(
      await registerTalvyAgentSurface({
        manifest: manifestWithDelete,
        baseUrl: ORIGIN,
        fetch: irreversibleFetch,
        onConfirmationRequired: (confirmation) => {
          hostConfirmations.push(confirmation);
        },
      }),
    );
    const hostStatic = track(
      await registerStaticTalvyBrowser({
        baseUrl: ORIGIN,
        manifestUrl: "/.well-known/talvy-static.json",
        fetch: createStaticFetchMock(),
        clientActions: createClientActionRegistry(),
      }),
    );
    const hostClient = track(
      await registerClientActions([helperAction], {
        registry: createClientActionRegistry(),
      }),
    );

    const api = hostBackend.api!;
    expect("confirm" in api).toBe(false);

    const stagedHost = await api.act({
      entity: "orders",
      action: "deleteOrder",
      ids: [101],
      params: { reason: "duplicate" },
    });
    expect(stagedHost["result"]).toMatchObject({
      status: "awaiting_human_confirmation",
      done: false,
      confirmation: { confirmationId: "conf_del_101" },
    });
    expect(stagedHost["approvalUrl"]).toBe(`${ORIGIN}/approve/conf_del_101`);
    expect(hostConfirmations).toHaveLength(1);
    expect(hostConfirmations[0]?.confirmationId).toBe("conf_del_101");

    const checkedHost = await api.check("conf_del_101");
    expect(checkedHost).toMatchObject({
      confirmationId: "conf_del_101",
      status: "pending",
    });

    hostBackend.dispose();
    hostStatic.dispose();
    hostClient.dispose();

    // 2. Composed WebMCP (backend + static + clientActions).
    const webMcpTools = new Map<string, WebMcpToolDefinition>();
    const webMcpContext: BrowserModelContext = {
      registerTool(tool) {
        webMcpTools.set(tool.name, tool);
      },
      unregisterTool(name) {
        webMcpTools.delete(name);
      },
    };
    const webMcpConfirmations: PendingConfirmationView[] = [];
    const wmBackend = track(
      await registerTalvyWebMcp({
        mode: "compact",
        manifest: manifestWithDelete,
        baseUrl: ORIGIN,
        fetch: irreversibleFetch,
        modelContext: webMcpContext,
        onConfirmationRequired: (confirmation) => {
          webMcpConfirmations.push(confirmation);
        },
      }),
    );
    const wmStatic = track(
      await registerStaticTalvyBrowser({
        baseUrl: ORIGIN,
        manifestUrl: "/.well-known/talvy-static.json",
        fetch: createStaticFetchMock(),
        clientActions: createClientActionRegistry(),
        modelContext: webMcpContext,
      }),
    );
    const wmClient = track(
      await registerClientActions([helperAction], {
        registry: createClientActionRegistry(),
        modelContext: webMcpContext,
      }),
    );

    expect([...webMcpTools.keys()].sort()).toEqual([
      "formatOrderId",
      "talvy_act",
      "talvy_check",
      "talvy_query",
    ]);
    expect(webMcpTools.has("confirm")).toBe(false);

    const stagedWebMcp = (await webMcpTools.get("talvy_act")!.execute({
      entity: "orders",
      action: "deleteOrder",
      ids: [101],
      params: { reason: "duplicate" },
    })) as Record<string, unknown>;
    expect(stagedWebMcp["result"]).toMatchObject({
      status: "awaiting_human_confirmation",
      done: false,
      confirmation: { confirmationId: "conf_del_101" },
    });
    expect(webMcpConfirmations).toHaveLength(1);
    expect(webMcpConfirmations[0]?.confirmationId).toBe("conf_del_101");

    const checkedWebMcp = await webMcpTools.get("talvy_check")!.execute({
      confirmationId: "conf_del_101",
    });
    expect(checkedWebMcp).toMatchObject({
      confirmationId: "conf_del_101",
      status: "pending",
    });

    const actionCalls = recordedSources.filter((entry) => entry.url.endsWith("/api/talvy/action"));
    const checkCalls = recordedSources.filter((entry) =>
      entry.url.endsWith("/api/talvy/confirmations"),
    );
    expect(actionCalls).toHaveLength(2);
    expect(checkCalls).toHaveLength(2);
    for (const call of [...actionCalls, ...checkCalls]) {
      expect(call.source).toBe(TALVY_WEBMCP_SOURCE);
    }

    wmBackend.dispose();
    wmStatic.dispose();
    wmClient.dispose();
  });

  it("aborts in-flight refresh discovery on dispose without mutating DOM or colliding with a replacement registration", async () => {
    const app = document.getElementById("app") as HTMLElement;
    let callCount = 0;
    let capturedRefreshSignal: AbortSignal | null = null;
    let refreshSignalAborted = false;
    let releaseRefreshFetch: (() => void) | null = null;

    const discoveryFetch = vi.fn<typeof globalThis.fetch>(async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.endsWith("/.well-known/talvy.json")) {
        callCount += 1;
        if (callCount === 1) {
          return jsonResponse({ error: { code: "UNAUTHORIZED", message: "Sign in" } }, 401);
        }
        capturedRefreshSignal = init?.signal ?? null;
        capturedRefreshSignal?.addEventListener("abort", () => {
          refreshSignalAborted = true;
        });
        await new Promise<void>((resolve) => {
          releaseRefreshFetch = resolve;
        });
        // Resolve with a valid manifest even after abort to prove DOM/window.talvy never flash.
        return jsonResponse(fullBackendManifest);
      }
      return new Response("Not Found", { status: 404 });
    });

    const reg = track(
      await registerTalvyAgentSurface({
        baseUrl: ORIGIN,
        fetch: discoveryFetch,
      }),
    );
    expect(reg.state).toEqual({ kind: "inactive", reason: "unauthenticated" });

    const refreshPromise = reg.refresh();
    await vi.waitFor(() => {
      expect(releaseRefreshFetch).not.toBeNull();
    });
    expect(capturedRefreshSignal).not.toBeNull();
    expect(capturedRefreshSignal!.aborted).toBe(false);

    // Disposing mid-refresh aborts the fetch signal immediately and prevents DOM mutation.
    reg.dispose();
    expect(capturedRefreshSignal!.aborted).toBe(true);
    expect(refreshSignalAborted).toBe(true);
    expect(reg.state).toEqual({ kind: "inactive", reason: "disposed" });
    expect(document.querySelector("[data-talvy-agent-surface]")).toBeNull();
    expect(app.hidden).toBe(false);
    expect(Reflect.get(window, "talvy")).toBeUndefined();

    // Register a replacement on the same globalName before the stale fetch settles.
    const replacement = track(
      await registerTalvyAgentSurface({
        manifest: fullBackendManifest,
        baseUrl: ORIGIN,
        fetch: createBackendFetchMock(() => fullBackendManifest),
      }),
    );
    expect(replacement.state.kind).toBe("surface-active");
    expect(document.querySelectorAll("[data-talvy-agent-surface]").length).toBe(1);

    // Even when the aborted fetch resolves late, it does not throw, mount, or disrupt the replacement.
    releaseRefreshFetch!();
    await refreshPromise;
    expect(reg.state).toEqual({ kind: "inactive", reason: "disposed" });
    expect(reg.api).toBeNull();
    expect(replacement.state.kind).toBe("surface-active");
    expect(document.querySelectorAll("[data-talvy-agent-surface]").length).toBe(1);
    expect(Reflect.get(window, "talvy")).toBe(replacement.api);

    replacement.dispose();
    expect(document.querySelector("[data-talvy-agent-surface]")).toBeNull();
    expect(app.hidden).toBe(false);
  });

  it("degrades Host A cleanly to api-only without throwing or hijacking DOM when Host B claims a vacated slot", async () => {
    document.body.innerHTML =
      "<div id='slotA'><div id='a-ui'>Slot A UI</div></div><div id='slotB'><div id='b-ui'>Slot B UI</div></div>";
    const slotA = document.getElementById("slotA") as HTMLElement;
    const slotB = document.getElementById("slotB") as HTMLElement;
    const aUi = document.getElementById("a-ui") as HTMLElement;
    const bUi = document.getElementById("b-ui") as HTMLElement;

    const clientAction = defineClientAction({
      name: "slotAPing",
      description: "Ping from slot A client slice",
      readOnly: true,
      inputSchema: z.object({}),
      execute: () => ({ ok: true, from: "clientA" }),
    });

    try {
      const clientA = track(
        await registerClientActions([clientAction], {
          registry: createClientActionRegistry(),
          target: slotA,
        }),
      );
      expect(clientA.kind).toBe("agent-surface");
      expect(slotA.querySelectorAll("[data-talvy-agent-surface]").length).toBe(1);
      expect(aUi.hidden).toBe(true);

      // Host A migrates slotA -> slotB when backend attaches on slotB.
      const backendA = track(
        await registerTalvyAgentSurface({
          manifest: publicBackendManifest,
          baseUrl: ORIGIN,
          fetch: createBackendFetchMock(() => publicBackendManifest),
          target: slotB,
        }),
      );
      expect(slotA.querySelectorAll("[data-talvy-agent-surface]").length).toBe(0);
      expect(aUi.hidden).toBe(false);
      expect(slotB.querySelectorAll("[data-talvy-agent-surface]").length).toBe(1);
      expect(bUi.hidden).toBe(true);

      // Host B claims the now-vacant slotA under a separate globalName.
      const hostB = track(
        await registerTalvyAgentSurface({
          globalName: "talvyOther",
          manifest: fullBackendManifest,
          baseUrl: ORIGIN,
          fetch: createBackendFetchMock(() => fullBackendManifest),
          target: slotA,
        }),
      );
      expect(hostB.state.kind).toBe("surface-active");
      expect(slotA.querySelectorAll("[data-talvy-agent-surface]").length).toBe(1);
      expect(slotA.querySelector("[data-talvy-agent-surface] pre")?.textContent).toContain(
        "window.talvyOther",
      );
      expect(aUi.hidden).toBe(true);

      // Disposing Host A's backend on slotB must not throw, must restore slotB, leave Host B's slotA untouched,
      // and degrade Host A to api-only with clientA intact.
      expect(() => backendA.dispose()).not.toThrow();

      expect(slotB.querySelectorAll("[data-talvy-agent-surface]").length).toBe(0);
      expect(bUi.hidden).toBe(false);

      expect(slotA.querySelectorAll("[data-talvy-agent-surface]").length).toBe(1);
      expect(slotA.querySelector("[data-talvy-agent-surface] pre")?.textContent).toContain(
        "window.talvyOther",
      );
      expect(aUi.hidden).toBe(true);
      expect(hostB.state.kind).toBe("surface-active");

      if (clientA.kind !== "agent-surface") {
        throw new Error("Expected agent-surface clientA registration");
      }
      expect(clientA.registration.state.kind).toBe("api-only");
      expect(clientA.registration.api).not.toBeNull();
      expect((await clientA.registration.api!.describe()).actions?.map((a) => a.name)).toEqual([
        "slotAPing",
      ]);
      const pingResult = await clientA.registration.api!.act({ action: "slotAPing" });
      expect(pingResult["result"]).toMatchObject({
        status: "executed",
        data: { ok: true, from: "clientA" },
      });

      // Subsequent valid attach on Host A after fallback must not throw on clientA's occupied slotA.
      const extraApiOnly = track(
        await registerClientActions(
          [
            defineClientAction({
              name: "slotExtraPing",
              description: "Extra ping",
              readOnly: true,
              inputSchema: z.object({}),
              execute: () => ({ ok: true, from: "extra" }),
            }),
          ],
          {
            registry: createClientActionRegistry(),
            mode: "api-only",
          },
        ),
      );
      expect(extraApiOnly.kind).toBe("agent-surface");
      if (extraApiOnly.kind === "agent-surface") {
        expect(extraApiOnly.registration.state.kind).toBe("api-only");
        expect((await extraApiOnly.registration.api!.describe()).actions?.map((a) => a.name).sort()).toEqual([
          "slotAPing",
          "slotExtraPing",
        ]);
      }

      extraApiOnly.dispose();
      clientA.dispose();
      hostB.dispose();
      expect(slotA.querySelectorAll("[data-talvy-agent-surface]").length).toBe(0);
      expect(aUi.hidden).toBe(false);
      expect(Reflect.get(window, "talvy")).toBeUndefined();
      expect(Reflect.get(window, "talvyOther")).toBeUndefined();
    } finally {
      Reflect.deleteProperty(window, "talvyOther");
    }
  });

  it("recovers backend-only talvy_query when gen 2 transiently rejects during concurrent async WebMCP startup", async () => {
    const tools = new Map<string, WebMcpToolDefinition>();
    let queryRegisterAttempt = 0;

    const transientContext: BrowserModelContext = {
      registerTool(tool, opts) {
        if (tool.name !== "talvy_query") {
          tools.set(tool.name, tool);
          return;
        }
        queryRegisterAttempt += 1;
        const attempt = queryRegisterAttempt;
        if (attempt === 1) {
          // Gen 1 (backend-only) stays in-flight until gen 2 supersedes and aborts it.
          return new Promise<void>((_resolve, reject) => {
            opts?.signal?.addEventListener(
              "abort",
              () => reject(new DOMException("Superseded", "AbortError")),
              { once: true },
            );
          });
        }
        if (attempt === 2) {
          // Gen 2 (backend + static) transiently fails in registerTool.
          expect(tool.description).toContain("products");
          expect(tool.description).toContain("pages");
          return Promise.resolve().then(() => {
            throw new Error("Transient registerTool failure");
          });
        }
        // Gen 3 (backend-only rollback triggered by r2's catch { dispose() }) succeeds asynchronously.
        expect(tool.description).toContain("products");
        expect(tool.description).not.toContain("pages");
        return new Promise<void>((resolve) => {
          setTimeout(() => {
            if (opts?.signal?.aborted) {
              resolve();
              return;
            }
            tools.set(tool.name, tool);
            opts?.signal?.addEventListener(
              "abort",
              () => {
                if (tools.get(tool.name) === tool) {
                  tools.delete(tool.name);
                }
              },
              { once: true },
            );
            resolve();
          }, 5);
        });
      },
      unregisterTool(name) {
        tools.delete(name);
      },
    };

    const r1Promise = registerTalvyWebMcp({
      mode: "compact",
      manifest: publicBackendManifest,
      baseUrl: ORIGIN,
      fetch: createBackendFetchMock(() => publicBackendManifest),
      modelContext: transientContext,
    });
    const r2Promise = registerStaticTalvyBrowser({
      baseUrl: ORIGIN,
      manifestUrl: "/.well-known/talvy-static.json",
      fetch: createStaticFetchMock(),
      clientActions: createClientActionRegistry(),
      modelContext: transientContext,
    });

    const [r1Settled, r2Settled] = await Promise.allSettled([r1Promise, r2Promise]);

    expect(r2Settled.status).toBe("rejected");
    if (r2Settled.status === "rejected") {
      expect(String(r2Settled.reason)).toContain("Transient registerTool failure");
    }

    expect(r1Settled.status).toBe("fulfilled");
    if (r1Settled.status !== "fulfilled") {
      throw new Error("Expected r1 to fulfill");
    }
    const r1 = track(r1Settled.value);
    expect(queryRegisterAttempt).toBe(3);
    expect(r1.supported).toBe(true);
    expect(r1.registeredTools).toContain("talvy_query");
    expect(document.documentElement.dataset.talvySurface).toBe("webmcp");

    const queryTool = tools.get("talvy_query");
    expect(queryTool).toBeDefined();
    expect(queryTool!.description).toContain("products");
    expect(queryTool!.description).not.toContain("pages");

    const productRes = await queryTool!.execute({ entity: "products" });
    expect(productRes).toMatchObject({ entity: "products", rows: [[1, "Backpack"]] });
    const staticErr = (await queryTool!.execute({ entity: "pages" })) as Record<string, unknown>;
    expect(staticErr["isError"]).toBe(true);

    r1.dispose();
    expect(tools.size).toBe(0);
    expect(document.documentElement.dataset.talvySurface).toBeUndefined();
  });

  it("provides full cleanup parity for registration.dispose() on WebMCP clientActions and static registrations", async () => {
    const tools = new Map<string, WebMcpToolDefinition>();
    const modelContext: BrowserModelContext = {
      registerTool(tool) {
        tools.set(tool.name, tool);
      },
      unregisterTool(name) {
        tools.delete(name);
      },
    };

    const clientRegistry = createClientActionRegistry();
    const staticRegistry = createClientActionRegistry();

    const clientAction = defineClientAction({
      name: "webMcpClientTool",
      description: "Client tool over WebMCP",
      readOnly: true,
      inputSchema: z.object({}),
      execute: () => ({ ok: true }),
    });
    const staticInlineAction = defineClientAction({
      name: "webMcpStaticInlineTool",
      description: "Static inline action over WebMCP",
      readOnly: true,
      inputSchema: z.object({}),
      execute: () => ({ ok: true }),
    });

    const clientController = new AbortController();
    const staticController = new AbortController();
    const clientAddSpy = vi.spyOn(clientController.signal, "addEventListener");
    const clientRemoveSpy = vi.spyOn(clientController.signal, "removeEventListener");
    const staticAddSpy = vi.spyOn(staticController.signal, "addEventListener");
    const staticRemoveSpy = vi.spyOn(staticController.signal, "removeEventListener");

    const clientReg = track(
      await registerClientActions([clientAction], {
        registry: clientRegistry,
        modelContext,
        signal: clientController.signal,
      }),
    );
    const staticReg = track(
      await registerStaticTalvyBrowser({
        baseUrl: ORIGIN,
        manifestUrl: "/.well-known/talvy-static.json",
        fetch: createStaticFetchMock(),
        clientActions: staticRegistry,
        actions: [staticInlineAction],
        modelContext,
        signal: staticController.signal,
      }),
    );

    expect(clientReg.kind).toBe("webmcp");
    expect(staticReg.kind).toBe("webmcp");
    if (clientReg.kind !== "webmcp" || staticReg.kind !== "webmcp") {
      throw new Error("Expected webmcp registrations");
    }

    expect(clientRegistry.has("webMcpClientTool")).toBe(true);
    expect(staticRegistry.has("webMcpStaticInlineTool")).toBe(true);
    expect([...tools.keys()].sort()).toEqual([
      "talvy_query",
      "webMcpClientTool",
      "webMcpStaticInlineTool",
    ]);

    // Disposing via clientReg.registration.dispose() unregisters from ClientActionRegistry and removes all abort listeners.
    clientReg.registration.dispose();
    expect(clientRegistry.has("webMcpClientTool")).toBe(false);
    expect(tools.has("webMcpClientTool")).toBe(false);
    const clientAbortAdds = clientAddSpy.mock.calls.filter(([event]) => event === "abort");
    const clientAbortRemoves = clientRemoveSpy.mock.calls.filter(([event]) => event === "abort");
    expect(clientAbortAdds.length).toBeGreaterThan(0);
    expect(clientAbortRemoves).toHaveLength(clientAbortAdds.length);
    for (const [, listener] of clientAbortAdds) {
      expect(clientRemoveSpy).toHaveBeenCalledWith("abort", listener);
    }

    // Sibling static registration stays intact until its own registration.dispose() is called.
    expect(staticRegistry.has("webMcpStaticInlineTool")).toBe(true);
    expect(tools.has("webMcpStaticInlineTool")).toBe(true);
    expect(tools.has("talvy_query")).toBe(true);

    staticReg.registration.dispose();
    expect(staticRegistry.has("webMcpStaticInlineTool")).toBe(false);
    expect(tools.size).toBe(0);
    expect(document.documentElement.dataset.talvySurface).toBeUndefined();
    const staticAbortAdds = staticAddSpy.mock.calls.filter(([event]) => event === "abort");
    const staticAbortRemoves = staticRemoveSpy.mock.calls.filter(([event]) => event === "abort");
    expect(staticAbortAdds.length).toBeGreaterThan(0);
    expect(staticAbortRemoves).toHaveLength(staticAbortAdds.length);
    for (const [, listener] of staticAbortAdds) {
      expect(staticRemoveSpy).toHaveBeenCalledWith("abort", listener);
    }

    // Calling top-level dispose() after registration.dispose() is idempotent.
    expect(() => clientReg.dispose()).not.toThrow();
    expect(() => staticReg.dispose()).not.toThrow();
  });
});
