import {
  createMemorySessionStore,
  createSourceEntity,
  createTalvyRuntime,
  defineAction,
  type TalvyContext,
} from "@talvy/core";
import { NextRequest, NextResponse } from "next/server";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import {
  createNextDiscoveryHandler,
  createTalvyHandler,
  createTalvyWellKnownHandler,
  withTalvyDiscoveryHeaders,
} from "../src/index.js";

const aliceCtx: TalvyContext = {
  tenantId: "org_acme",
  userId: "alice",
  sessionId: "sess_1",
  roles: ["operator"],
};

function createFixtureRuntime() {
  const orders = createSourceEntity({
    name: "orders",
    description: "Tenant orders in USD cents",
    schema: z.object({
      id: z.string(),
      tenantId: z.string(),
      status: z.enum(["paid", "pending"]),
      amountCents: z.number().int(),
      internalCostMargin: z.number(),
    }),
    expose: ["id", "status", "amountCents"],
    scope: (ctx) => ({ tenantId: ctx.tenantId }),
    source: {
      list: async ({ scope }) =>
        [
          {
            id: "ORD-101",
            tenantId: "org_acme",
            status: "paid" as const,
            amountCents: 120000,
            internalCostMargin: 0.42,
          },
        ].filter((row) => row.tenantId === scope.tenantId),
    },
    actions: {
      refundOrder: defineAction({
        risk: "irreversible",
        description: "Refund a paid order",
        params: { reason: z.string().min(1) },
        authorize: () => true,
        execute: async () => ({ refunded: true }),
      }),
    },
  });

  return createTalvyRuntime<TalvyContext>({
    entities: [orders],
    store: createMemorySessionStore(),
  });
}

