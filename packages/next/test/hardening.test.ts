import {
  STANDALONE_ENTITY,
  TalvyError,
  TalvyPostCommitError,
  createMemorySessionStore,
  createSourceEntity,
  createTalvyRuntime,
  defineAction,
  isTalvyError,
  type TalvyContext,
} from "@talvy/core";
import { talvyErrorEnvelopeSchema } from "@talvy/client/protocol";
import { NextRequest } from "next/server";
import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { createNextTalvyClient } from "../src/client.js";
import {
  createTalvyHandler,
  createTalvyWellKnownHandler,
  toErrorResponse,
  validateOrigin,
  type TalvyNextRouteContext,
} from "../src/index.js";

const aliceCtx: TalvyContext = {
  tenantId: "tenant_acme",
  userId: "user_alice",
  sessionId: "sess_alice_1",
  roles: ["operator"],
};

function routeCtx(...segments: string[]): TalvyNextRouteContext {
  return { params: Promise.resolve({ talvy: segments }) };
}

function createFixture(options?: {
  readonly getContext?: (req: NextRequest) => TalvyContext | null;
  readonly allowedOrigins?: readonly string[];
  readonly requireOrigin?: boolean;
  readonly maxBodyBytes?: number;
}) {
  const rows = [
    { id: "inv-1", tenantId: "tenant_acme", customerName: "Northwind", status: "open" },
  ];

  const invoices = createSourceEntity({
    name: "invoices",
    schema: z.object({
      id: z.string(),
      tenantId: z.string(),
      customerName: z.string(),
      status: z.string(),
    }),
    expose: ["id", "customerName", "status"],
    scope: (ctx) => ({ tenantId: ctx.tenantId }),
    source: {
      list: async () => rows.map((row) => ({ ...row })),
    },
    actions: {
      flag: defineAction({
        risk: "reversible",
        params: { note: z.string().min(1) },
        authorize: () => true,
        execute: async ({ ids, params }) => ({ flaggedIds: ids, note: params.note }),
      }),
    },
  });

  const runtime = createTalvyRuntime({
    entities: [invoices],
    store: createMemorySessionStore(),
  });

  const handler = createTalvyHandler({
    runtime,
    getContext: options?.getContext ?? (() => aliceCtx),
    ...(options?.allowedOrigins !== undefined ? { allowedOrigins: options.allowedOrigins } : {}),
    ...(options?.requireOrigin !== undefined ? { requireOrigin: options.requireOrigin } : {}),
    ...(options?.maxBodyBytes !== undefined ? { maxBodyBytes: options.maxBodyBytes } : {}),
    getLiveState: () => ({ openCount: rows.length }),
  });

  return { runtime, handler };
}

function makeRequest(
  url: string,
  init?: ConstructorParameters<typeof NextRequest>[1],
): NextRequest {
  return new NextRequest(url, init);
}

