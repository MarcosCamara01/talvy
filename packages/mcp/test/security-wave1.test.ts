import { createRequire } from "node:module";
import {
  createMemorySessionStore,
  createSourceEntity,
  createTalvyRuntime,
  defineAction,
  type TalvyContext,
} from "@talvy/core";
import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { createTalvyMcpHttpHandler } from "../src/http.js";
import { renderMcpAppHtml } from "../src/app-resource.js";

interface JsdomVirtualConsole {
  on(event: "jsdomError", listener: (error: Error) => void): void;
}

interface TalvyCardDomElement extends HTMLElement {
  query(params?: Readonly<Record<string, unknown>>): Promise<unknown>;
  act(input?: Readonly<Record<string, unknown>>): Promise<unknown>;
}

interface JsdomWindow {
  readonly document: Document;
  fetch?: typeof globalThis.fetch;
  addEventListener(type: string, listener: (event: { readonly error?: unknown; readonly message?: string }) => void): void;
  close(): void;
}

interface JsdomInstance {
  readonly window: JsdomWindow;
}

interface JsdomModule {
  readonly JSDOM: new (
    html: string,
    options?: {
      readonly url?: string;
      readonly runScripts?: "dangerously" | "outside-only";
      readonly virtualConsole?: JsdomVirtualConsole;
      readonly beforeParse?: (window: JsdomWindow) => void;
    },
  ) => JsdomInstance;
  readonly VirtualConsole: new () => JsdomVirtualConsole;
}

const { JSDOM, VirtualConsole } = createRequire(import.meta.url)("jsdom") as JsdomModule;

function mountMcpAppInJsdom(
  html: string,
  setup?: (window: JsdomWindow) => void,
): {
  readonly dom: JsdomInstance;
  readonly cardEl: TalvyCardDomElement;
  readonly errors: unknown[];
} {
  const errors: unknown[] = [];
  const virtualConsole = new VirtualConsole();
  virtualConsole.on("jsdomError", (error) => {
    errors.push(error);
  });

  const dom = new JSDOM(html, {
    url: "https://app.example.com/mcp-app",
    runScripts: "dangerously",
    virtualConsole,
    beforeParse(win) {
      win.addEventListener("error", (event) => {
        errors.push(event.error ?? event.message);
      });
      setup?.(win);
    },
  });

  const cardEl = dom.window.document.querySelector("talvy-card");
  if (cardEl === null) {
    dom.window.close();
    throw new Error("Expected <talvy-card> element to mount in JSDOM");
  }
  return { dom, cardEl: cardEl as TalvyCardDomElement, errors };
}

interface TestCtx extends TalvyContext {
  readonly role: "admin" | "viewer";
}

function buildRuntime() {
  const publicItems = createSourceEntity({
    name: "catalog",
    description: "Public product list",
    schema: z.object({ id: z.string(), title: z.string() }),
    expose: ["id", "title"],
    scope: (ctx: TestCtx) => ({ tenantId: ctx.tenantId }),
    source: {
      list: async () => [{ id: "p1", title: "Desk Lamp" }],
    },
  });

  const adminSecrets = createSourceEntity({
    name: "admin_payouts",
    description: "Restricted payout ledger",
    schema: z.object({
      id: z.string(),
      tier: z.enum(["vip_internal_tier", "standard"]),
    }),
    expose: ["id", "tier"],
    scope: (ctx: TestCtx) => ({ tenantId: ctx.tenantId }),
    authorizeRead: (ctx: TestCtx) => ctx.role === "admin",
    source: {
      list: async () => [{ id: "pay1", tier: "vip_internal_tier" }],
    },
    actions: {
      wire_secret_funds: defineAction({
        description: "Wire restricted payout",
        risk: "reversible",
        params: { memo: z.string() },
        authorize: () => true,
        execute: async () => ({ ok: true }),
      }),
    },
  });

  return createTalvyRuntime<TestCtx>({
    entities: [publicItems, adminSecrets],
    store: createMemorySessionStore(),
  });
}