describe("@talvy/next discovery helpers", () => {
  it("requires a session by default even when the standalone route has no resolver", async () => {
    const handle = createTalvyWellKnownHandler({ runtime: createFixtureRuntime(), name: "Ops" });
    const response = await handle(new NextRequest("https://ops.example/.well-known/talvy.json"));
    expect(response.status).toBe(401);
    expect(await response.text()).not.toMatch(/orders|amountCents|refundOrder|org_acme/);
  });

  it("serves auth-safe /llms.txt, server-card, oauth-protected-resource, and negotiated markdown with zero unauth leakage", async () => {
    const runtime = createFixtureRuntime();
    const handle = createNextDiscoveryHandler(runtime, {
      name: "Northwind Ops",
      description: "Operations dashboard",
      origin: "https://ops.example.com",
      getContext: (req) =>
        req.headers.get("authorization") === "Bearer ok" ? aliceCtx : null,
      oauth: {
        resource: "https://ops.example.com",
        authorizationServers: ["https://auth.example.com"],
      },
      negotiatePaths: ["/"],
    });

    const unauthLlms = await handle(new NextRequest("https://ops.example.com/llms.txt"));
    expect(unauthLlms?.status).toBe(200);
    expect(unauthLlms?.headers.get("x-content-type-options")).toBe("nosniff");
    expect(unauthLlms?.headers.get("vary")).toContain("Accept");
    const unauthText = await unauthLlms!.text();
    expect(unauthText).not.toContain("orders");
    expect(unauthText).not.toContain("refundOrder");
    expect(unauthText).not.toContain("internalCostMargin");

    const authLlms = await handle(
      new NextRequest("https://ops.example.com/llms.txt", {
        headers: { authorization: "Bearer ok" },
      }),
    );
    expect(authLlms?.status).toBe(200);
    const authText = await authLlms!.text();
    expect(authText).toContain("orders");
    expect(authText).toContain("refundOrder");
    expect(authText).not.toContain("internalCostMargin");

    const unauthMarkdownRoot = await handle(
      new NextRequest("https://ops.example.com/", {
        headers: { accept: "text/markdown" },
      }),
    );
    expect(unauthMarkdownRoot?.status).toBe(401);
    expect(unauthMarkdownRoot?.headers.get("www-authenticate")).toBe(
      'Bearer resource_metadata="https://ops.example.com/.well-known/oauth-protected-resource"',
    );
    expect(unauthMarkdownRoot?.headers.get("link")).toContain('rel="describedby"');
    const unauthRootText = await unauthMarkdownRoot!.text();
    expect(unauthRootText).not.toContain("orders");
    expect(unauthRootText).not.toContain("refundOrder");

    const browserRoot = await handle(
      new NextRequest("https://ops.example.com/", {
        headers: { accept: "text/html" },
      }),
    );
    expect(browserRoot).toBeNull();
  });

  it("preserves wildcard Vary on negotiated routes", () => {
    const response = new Response(null, { headers: { vary: "*" } });
    expect(withTalvyDiscoveryHeaders(response, { varyAccept: true }).headers.get("vary")).toBe("*");
  });

  it("attaches RFC 8288 Link and optional Vary: Accept headers without clobbering existing headers", async () => {
    const base = new NextResponse("<html>ok</html>", {
      status: 200,
      headers: {
        "content-type": "text/html; charset=utf-8",
        link: '</styles.css>; rel="preload"; as="style"',
        vary: "Cookie",
      },
    });

    const decorated = withTalvyDiscoveryHeaders(base, {
      basePath: "/ops",
      varyAccept: true,
    });

    expect(decorated.status).toBe(200);
    expect(decorated.headers.get("x-content-type-options")).toBe("nosniff");
    expect(decorated.headers.get("link")).toContain('</styles.css>; rel="preload"; as="style"');
    expect(decorated.headers.get("link")).toContain('</ops/.well-known/talvy.json>; rel="describedby"');
    expect(decorated.headers.get("link")).toContain('</ops/llms.txt>; rel="alternate"; type="text/markdown"');
    expect(decorated.headers.get("vary")).toBe("Cookie, Accept");
    expect(await decorated.text()).toBe("<html>ok</html>");
  });

  it("handles POST /api/talvy/confirmations and compact query/action payloads via createTalvyHandler", async () => {
    const runtime = createFixtureRuntime();
    const handler = createTalvyHandler({
      runtime,
      getContext: () => aliceCtx,
      approvalUrl: (id) => `/approvals/${encodeURIComponent(id)}`,
    });

    const compactQuery = await handler.POST(
      new NextRequest("http://localhost:3000/api/talvy/query", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          origin: "http://localhost:3000",
        },
        body: JSON.stringify({
          entity: "orders",
          where: { status: "paid" },
          aggregate: "sum_amountCents",
        }),
      }),
      { params: Promise.resolve({ talvy: ["query"] }) },
    );
    expect(compactQuery.status).toBe(200);
    expect(await compactQuery.json()).toMatchObject({
      entity: "orders",
      total: 120000,
    });

    const stageRes = await handler.POST(
      new NextRequest("http://localhost:3000/api/talvy/action", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          origin: "http://localhost:3000",
        },
        body: JSON.stringify({
          entity: "orders",
          action: "refundOrder",
          where: { id: "ORD-101" },
          expect: "unique",
          params: { reason: "Damaged box" },
        }),
      }),
      { params: Promise.resolve({ talvy: ["action"] }) },
    );
    expect(stageRes.status).toBe(200);
    const staged = (await stageRes.json()) as {
      result: { status: string; confirmation: { confirmationId: string } };
      approvalUrl: string;
    };
    expect(staged.result.status).toBe("awaiting_human_confirmation");
    const confirmationId = staged.result.confirmation.confirmationId;
    expect(staged.approvalUrl).toBe(`/approvals/${encodeURIComponent(confirmationId)}`);

    const statusRes = await handler.POST(
      new NextRequest("http://localhost:3000/api/talvy/confirmations", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          origin: "http://localhost:3000",
        },
        body: JSON.stringify({ confirmationId }),
      }),
      { params: Promise.resolve({ talvy: ["confirmations"] }) },
    );
    expect(statusRes.status).toBe(200);
    expect(await statusRes.json()).toMatchObject({ status: "waiting" });
  });

  it("fails closed on /.well-known/talvy.json and emits WWW-Authenticate on 401 in Next handlers", async () => {
    const runtime = createFixtureRuntime();

    const wellKnown = createTalvyWellKnownHandler({
      runtime,
      name: "Northwind Ops",
      endpoints: { rpc: "/api/talvy", mcp: "/api/mcp" },
      getContext: (req) => (req.headers.get("authorization") === "Bearer ok" ? aliceCtx : null),
      resourceMetadataUrl: "https://ops.example.com/.well-known/oauth-protected-resource",
    });

    const unauthWellKnown = await wellKnown(
      new NextRequest("https://ops.example.com/.well-known/talvy.json"),
    );
    expect(unauthWellKnown.status).toBe(401);
    expect(unauthWellKnown.headers.get("www-authenticate")).toBe(
      'Bearer resource_metadata="https://ops.example.com/.well-known/oauth-protected-resource"',
    );
    expect(await unauthWellKnown.text()).not.toContain("orders");

    const authWellKnown = await wellKnown(
      new NextRequest("https://ops.example.com/.well-known/talvy.json", {
        headers: { authorization: "Bearer ok" },
      }),
    );
    expect(authWellKnown.status).toBe(200);
    expect(await authWellKnown.text()).toContain("orders");

    const rpc = createTalvyHandler({
      runtime,
      getContext: () => null,
      resourceMetadataUrl: "https://ops.example.com/.well-known/oauth-protected-resource",
      discoveryLinkHeader: { origin: "https://ops.example.com" },
    });
    const unauthRpc = await rpc.POST(
      new NextRequest("https://ops.example.com/api/talvy/query", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          origin: "https://ops.example.com",
        },
        body: JSON.stringify({ entity: "orders" }),
      }),
      { params: Promise.resolve({ talvy: ["query"] }) },
    );
    expect(unauthRpc.status).toBe(401);
    expect(unauthRpc.headers.get("www-authenticate")).toBe(
      'Bearer resource_metadata="https://ops.example.com/.well-known/oauth-protected-resource"',
    );
    expect(unauthRpc.headers.get("link")).toContain('rel="describedby"');
  });
});