describe("@talvy/next validateOrigin hardening", () => {
  it("rejects malformed Origin headers containing paths, trailing slashes, queries, fragments, userinfo, or non-HTTP schemes", () => {
    const badOrigins = [
      "http://localhost:3000/",
      "http://localhost:3000/api",
      "http://localhost:3000?a=1",
      "http://localhost:3000#hash",
      "http://user:pass@localhost:3000",
      "ws://localhost:3000",
      "ftp://localhost:3000",
      "javascript:alert(1)",
      "https://localhost:3000",
      "",
      "null",
    ];

    for (const origin of badOrigins) {
      const req = makeRequest("http://localhost:3000/api/talvy/query", {
        method: "POST",
        headers: { origin },
      });
      expect(validateOrigin(req), `expected Origin "${origin}" to be rejected`).toBe(false);
    }
  });

  it("normalizes trailing slashes in allowedOrigins while rejecting malformed allowedOrigins", () => {
    const req = makeRequest("http://localhost:3000/api/talvy/query", {
      method: "POST",
      headers: { origin: "https://app.talvy.dev" },
    });

    expect(validateOrigin(req, ["https://app.talvy.dev/"])).toBe(true);
    expect(validateOrigin(req, ["https://app.talvy.dev//"])).toBe(false);
    expect(validateOrigin(req, ["https://app.talvy.dev/subpath"])).toBe(false);
    expect(validateOrigin(req, ["https://user:pass@app.talvy.dev"])).toBe(false);
    expect(validateOrigin(req, ["ws://app.talvy.dev"])).toBe(false);
  });

  it("handles IPv6 hosts and default ports accurately", () => {
    const ipv6PortMatch = new Request("http://[::1]:3000/api/talvy/query", {
      method: "POST",
      headers: { origin: "http://[::1]:3000" },
    });
    expect(validateOrigin(ipv6PortMatch)).toBe(true);

    const ipv6NextHostMatch = makeRequest("http://[::1]:3000/api/talvy/query", {
      method: "POST",
      headers: { host: "[::1]:3000", origin: "http://[::1]:3000" },
    });
    expect(validateOrigin(ipv6NextHostMatch)).toBe(true);

    const ipv6DefaultHttpPort = new Request("http://[::1]/api/talvy/query", {
      method: "POST",
      headers: { origin: "http://[::1]:80" },
    });
    expect(validateOrigin(ipv6DefaultHttpPort)).toBe(true);

    const ipv6DefaultHttpsPort = new Request("https://[::1]/api/talvy/query", {
      method: "POST",
      headers: { origin: "https://[::1]:443" },
    });
    expect(validateOrigin(ipv6DefaultHttpsPort)).toBe(true);

    const ipv6WrongPort = new Request("http://[::1]:3000/api/talvy/query", {
      method: "POST",
      headers: { origin: "http://[::1]:3001" },
    });
    expect(validateOrigin(ipv6WrongPort)).toBe(false);
  });

  it("ignores X-Forwarded-Host / X-Forwarded-Proto and rejects malformed Host headers", () => {
    const spoofedForwarded = makeRequest("http://localhost:3000/api/talvy/query", {
      method: "POST",
      headers: {
        origin: "https://evil.example",
        "x-forwarded-host": "evil.example",
        "x-forwarded-proto": "https",
      },
    });
    expect(validateOrigin(spoofedForwarded)).toBe(false);

    const trailingColonHost = makeRequest("http://localhost:3000/api/talvy/query", {
      method: "POST",
      headers: {
        host: "evil.example:",
        origin: "http://evil.example",
      },
    });
    expect(validateOrigin(trailingColonHost)).toBe(false);

    const commaHost = makeRequest("http://localhost:3000/api/talvy/query", {
      method: "POST",
      headers: {
        host: "localhost:3000, evil.example",
        origin: "http://evil.example",
      },
    });
    expect(validateOrigin(commaHost)).toBe(false);
  });

  it("validates Referer and Sec-Fetch-Site fail-closed when Origin is absent", () => {
    const foreignReferer = makeRequest("http://localhost:3000/api/talvy/query", {
      method: "POST",
      headers: { referer: "https://evil.example/csrf.html" },
    });
    expect(validateOrigin(foreignReferer)).toBe(false);

    const malformedReferer = makeRequest("http://localhost:3000/api/talvy/query", {
      method: "POST",
      headers: { referer: "not-a-valid-url" },
    });
    expect(validateOrigin(malformedReferer)).toBe(false);

    const sameOriginReferer = makeRequest("http://localhost:3000/api/talvy/query", {
      method: "POST",
      headers: { referer: "http://localhost:3000/dashboard" },
    });
    expect(validateOrigin(sameOriginReferer)).toBe(true);
    expect(validateOrigin(sameOriginReferer, undefined, { requireOrigin: true })).toBe(false);

    const crossSiteFetch = makeRequest("http://localhost:3000/api/talvy/query", {
      method: "POST",
      headers: { "sec-fetch-site": "cross-site" },
    });
    expect(validateOrigin(crossSiteFetch)).toBe(false);
  });

  it("validates Origin on non-POST mutating HTTP methods", () => {
    for (const method of ["PUT", "PATCH", "DELETE"]) {
      const foreign = makeRequest("http://localhost:3000/api/talvy/action", {
        method,
        headers: { origin: "https://evil.example" },
      });
      expect(validateOrigin(foreign), `expected ${method} with foreign Origin to fail`).toBe(false);
    }
  });
});

