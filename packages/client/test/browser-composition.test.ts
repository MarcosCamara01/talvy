// @vitest-environment jsdom
import {
  STATIC_SITE_INDEX_VERSION,
  createStaticDiscoveryManifest,
  type StaticSiteIndex,
  type TalvyDiscoveryManifest,
} from "@talvy/core/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import {
  createClientActionRegistry,
  defineClientAction,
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
});
