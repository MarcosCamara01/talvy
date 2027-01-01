import {
  createMemorySessionStore,
  createSourceEntity,
  createTalvyRuntime,
  defineAction,
  type TalvyContext,
} from "@talvy/core";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { createTalvyMcpHttpHandler } from "../src/http.js";
import { renderMcpAppHtml } from "../src/app-resource.js";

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

  it("guards malformed document.referrer and non-JSON HTTP responses in MCP App HTML", () => {
    const html = renderMcpAppHtml({ entityName: "catalog" });
    expect(html).toContain("document.referrer");
    expect(html).toContain("response.ok");
    expect(html).toContain("no_match");
    expect(html).toContain("ambiguous_match");
  });
});