describe("@talvy/next handler security and boundary hardening", () => {
  it("sets X-Content-Type-Options: nosniff, Cache-Control: no-store, and UTF-8 JSON Content-Type on dynamic and error responses", async () => {
    const { handler } = createFixture();

    const getRes = await handler.GET(
      makeRequest("http://localhost:3000/api/talvy/state", { method: "GET" }),
      routeCtx("state"),
    );
    expect(getRes.status).toBe(200);
    expect(getRes.headers.get("x-content-type-options")).toBe("nosniff");
    expect(getRes.headers.get("cache-control")).toBe("no-store");
    expect(getRes.headers.get("content-type")).toBe("application/json; charset=utf-8");

    const postRes = await handler.POST(
      makeRequest("http://localhost:3000/api/talvy/query", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          origin: "http://localhost:3000",
        },
        body: JSON.stringify({ entity: "invoices" }),
      }),
      routeCtx("query"),
    );
    expect(postRes.status).toBe(200);
    expect(postRes.headers.get("x-content-type-options")).toBe("nosniff");
    expect(postRes.headers.get("cache-control")).toBe("no-store");
    expect(postRes.headers.get("content-type")).toBe("application/json; charset=utf-8");

    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const errRes = toErrorResponse(new Error("sqlite://internal/secret"));
    errorSpy.mockRestore();
    expect(errRes.status).toBe(500);
    expect(errRes.headers.get("x-content-type-options")).toBe("nosniff");
    expect(errRes.headers.get("cache-control")).toBe("no-store");
    expect(errRes.headers.get("content-type")).toBe("application/json; charset=utf-8");
  });

  it("enforces hardened Origin/Referer/Sec-Fetch-Site checks inside createTalvyHandler", async () => {
    const { handler } = createFixture();

    const withPathOrigin = await handler.POST(
      makeRequest("http://localhost:3000/api/talvy/query", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          origin: "http://localhost:3000/evil",
        },
        body: JSON.stringify({ entity: "invoices" }),
      }),
      routeCtx("query"),
    );
    expect(withPathOrigin.status).toBe(403);

    const withForeignReferer = await handler.POST(
      makeRequest("http://localhost:3000/api/talvy/query", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          referer: "https://evil.example/attack",
        },
        body: JSON.stringify({ entity: "invoices" }),
      }),
      routeCtx("query"),
    );
    expect(withForeignReferer.status).toBe(403);
  });

  it("fails closed with 401 when getContext returns undefined or a malformed session context", async () => {
    const undefinedCtx = createFixture({
      getContext: () => undefined as unknown as TalvyContext | null,
    });
    const res1 = await undefinedCtx.handler.GET(
      makeRequest("http://localhost:3000/api/talvy/state"),
      routeCtx("state"),
    );
    expect(res1.status).toBe(401);

    const emptyTenantCtx = createFixture({
      getContext: () => ({
        tenantId: "",
        userId: "user_alice",
        sessionId: "sess_1",
        roles: [],
      }),
    });
    const res2 = await emptyTenantCtx.handler.GET(
      makeRequest("http://localhost:3000/api/talvy/state"),
      routeCtx("state"),
    );
    expect(res2.status).toBe(401);
  });

  it("rejects wrong or missing Content-Type on POST with 415 and accepts application/json; charset=utf-8", async () => {
    const { handler } = createFixture();

    const textPlain = await handler.POST(
      makeRequest("http://localhost:3000/api/talvy/query", {
        method: "POST",
        headers: {
          "content-type": "text/plain",
          origin: "http://localhost:3000",
        },
        body: JSON.stringify({ entity: "invoices" }),
      }),
      routeCtx("query"),
    );
    expect(textPlain.status).toBe(415);
    expect(talvyErrorEnvelopeSchema.parse(await textPlain.json()).error.code).toBe("INVALID_INPUT");

    const badCharset = await handler.POST(
      makeRequest("http://localhost:3000/api/talvy/query", {
        method: "POST",
        headers: {
          "content-type": "application/json; charset=latin1",
          origin: "http://localhost:3000",
        },
        body: JSON.stringify({ entity: "invoices" }),
      }),
      routeCtx("query"),
    );
    expect(badCharset.status).toBe(415);

    const validCharset = await handler.POST(
      makeRequest("http://localhost:3000/api/talvy/query", {
        method: "POST",
        headers: {
          "content-type": "Application/JSON; Charset=UTF-8",
          origin: "http://localhost:3000",
        },
        body: JSON.stringify({ entity: "invoices" }),
      }),
      routeCtx("query"),
    );
    expect(validCharset.status).toBe(200);
  });

  it("rejects non-UTF-8 byte sequences in POST bodies instead of silently replacing them", async () => {
    const { handler } = createFixture();
    const invalidUtf8 = new Uint8Array([
      0x7b, 0x22, 0x65, 0x6e, 0x74, 0x69, 0x74, 0x79, 0x22, 0x3a, 0x22,
      0xff, 0xfe,
      0x22, 0x7d,
    ]);

    const res = await handler.POST(
      makeRequest("http://localhost:3000/api/talvy/query", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          origin: "http://localhost:3000",
        },
        body: invalidUtf8,
      }),
      routeCtx("query"),
    );
    expect(res.status).toBe(400);
    const body = talvyErrorEnvelopeSchema.parse(await res.json());
    expect(body.error.code).toBe("INVALID_INPUT");
    expect(body.error.message).toMatch(/UTF-8/i);
  });

  it("enforces maxBodyBytes on streamed bodies and rejects malformed Content-Length headers", async () => {
    const { handler } = createFixture({ maxBodyBytes: 64 });

    const oversizedStream = await handler.POST(
      makeRequest("http://localhost:3000/api/talvy/query", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          origin: "http://localhost:3000",
        },
        body: JSON.stringify({ entity: "invoices", params: { note: "x".repeat(200) } }),
      }),
      routeCtx("query"),
    );
    expect(oversizedStream.status).toBe(413);

    const malformedContentLength = await handler.POST(
      makeRequest("http://localhost:3000/api/talvy/query", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "content-length": "-10",
          origin: "http://localhost:3000",
        },
        body: JSON.stringify({ entity: "invoices" }),
      }),
      routeCtx("query"),
    );
    expect(malformedContentLength.status).toBe(400);
  });

  it("returns a safe 500 error response if routeCtx.params rejects", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const { handler } = createFixture();

    const res = await handler.GET(
      makeRequest("http://localhost:3000/api/talvy/state"),
      { params: Promise.reject(new Error("internal router secret")) },
    );
    expect(res.status).toBe(500);
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
    expect(res.headers.get("cache-control")).toBe("no-store");
    const payload = talvyErrorEnvelopeSchema.parse(await res.json());
    expect(payload.error.message).not.toContain("secret");
    errorSpy.mockRestore();
  });
});