async function rpcPost(
  handler: (req: Request) => Promise<Response>,
  body: unknown,
  headers: Record<string, string> = {},
): Promise<Response> {
  return handler(
    new Request("https://app.example.com/api/mcp", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        ...headers,
      },
      body: JSON.stringify(body),
    }),
  );
}

describe("MCP security regressions", () => {
  it("filters authorizeRead-restricted entities out of HTTP MCP tools/list", async () => {
    const runtime = buildRuntime();
    const handler = createTalvyMcpHttpHandler({
      name: "test-mcp",
      version: "1.0.0",
      runtime,
      getContext: (req) => {
        const role: "admin" | "viewer" = req.headers.get("x-role") === "admin" ? "admin" : "viewer";
        return { tenantId: "t1", userId: role, sessionId: `s-${role}`, roles: [role], role };
      },
    });

    const viewerRes = await rpcPost(
      handler,
      { jsonrpc: "2.0", id: 1, method: "tools/list", params: {} },
      { "x-role": "viewer" },
    );
    expect(viewerRes.status).toBe(200);
    const viewerText = await viewerRes.text();
    expect(viewerText).toContain("catalog");
    expect(viewerText).not.toContain("admin_payouts");
    expect(viewerText).not.toContain("vip_internal_tier");
    expect(viewerText).not.toContain("wire_secret_funds");

    const adminRes = await rpcPost(
      handler,
      { jsonrpc: "2.0", id: 2, method: "tools/list", params: {} },
      { "x-role": "admin" },
    );
    expect(adminRes.status).toBe(200);
    const adminText = await adminRes.text();
    expect(adminText).toContain("admin_payouts");
    expect(adminText).toContain("vip_internal_tier");
  });

  it("blocks untrusted cross-origin and DNS-rebound Origin headers on /api/mcp", async () => {
    const runtime = buildRuntime();
    const handler = createTalvyMcpHttpHandler({
      name: "test-mcp",
      version: "1.0.0",
      runtime,
      getContext: (): TestCtx => ({ tenantId: "t1", userId: "u1", sessionId: "s1", roles: ["viewer"], role: "viewer" }),
    });

    const blocked = await rpcPost(
      handler,
      { jsonrpc: "2.0", id: 1, method: "tools/list", params: {} },
      { origin: "https://evil.example" },
    );
    expect(blocked.status).toBe(403);

    const allowed = await rpcPost(
      handler,
      { jsonrpc: "2.0", id: 2, method: "tools/list", params: {} },
      { origin: "https://app.example.com" },
    );
    expect(allowed.status).toBe(200);
  });

  it("allows explicitly configured allowedOrigins on /api/mcp", async () => {
    const runtime = buildRuntime();
    const handler = createTalvyMcpHttpHandler({
      name: "test-mcp",
      version: "1.0.0",
      runtime,
      allowedOrigins: ["https://trusted.example"],
      getContext: (): TestCtx => ({ tenantId: "t1", userId: "u1", sessionId: "s1", roles: ["viewer"], role: "viewer" }),
    });

    const res = await rpcPost(
      handler,
      { jsonrpc: "2.0", id: 1, method: "tools/list", params: {} },
      { origin: "https://trusted.example" },
    );
    expect(res.status).toBe(200);
  });

  it("rejects DNS-rebound POST and GET requests when allowedOrigins is configured", async () => {
    const runtime = buildRuntime();
    const handler = createTalvyMcpHttpHandler({
      name: "test-mcp",
      version: "1.0.0",
      runtime,
      allowedOrigins: ["http://127.0.0.1:3000"],
      getContext: (): TestCtx => ({ tenantId: "t1", userId: "u1", sessionId: "s1", roles: ["viewer"], role: "viewer" }),
    });

    const reboundPost = await handler(
      new Request("http://127.0.0.1:3000/api/mcp", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          host: "evil.rebind.test:3000",
          origin: "http://evil.rebind.test:3000",
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
      }),
    );
    expect(reboundPost.status).toBe(403);

    const reboundGet = await handler(
      new Request("http://127.0.0.1:3000/api/mcp", {
        method: "GET",
        headers: {
          accept: "text/event-stream",
          host: "evil.rebind.test:3000",
          origin: "http://evil.rebind.test:3000",
        },
      }),
    );
    expect(reboundGet.status).toBe(403);

    const allowedPost = await handler(
      new Request("http://127.0.0.1:3000/api/mcp", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          origin: "http://127.0.0.1:3000",
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }),
      }),
    );
    expect(allowedPost.status).toBe(200);
  });

  it("boots MCP App HTML cleanly with malformed document.referrer and rejects query without wildcard postMessage", async () => {
    const html = renderMcpAppHtml({ entityName: "catalog" });

    for (const badReferrer of ["not a url", "javascript:alert(1)"]) {
      const postMessage = vi.fn();
      const { dom, cardEl, errors } = mountMcpAppInJsdom(html, (win) => {
        Object.defineProperty(win, "parent", {
          configurable: true,
          value: { postMessage },
        });
        Object.defineProperty(win.document, "referrer", {
          configurable: true,
          get: () => badReferrer,
        });
      });

      try {
        expect(errors).toEqual([]);
        expect(cardEl.querySelector(".talvy-card")).not.toBeNull();
        await expect(cardEl.query()).rejects.toThrow("Missing MCP host origin");
        expect(postMessage).not.toHaveBeenCalled();
      } finally {
        dom.window.close();
      }
    }
  });

  it("renders .talvy-error cleanly on non-JSON 502 and 200 HTML HTTP responses in MCP App HTML", async () => {
    const html = renderMcpAppHtml({ entityName: "catalog", endpoint: "/api/talvy" });

    const fetchMock = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(
        new Response("<html>Bad Gateway</html>", {
          status: 502,
          headers: { "content-type": "text/html" },
        }),
      )
      .mockResolvedValueOnce(
        new Response("<html>Unexpected HTML</html>", {
          status: 200,
          headers: { "content-type": "text/html" },
        }),
      );

    const { dom, cardEl, errors } = mountMcpAppInJsdom(html, (win) => {
      win.fetch = fetchMock;
    });

    try {
      await expect(cardEl.query()).rejects.toThrow("Request failed with status 502");
      expect(dom.window.document.querySelector(".talvy-error")?.textContent).toBe(
        "Request failed with status 502",
      );

      await expect(cardEl.query()).rejects.toThrow("Unexpected non-JSON response (status 200)");
      expect(dom.window.document.querySelector(".talvy-error")?.textContent).toBe(
        "Unexpected non-JSON response (status 200)",
      );
      expect(errors).toEqual([]);
    } finally {
      dom.window.close();
    }
  });

  it("renders .talvy-error without .talvy-status for no_match and ambiguous_match action results in MCP App HTML", async () => {
    const html = renderMcpAppHtml({ entityName: "catalog", endpoint: "/api/talvy" });

    const fetchMock = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            result: { status: "no_match", reason: "No matching order" },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            result: {
              status: "ambiguous_match",
              matchCount: 3,
              reason: "3 orders matched",
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
      );

    const { dom, cardEl, errors } = mountMcpAppInJsdom(html, (win) => {
      win.fetch = fetchMock;
    });

    try {
      await cardEl.act({ action: "cancel" });
      expect(dom.window.document.querySelector(".talvy-error")?.textContent).toContain(
        "No matching order",
      );
      expect(dom.window.document.querySelector(".talvy-status")).toBeNull();

      await cardEl.act({ action: "cancel" });
      expect(dom.window.document.querySelector(".talvy-error")?.textContent).toContain(
        "3 orders matched",
      );
      expect(dom.window.document.querySelector(".talvy-status")).toBeNull();
      expect(errors).toEqual([]);
    } finally {
      dom.window.close();
    }
  });
});