describe("@talvy/next well-known handler hardening", () => {
  it("adds X-Content-Type-Options: nosniff and ignores hostile Host / X-Forwarded-* headers", async () => {
    const { runtime } = createFixture();
    const handler = createTalvyWellKnownHandler({
      requireAuthForCatalog: false,
      runtime,
      name: "Hardened App",
      endpoints: { rpc: "/api/talvy", mcp: "/api/mcp" },
    });

    const req = makeRequest("http://localhost:3000/.well-known/talvy.json", {
      method: "GET",
      headers: {
        host: "evil.example",
        "x-forwarded-host": "evil.example",
        "x-forwarded-proto": "javascript",
      },
    });
    const res = await handler(req);
    expect(res.status).toBe(200);
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
    expect(res.headers.get("cache-control")).toBe("public, max-age=60, stale-while-revalidate=300");

    const text = await res.text();
    expect(text).not.toContain("evil.example");
    expect(text).not.toContain("javascript");
  });

  it("rejects unsafe protocols, credentials, protocol-relative URLs, path traversal, and CRLF cacheControl at creation", () => {
    const { runtime } = createFixture();

    const badEndpoints = [
      "javascript:alert(1)",
      "data:text/html,<script>alert(1)</script>",
      "file:///etc/passwd",
      "//evil.example/api/talvy",
      "https://user:secret@api.example.com/talvy",
      "/api/talvy?token=secret",
      "/api/talvy#fragment",
      "/api/../internal/talvy",
      "https://api.example.com/root/%2e%2e/internal",
    ];

    for (const rpc of badEndpoints) {
      expect(
        () =>
          createTalvyWellKnownHandler({
            runtime,
            name: "Bad App",
            endpoints: { rpc },
          }),
        `expected endpoint "${rpc}" to be rejected`,
      ).toThrow();
    }

    expect(() =>
      createTalvyWellKnownHandler({
        runtime,
        name: "Bad Cache",
        endpoints: { rpc: "/api/talvy" },
        cacheControl: "public, max-age=60\r\nSet-Cookie: sid=evil",
      }),
    ).toThrow();
  });

  it("returns 405 Method Not Allowed for non-GET/HEAD requests", async () => {
    const { runtime } = createFixture();
    const handler = createTalvyWellKnownHandler({
      runtime,
      name: "Hardened App",
      endpoints: { rpc: "/api/talvy" },
    });

    const res = await handler(
      makeRequest("http://localhost:3000/.well-known/talvy.json", { method: "POST" }),
    );
    expect(res.status).toBe(405);
    expect(res.headers.get("allow")).toBe("GET, HEAD");
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
  });
});

describe("@talvy/next createNextTalvyClient concurrency and cancellation", () => {
  it("deduplicates concurrent confirm calls for the same confirmationId and fires onMutation once", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const fetchMock = vi.fn(async () => {
      await gate;
      return Response.json({
        result: {
          status: "executed",
          done: true,
          receiptId: "rcpt_1",
          entity: "invoices",
          action: "void",
          ids: ["inv-1"],
        },
      });
    });
    const onMutation = vi.fn();
    const client = createNextTalvyClient({ fetch: fetchMock, onMutation });

    const first = client.confirm("conf_1");
    const second = client.confirm({ confirmationId: "conf_1" });
    release();

    const [r1, r2] = await Promise.all([first, second]);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(onMutation).toHaveBeenCalledTimes(1);
    expect(r1.result.status).toBe("executed");
    expect(r2.result.status).toBe("executed");

    await client.confirm("conf_1");
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(onMutation).toHaveBeenCalledTimes(2);
  });

  it("deduplicates identical concurrent act calls while allowing distinct actions in parallel", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const fetchMock = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      await gate;
      const body = JSON.parse(String(init?.body)) as { entity: string; action: string; ids: string[] };
      return Response.json({
        result: {
          status: "executed",
          done: true,
          receiptId: `rcpt_${body.ids.join(",")}`,
          entity: body.entity,
          action: body.action,
          ids: body.ids,
        },
      });
    });
    const onMutation = vi.fn();
    const client = createNextTalvyClient({ fetch: fetchMock, onMutation });

    const dup1 = client.act({ entity: "invoices", action: "flag", ids: ["inv-1"], params: { note: "a" } });
    const dup2 = client.act({ entity: "invoices", action: "flag", ids: ["inv-1"], params: { note: "a" } });
    const distinct = client.act({ entity: "invoices", action: "flag", ids: ["inv-2"], params: { note: "b" } });
    release();

    await Promise.all([dup1, dup2, distinct]);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(onMutation).toHaveBeenCalledTimes(2);
  });

  it("supports AbortSignal cancellation and propagates errors without calling onMutation", async () => {
    const fetchMock = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => {
          reject(init.signal?.reason ?? new DOMException("Aborted", "AbortError"));
        });
      });
    });
    const onMutation = vi.fn();
    const client = createNextTalvyClient({ fetch: fetchMock, onMutation });

    const preAborted = new AbortController();
    preAborted.abort(new DOMException("Pre-aborted", "AbortError"));
    await expect(
      client.confirm("conf_pre", { signal: preAborted.signal }),
    ).rejects.toThrow("Pre-aborted");
    expect(fetchMock).toHaveBeenCalledTimes(0);
    expect(onMutation).toHaveBeenCalledTimes(0);

    const midFlight = new AbortController();
    const pending = client.confirm("conf_mid", { signal: midFlight.signal });
    midFlight.abort(new DOMException("Cancelled", "AbortError"));
    await expect(pending).rejects.toThrow("Cancelled");
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(onMutation).toHaveBeenCalledTimes(0);

    const failingFetch = vi.fn(async () =>
      Response.json(
        { error: { code: "FORBIDDEN", message: "Denied" } },
        { status: 403 },
      ),
    );
    const failingClient = createNextTalvyClient({ fetch: failingFetch, onMutation });
    const err = await failingClient.confirm("conf_err").catch((cause: unknown) => cause);
    expect(isTalvyError(err) && err.code === "FORBIDDEN").toBe(true);
    expect(onMutation).toHaveBeenCalledTimes(0);
  });

  it("keeps a deduplicated confirmation alive if one waiter aborts while another remains active", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let underlyingAborted = false;
    const fetchMock = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      init?.signal?.addEventListener("abort", () => {
        underlyingAborted = true;
      });
      await gate;
      return Response.json({
        result: {
          status: "executed",
          done: true,
          receiptId: "rcpt_shared",
          entity: "invoices",
          action: "void",
          ids: ["inv-1"],
        },
      });
    });
    const onMutation = vi.fn();
    const client = createNextTalvyClient({ fetch: fetchMock, onMutation });

    const abortFirst = new AbortController();
    const first = client.confirm("conf_shared", { signal: abortFirst.signal });
    const second = client.confirm("conf_shared");

    abortFirst.abort(new DOMException("First cancelled", "AbortError"));
    await expect(first).rejects.toThrow("First cancelled");
    expect(underlyingAborted).toBe(false);

    release();
    const secondResult = await second;
    expect(secondResult.result.status).toBe("executed");
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(onMutation).toHaveBeenCalledTimes(1);
  });

  it("fires onMutation even when TalvyPostCommitError is thrown", async () => {
    const fetchMock = vi.fn(async () =>
      Response.json(new TalvyPostCommitError("rcpt_post_commit").toPublicJson(), { status: 500 }),
    );
    const onMutation = vi.fn();
    const client = createNextTalvyClient({ fetch: fetchMock, onMutation });

    await expect(
      client.act({ entity: "invoices", action: "flag", ids: ["inv-1"], params: { note: "x" } }),
    ).rejects.toBeInstanceOf(TalvyPostCommitError);
    expect(onMutation).toHaveBeenCalledTimes(1);
  });

  it("throws TalvyError instead of TypeError when underlying fetch is unavailable", async () => {
    vi.stubGlobal("fetch", undefined);
    try {
      const client = createNextTalvyClient();
      await expect(client.query("invoices")).rejects.toSatisfy(
        (error: unknown) => error instanceof TalvyError && error.code === "INTERNAL_ERROR",
      );
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("normalizes standalone entity ($app) before deduplicating concurrent act calls", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const fetchMock = vi.fn(async () => {
      await gate;
      return Response.json({
        result: {
          status: "executed",
          done: true,
          receiptId: "rcpt_standalone",
          entity: STANDALONE_ENTITY,
          action: "sendDigest",
          ids: [],
        },
      });
    });
    const onMutation = vi.fn();
    const client = createNextTalvyClient({ fetch: fetchMock, onMutation });

    const implicitStandalone = client.act({ action: "sendDigest", params: { channel: "email" } });
    const explicitStandalone = client.act({
      entity: STANDALONE_ENTITY,
      action: "sendDigest",
      params: { channel: "email" },
    });
    release();

    const [r1, r2] = await Promise.all([implicitStandalone, explicitStandalone]);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(onMutation).toHaveBeenCalledTimes(1);
    expect(r1.result.status).toBe("executed");
    expect(r2.result.status).toBe("executed");
  });

  it("returns null body for HEAD /state and HEAD /ui-state and forwards req.signal on POST", async () => {
    const { handler } = createFixture();

    for (const segment of ["state", "ui-state"]) {
      const headRes = await handler.GET(
        makeRequest(`http://localhost:3000/api/talvy/${segment}`, { method: "HEAD" }),
        routeCtx(segment),
      );
      expect(headRes.status).toBe(200);
      expect(headRes.body).toBeNull();
      expect(await headRes.text()).toBe("");
      expect(headRes.headers.get("cache-control")).toBe("no-store");
      expect(headRes.headers.get("x-content-type-options")).toBe("nosniff");
    }

    // Unauthenticated HEAD request also returns null body with 401.
    const unauth = createFixture({ getContext: () => null });
    const headUnauth = await unauth.handler.GET(
      makeRequest("http://localhost:3000/api/talvy/state", { method: "HEAD" }),
      routeCtx("state"),
    );
    expect(headUnauth.status).toBe(401);
    expect(headUnauth.body).toBeNull();
    expect(await headUnauth.text()).toBe("");

    // POST forwards req.signal to the forwarded Request passed into answerTalvyRequest.
    const seenSignals: AbortSignal[] = [];
    const originalRequest = globalThis.Request;
    const abortController = new AbortController();
    const requestSpy = vi.spyOn(globalThis, "Request").mockImplementation(function (
      input: RequestInfo | URL,
      init?: RequestInit,
    ) {
      if (init?.signal !== undefined && init.signal !== null) {
        seenSignals.push(init.signal);
      }
      return new originalRequest(input, init);
    } as unknown as typeof globalThis.Request);

    try {
      const postReq = makeRequest("http://localhost:3000/api/talvy/query", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          origin: "http://localhost:3000",
        },
        body: JSON.stringify({ entity: "invoices" }),
        signal: abortController.signal,
      });
      const postRes = await handler.POST(postReq, routeCtx("query"));
      expect(postRes.status).toBe(200);
      expect(seenSignals.length).toBeGreaterThanOrEqual(1);
      abortController.abort();
      expect(seenSignals.some((sig) => sig.aborted)).toBe(true);
    } finally {
      requestSpy.mockRestore();
    }
  });
});
