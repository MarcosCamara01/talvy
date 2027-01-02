import { describe, expect, it } from "vitest";
import { z } from "zod";
import {
  buildDiscoveryLinkHeader,
  buildMcpServerCard,
  buildOAuthProtectedResource,
  buildWwwAuthenticateHeader,
  createDiscoveryHandler,
  createDiscoveryManifest,
  createSourceEntity,
  createTalvyRuntime,
  defineAction,
  defineEntity,
  prefersMarkdown,
  renderLlmsMarkdown,
  renderTalvyHeadLinks,
  talvyDiscoveryManifestSchema,
  type EntityAdapter,
  type TalvyContext,
} from "../src/index.js";
import {
  createTalvyFetchHandler,
  createTalvyWellKnownFetchHandler,
} from "../src/http.js";
import { createInMemoryTestStore } from "./helpers/in-memory-store.js";

function createStubAdapter(): EntityAdapter<Record<string, unknown>> {
  return {
    async select() {
      return { rows: [], ids: [], total: 0, sqlQueries: 0 };
    },
    async loadByIds() {
      return [];
    },
    async transaction(fn) {
      return fn({});
    },
    async expand() {
      return { expandedByParentId: {}, sqlQueries: 0 };
    },
  };
}

describe("createDiscoveryManifest", () => {
  it("emits spec-compliant public contract metadata and never leaks unexposed columns or internal details", () => {
    const reviewSchema = z.object({
      id: z.number().int(),
      authorName: z.string(),
      rating: z.number().int(),
      reviewerEmail: z.string(),
    });

    const productSchema = z.object({
      id: z.number().int(),
      name: z.string(),
      priceCents: z.number().int(),
      wholesaleCostCents: z.number().int(),
      internalCostMargin: z.number(),
      contactEmail: z.string(),
      reviews: z.array(reviewSchema),
    });

    const products = defineEntity({
      name: "products",
      description: "Storefront catalog products",
      schema: productSchema,
      expose: ["id", "name", "priceCents"],
      relations: {
        reviews: {
          expose: ["id", "authorName", "rating"],
          cardinality: "many",
          lazy: true,
          maxItemsPerParent: 5,
        },
      },
      adapter: createStubAdapter(),
      actions: {
        addToCart: defineAction({
          risk: "reversible",
          description: "Add product to shopping cart",
          params: { quantity: z.number().int().min(1) },
          authorize: () => true,
          execute: async () => ({ ok: true }),
        }),
        deleteProduct: defineAction({
          risk: "irreversible",
          description: "Permanently remove product",
          params: { reason: z.string().min(1) },
          authorize: () => true,
          execute: async () => ({ ok: true }),
        }),
      },
    });

    const runtime = createTalvyRuntime<TalvyContext>({
      entities: [products],
      store: createInMemoryTestStore(),
    });

    const manifest = createDiscoveryManifest(runtime, {
      name: "Acme Store",
      description: "Test catalog",
      endpoints: {
        rpc: "/api/talvy",
        mcp: "/api/mcp",
      },
      viewsByEntity: {
        products: ["ProductGridCard", "talvy-card"],
      },
    });

    const parsed = talvyDiscoveryManifestSchema.parse(manifest);
    expect(parsed.schemaVersion).toBe("1.0");
    expect(parsed.name).toBe("Acme Store");
    expect(parsed.endpoints).toEqual({
      rpc: "/api/talvy",
      mcp: "/api/mcp",
      manifest: "/.well-known/talvy.json",
    });
    expect(parsed.capabilities).toEqual({
      zeroInferenceUi: true,
      twoTierConfirmation: true,
      lazyRelations: true,
      webMcp: true,
      mcp: true,
    });

    expect(parsed.entities).toHaveLength(1);
    const prodManifest = parsed.entities[0];
    expect(prodManifest?.name).toBe("products");
    expect(prodManifest?.key).toBe("id");
    expect(prodManifest?.exposedFields).toEqual(["id", "name", "priceCents"]);
    expect(prodManifest?.lazyRelations).toEqual(["reviews"]);
    expect(prodManifest?.views).toEqual(["ProductGridCard", "talvy-card"]);
    expect(prodManifest?.actions.map((a) => ({ name: a.name, risk: a.risk }))).toEqual([
      { name: "addToCart", risk: "reversible" },
      { name: "deleteProduct", risk: "irreversible" },
    ]);

    const serialized = JSON.stringify(parsed);
    expect(serialized).not.toContain("wholesaleCostCents");
    expect(serialized).not.toContain("internalCostMargin");
    expect(serialized).not.toContain("contactEmail");
    expect(serialized).not.toContain("reviewerEmail");
  });

  it("excludes actions marked discoverable: false or filtered out by includeAction", () => {
    const productSchema = z.object({
      id: z.number().int(),
      name: z.string(),
    });

    const products = defineEntity({
      name: "products",
      schema: productSchema,
      expose: ["id", "name"],
      adapter: createStubAdapter(),
      actions: {
        addToCart: defineAction({
          risk: "reversible",
          params: {},
          authorize: () => true,
          execute: async () => ({ ok: true }),
        }),
        adminWipe: defineAction({
          risk: "irreversible",
          discoverable: false,
          params: {},
          authorize: () => false,
          execute: async () => ({ ok: true }),
        }),
        archive: defineAction({
          risk: "irreversible",
          params: {},
          authorize: () => true,
          execute: async () => ({ ok: true }),
        }),
      },
    });

    const runtime = createTalvyRuntime<TalvyContext>({
      entities: [products],
      store: createInMemoryTestStore(),
    });

    const defaultManifest = createDiscoveryManifest(runtime, { name: "Store" });
    expect(defaultManifest.entities[0]?.actions.map((a) => a.name)).toEqual([
      "addToCart",
      "archive",
    ]);

    const filteredManifest = createDiscoveryManifest(runtime, {
      name: "Store",
      includeAction: (_entity, actionName) => actionName !== "archive",
    });
    expect(filteredManifest.entities[0]?.actions.map((a) => a.name)).toEqual([
      "addToCart",
    ]);
  });
});

function createFiveEntityOpsRuntime() {
  const customers = createSourceEntity({
    name: "customers",
    description: "Tenant customer accounts",
    schema: z.object({
      id: z.string(),
      tenantId: z.string(),
      name: z.string(),
      billingApiKey: z.string(),
      internalRiskNote: z.string(),
    }),
    expose: ["id", "name"],
    scope: (ctx) => ({ tenantId: ctx.tenantId }),
    source: {
      list: async ({ scope }) =>
        [
          {
            id: "CUST-1",
            tenantId: "org_acme",
            name: "Atlas Logistics",
            billingApiKey: "sk_live_secret_acme",
            internalRiskNote: "vip-credit-override",
          },
          {
            id: "CUST-2",
            tenantId: "org_globex",
            name: "Globex Freight",
            billingApiKey: "sk_live_secret_globex",
            internalRiskNote: "globex-private-note",
          },
        ].filter((row) => row.tenantId === scope.tenantId),
    },
  });

  const orders = defineEntity({
    name: "orders",
    description: "Customer orders in USD cents",
    schema: z.object({
      id: z.string(),
      customerId: z.string(),
      status: z.enum(["paid", "pending", "refunded"]),
      amountCents: z.number().int(),
      createdAt: z.string(),
      internalCostCents: z.number().int(),
      customer: z.object({
        id: z.string(),
        name: z.string(),
        billingApiKey: z.string(),
      }),
      tags: z.array(z.object({ id: z.string(), name: z.string() })),
    }),
    expose: ["id", "customerId", "status", "amountCents", "createdAt"],
    filters: {
      id: ["eq", "in"],
      customerId: ["eq", "in"],
      status: ["eq", "in"],
      amountCents: ["eq", "gt", "gte", "lt", "lte"],
      "customer.name": ["eq", "contains"],
    },
    relations: {
      customer: {
        expose: ["id", "name"],
        cardinality: "one",
      },
      tags: {
        expose: ["id", "name"],
        cardinality: "many",
        lazy: true,
      },
    },
    adapter: {
      async select() {
        return {
          rows: [
            {
              id: "ORD-101",
              customerId: "CUST-1",
              status: "paid",
              amountCents: 120000,
              createdAt: "2026-12-01",
              customer: { id: "CUST-1", name: "Atlas Logistics" },
            },
          ],
          ids: ["ORD-101"],
          total: 120000,
          sqlQueries: 1,
        };
      },
      async loadByIds() {
        return [
          {
            id: "ORD-101",
            customerId: "CUST-1",
            status: "paid",
            amountCents: 120000,
            createdAt: "2026-12-01",
            customer: { id: "CUST-1", name: "Atlas Logistics" },
          },
        ];
      },
      async expand() {
        return {
          expandedByParentId: {
            "ORD-101": { tags: [{ id: "TAG-1", name: "vip" }] },
          },
          sqlQueries: 1,
        };
      },
      async transaction(fn) {
        return fn({});
      },
    },
    actions: {
      refundOrder: defineAction({
        risk: "irreversible",
        description: "Issue a refund for a paid order",
        params: { reason: z.string().min(1).optional() },
        authorize: () => true,
        summarize: ({ rows, params }) =>
          `Refund ${rows.map((row) => String(row["id"])).join(", ")}${params.reason ? ` (${params.reason})` : ""}`,
        execute: async () => ({ refunded: true }),
      }),
      internalPurge: defineAction({
        risk: "irreversible",
        discoverable: false,
        params: {},
        authorize: () => false,
        execute: async () => ({ purged: true }),
      }),
    },
  });

  const invoices = createSourceEntity({
    name: "invoices",
    description: "Order invoices",
    schema: z.object({
      id: z.string(),
      tenantId: z.string(),
      orderId: z.string(),
      status: z.enum(["paid", "open", "refunded"]),
      totalCents: z.number().int(),
      internalAuditHash: z.string(),
    }),
    expose: ["id", "orderId", "status", "totalCents"],
    scope: (ctx) => ({ tenantId: ctx.tenantId }),
    source: { list: async () => [] },
  });

  const tickets = createSourceEntity({
    name: "tickets",
    description: "Support tickets",
    schema: z.object({
      id: z.string(),
      tenantId: z.string(),
      customerId: z.string(),
      priority: z.enum(["normal", "urgent"]),
      status: z.enum(["open", "closed"]),
      subject: z.string(),
      internalEscalationEmail: z.string(),
    }),
    expose: ["id", "customerId", "priority", "status", "subject"],
    scope: (ctx) => ({ tenantId: ctx.tenantId }),
    source: { list: async () => [] },
  });

  const tags = createSourceEntity({
    name: "tags",
    description: "Order classification tags",
    schema: z.object({
      id: z.string(),
      tenantId: z.string(),
      name: z.string(),
    }),
    expose: ["id", "name"],
    scope: (ctx) => ({ tenantId: ctx.tenantId }),
    source: { list: async () => [] },
  });

  return createTalvyRuntime<TalvyContext>({
    entities: [customers, orders, invoices, tickets, tags],
    store: createInMemoryTestStore(),
  });
}

describe("talvy_query zero-error operator polish", () => {
  it("describes the configured ID operators and optional approval URL accurately", () => {
    const runtime = createFiveEntityOpsRuntime();
    const card = renderLlmsMarkdown(runtime, { tenantId: "t", userId: "u", sessionId: "s", roles: [] });
    expect(runtime.getEntity("customers")?.filterOperators["id"]).toContain("contains");
    expect(runtime.getEntity("orders")?.filterOperators["id"]).toEqual(["eq", "in"]);
    expect(card).toContain("id(eq|in)");
    expect(card).toContain("id(eq|contains|in");
    expect(card).toContain("optional `approvalUrl`");
    expect(card).not.toContain("never `contains`");
  });

  it("clarifies eq/in operator and ID type rules while keeping 5-entity tools/list <= 4400 bytes", () => {
    const runtime = createFiveEntityOpsRuntime();
    const descriptors = runtime.getToolDescriptors();
    const queryTool = descriptors.find((d) => d.name === "talvy_query");
    expect(queryTool).toBeDefined();
    expect(queryTool?.description).toContain(
      "Operators vary by field. Prefer eq/in for IDs and enums. Match in values to field types.",
    );

    const mcpToolsPayload = descriptors.map((d) => ({
      name: d.name,
      description: d.description,
      inputSchema: d.jsonSchema,
    }));
    const bytes = Buffer.byteLength(JSON.stringify({ tools: mcpToolsPayload }), "utf8");
    expect(bytes).toBeLessThanOrEqual(4400);
  });
});

describe("auth-safe zero-context discovery helpers", () => {
  it("builds RFC 8288 Link headers and respects basePath, origin, and custom paths", () => {
    expect(buildDiscoveryLinkHeader()).toBe(
      '</.well-known/talvy.json>; rel="describedby"; type="application/json", </llms.txt>; rel="alternate"; type="text/markdown", </api/mcp>; rel="mcp", </.well-known/mcp/server-card.json>; rel="describedby"; type="application/json"',
    );

    expect(
      buildDiscoveryLinkHeader({
        origin: "https://ops.example.com/",
        basePath: "/portal/",
      }),
    ).toBe(
      '<https://ops.example.com/portal/.well-known/talvy.json>; rel="describedby"; type="application/json", <https://ops.example.com/portal/llms.txt>; rel="alternate"; type="text/markdown", <https://ops.example.com/portal/api/mcp>; rel="mcp", <https://ops.example.com/portal/.well-known/mcp/server-card.json>; rel="describedby"; type="application/json"',
    );

    expect(buildDiscoveryLinkHeader({ mcpPath: null, serverCardPath: null })).toBe(
      '</.well-known/talvy.json>; rel="describedby"; type="application/json", </llms.txt>; rel="alternate"; type="text/markdown"',
    );

    expect(() =>
      buildDiscoveryLinkHeader({ llmsPath: "/llms.txt\r\nX-Evil: 1" }),
    ).toThrow(/Unsafe discovery target/i);
    expect(() =>
      buildDiscoveryLinkHeader({ manifestPath: "javascript:alert(1)" }),
    ).toThrow(/Unsafe discovery target/i);
  });

  it("validates paths before URL normalization and omits disabled MCP routes", async () => {
    for (const bad of ["https://ops.example/app/%2e%2e/internal", "https:example.com", "/app/%0d%0a", "/app\r\nX-Forged:1"]) {
      expect(() => buildDiscoveryLinkHeader({ manifestPath: bad })).toThrow();
      expect(() => buildWwwAuthenticateHeader({ resourceMetadataUrl: bad })).toThrow();
    }
    expect(() => renderTalvyHeadLinks({ basePath: "/app\n/evil" })).toThrow();
    const options = { basePath: "/ops", mcpPath: null };
    expect(buildDiscoveryLinkHeader(options)).not.toContain("server-card");
    expect(renderTalvyHeadLinks(options)).not.toContain("server-card");
    const handle = createDiscoveryHandler(createFiveEntityOpsRuntime(), options);
    expect(await handle(new Request("https://ops.example/ops/.well-known/mcp/server-card.json"))).toBeNull();
  });

  it("renders HTML-escaped <link> tags for HTML <head>", () => {
    const html = renderTalvyHeadLinks({
      origin: "https://ops.example.com",
      basePath: "/app",
    });
    expect(html).toContain(
      '<link rel="describedby" href="https://ops.example.com/app/.well-known/talvy.json" type="application/json">',
    );
    expect(html).toContain(
      '<link rel="alternate" href="https://ops.example.com/app/llms.txt" type="text/markdown">',
    );
    expect(html).toContain(
      '<link rel="mcp" href="https://ops.example.com/app/api/mcp">',
    );
    expect(html).toContain(
      '<link rel="describedby" href="https://ops.example.com/app/.well-known/mcp/server-card.json" type="application/json">',
    );

    // Paths containing characters that need HTML escaping are escaped safely.
    const escaped = renderTalvyHeadLinks({ llmsPath: "/a&b/llms's.txt" });
    expect(escaped).toContain('href="/a&amp;b/llms&#39;s.txt"');
    expect(escaped).not.toContain("href=\"/a&b");
  });

  it("parses HTTP Accept quality values cleanly in prefersMarkdown", () => {
    expect(prefersMarkdown("text/markdown;Q=1.")).toBe(true);
    expect(prefersMarkdown("text/markdown;q=0.")).toBe(false);
    expect(prefersMarkdown("text/markdown;q")).toBe(false);
    expect(prefersMarkdown("text/markdown;q=1;q=0")).toBe(false);
    expect(prefersMarkdown('text/html;note="a, text/markdown, b"')).toBe(false);
    expect(prefersMarkdown('text/html;note="a \\"quoted\\", text/markdown"')).toBe(false);
    expect(prefersMarkdown('text/html;note="trail\\\\", text/markdown;q=1')).toBe(true);
    expect(prefersMarkdown('text/markdown;note="a \\"b\\";q=0, text/html"')).toBe(true);
    expect(prefersMarkdown('text/markdown;note="a;q=0;b"')).toBe(true);
    expect(prefersMarkdown("text/markdown;q=0.1, text/*;q=1")).toBe(false);
    expect(prefersMarkdown("text/markdown;q=0.1, */*;q=1, text/html;q=0")).toBe(true);
    expect(prefersMarkdown("text/markdown")).toBe(true);
    expect(prefersMarkdown("text/markdown;q=0.9, text/html;q=0.8")).toBe(true);
    expect(prefersMarkdown("text/html;q=0.8, text/markdown;q=0.8")).toBe(true);
    expect(prefersMarkdown("text/markdown; charset=utf-8; q=0.9, text/html;q=0.5")).toBe(true);
    expect(prefersMarkdown("text/html, text/markdown;q=0.5")).toBe(false);
    expect(prefersMarkdown("text/markdown;q=0")).toBe(false);
    expect(prefersMarkdown("text/markdown;q=0, */*;q=0.8")).toBe(false);
    expect(prefersMarkdown("*/*")).toBe(false);
    expect(prefersMarkdown("text/*")).toBe(false);
    expect(prefersMarkdown("text/html,application/xhtml+xml,*/*;q=0.8")).toBe(false);
    expect(prefersMarkdown(null)).toBe(false);
    expect(prefersMarkdown("")).toBe(false);
    expect(prefersMarkdown("text/markdown;q=invalid")).toBe(false);

    const req = new Request("https://ops.example.com/", {
      headers: { accept: "text/markdown, text/html;q=0.5" },
    });
    expect(prefersMarkdown(req)).toBe(true);
    expect(prefersMarkdown(new Headers({ accept: "text/html" }))).toBe(false);

    // Adversarial quoted-escape Accept header stays linear-time (no ReDoS).
    const adversarial = '\\"'.repeat(25_000) + "\\";
    const start = performance.now();
    expect(prefersMarkdown(adversarial)).toBe(false);
    expect(performance.now() - start).toBeLessThan(25);
  });

  it("renders zero entity, action, column, or tenant leakage when ctx is null and rich Markdown v2 when authenticated", () => {
    const runtime = createFiveEntityOpsRuntime();
    const unauthMd = renderLlmsMarkdown(runtime, null, {
      name: "Northwind Ops",
      description: "Multi-tenant operations portal.",
      origin: "https://ops.example.com",
    });

    expect(unauthMd).toContain("# Northwind Ops");
    expect(unauthMd).toContain("Authorization: Bearer");
    expect(unauthMd).toContain("session cookie");
    expect(unauthMd).not.toContain("https://ops.example.com/.well-known/oauth-protected-resource");
    expect(unauthMd).toContain("https://ops.example.com/.well-known/mcp/server-card.json");

    const forbiddenWhenUnauth = [
      "customers",
      "orders",
      "invoices",
      "tickets",
      "tags",
      "refundOrder",
      "internalPurge",
      "amountCents",
      "billingApiKey",
      "internalCostCents",
      "internalRiskNote",
      "internalAuditHash",
      "internalEscalationEmail",
      "org_acme",
      "org_globex",
      "Atlas Logistics",
    ];
    for (const secret of forbiddenWhenUnauth) {
      expect(unauthMd, `unauthenticated /llms.txt leaked "${secret}"`).not.toContain(secret);
    }

    const aliceCtx: TalvyContext = {
      tenantId: "org_acme",
      userId: "alice",
      sessionId: "sess_1",
      roles: ["operator"],
    };
    const authMd = renderLlmsMarkdown(runtime, aliceCtx, {
      name: "Northwind Ops",
      description: "Multi-tenant operations portal.",
      notes: "All amounts are integer USD cents.",
    });

    const lineCount = authMd.trim().split("\n").length;
    expect(lineCount).toBeGreaterThanOrEqual(18);
    expect(lineCount).toBeLessThanOrEqual(40);

    expect(authMd).toContain("POST /api/talvy/query");
    expect(authMd).toContain("POST /api/talvy/action");
    expect(authMd).toContain("POST /api/talvy/confirmations");
    expect(authMd).toContain("POST /api/mcp");
    expect(authMd).toContain("GET /.well-known/talvy.json");
    expect(authMd).toContain("aggregate");
    expect(authMd).toContain("NEVER an array");
    expect(authMd).toContain("groupBy");
    expect(authMd).toContain("batch");
    expect(authMd).toContain("include");
    expect(authMd).toContain("awaiting_human_confirmation");
    expect(authMd).toContain("orders");
    expect(authMd).toContain("refundOrder");

    const privateSecrets = [
      "billingApiKey",
      "internalCostCents",
      "internalRiskNote",
      "internalAuditHash",
      "internalEscalationEmail",
      "internalPurge",
      "sk_live_secret",
      "org_globex",
      "Globex Freight",
    ];
    for (const secret of privateSecrets) {
      expect(authMd, `authenticated /llms.txt leaked "${secret}"`).not.toContain(secret);
    }
  });

  it("builds Talvy server card and RFC 9728 OAuth protected resource metadata & WWW-Authenticate header", () => {
    const card = buildMcpServerCard({
      name: "northwind-ops",
      version: "1.2.0",
      endpoint: "/api/mcp",
      resourceMetadataUrl: "https://ops.example.com/.well-known/oauth-protected-resource",
    });
    expect(card).toEqual({
      serverInfo: { name: "northwind-ops", version: "1.2.0" },
      transport: { type: "streamable-http", endpoint: "/api/mcp" },
      authentication: {
        required: true,
        schemes: ["bearer", "cookie"],
        resourceMetadataUrl: "https://ops.example.com/.well-known/oauth-protected-resource",
      },
    });

    const oauth = buildOAuthProtectedResource({
      resource: "https://ops.example.com",
      authorizationServers: ["https://auth.example.com"],
      scopesSupported: ["ops:read", "ops:write"],
      resourceName: "Northwind Ops",
      resourceDocumentation: "https://ops.example.com/llms.txt",
    });
    expect(oauth).toEqual({
      resource: "https://ops.example.com",
      authorization_servers: ["https://auth.example.com"],
      bearer_methods_supported: ["header"],
      scopes_supported: ["ops:read", "ops:write"],
      resource_name: "Northwind Ops",
      resource_documentation: "https://ops.example.com/llms.txt",
    });

    const wwwAuth = buildWwwAuthenticateHeader({
      resourceMetadataUrl: "https://ops.example.com/.well-known/oauth-protected-resource",
      realm: "northwind",
      scope: ["ops:read", "ops:write"],
    });
    expect(wwwAuth).toBe(
      'Bearer realm="northwind", resource_metadata="https://ops.example.com/.well-known/oauth-protected-resource", scope="ops:read ops:write"',
    );

    expect(() =>
      buildWwwAuthenticateHeader({
        resourceMetadataUrl: "https://ops.example.com/meta\r\nX-Injected: 1",
      }),
    ).toThrow(/Unsafe discovery target/i);
  });

  it("serves auth-safe discovery endpoints and Markdown negotiation in createDiscoveryHandler", async () => {
    const runtime = createFiveEntityOpsRuntime();
    const aliceCtx: TalvyContext = {
      tenantId: "org_acme",
      userId: "alice",
      sessionId: "sess_1",
      roles: ["operator"],
    };

    const handler = createDiscoveryHandler(runtime, {
      name: "Northwind Ops",
      description: "Operations portal",
      origin: "https://ops.example.com",
      getContext: (req) =>
        req.headers.get("authorization") === "Bearer valid-token" ? aliceCtx : null,
      oauth: {
        resource: "https://ops.example.com",
        authorizationServers: ["https://auth.example.com"],
        scopesSupported: ["ops:read"],
      },
      negotiatePaths: ["/"],
    });

    // Normal browser HTML request falls through (returns null)
    const htmlRes = await handler(
      new Request("https://ops.example.com/", {
        headers: { accept: "text/html,application/xhtml+xml,*/*;q=0.8" },
      }),
    );
    expect(htmlRes).toBeNull();

    // Unauthenticated GET /llms.txt leaks zero catalog info
    const unauthLlms = await handler(new Request("https://ops.example.com/llms.txt"));
    expect(unauthLlms?.status).toBe(200);
    expect(unauthLlms?.headers.get("content-type")).toBe("text/markdown; charset=utf-8");
    expect(unauthLlms?.headers.get("vary")).toBe("Accept, Cookie, Authorization");
    expect(unauthLlms?.headers.get("link")).toContain('rel="describedby"');
    const unauthLlmsText = await unauthLlms!.text();
    expect(unauthLlmsText).not.toContain("orders");
    expect(unauthLlmsText).not.toContain("refundOrder");
    expect(unauthLlmsText).not.toContain("billingApiKey");

    // Authenticated GET /llms.txt returns Markdown v2 capability card
    const authLlms = await handler(
      new Request("https://ops.example.com/llms.txt", {
        headers: { authorization: "Bearer valid-token" },
      }),
    );
    expect(authLlms?.status).toBe(200);
    const authLlmsText = await authLlms!.text();
    expect(authLlmsText).toContain("orders");
    expect(authLlmsText).toContain("refundOrder");
    expect(authLlmsText).not.toContain("billingApiKey");

    // Talvy server card leaks zero schema info
    const cardRes = await handler(
      new Request("https://ops.example.com/.well-known/mcp/server-card.json"),
    );
    expect(cardRes?.status).toBe(200);
    const cardText = await cardRes!.text();
    expect(cardText).not.toContain("orders");
    expect(cardText).not.toContain("refundOrder");
    expect(cardText).not.toContain("billingApiKey");
    expect(JSON.parse(cardText)).toMatchObject({
      serverInfo: { name: "Northwind Ops" },
      transport: { type: "streamable-http" },
      authentication: { required: true },
    });

    // RFC 9728 OAuth protected resource endpoint
    const oauthRes = await handler(
      new Request("https://ops.example.com/.well-known/oauth-protected-resource"),
    );
    expect(oauthRes?.status).toBe(200);
    expect(await oauthRes!.json()).toMatchObject({
      resource: "https://ops.example.com",
      authorization_servers: ["https://auth.example.com"],
    });

    // Unauthenticated Accept: text/markdown on negotiated path returns 401 with WWW-Authenticate + Link + Vary and ZERO catalog leakage
    const unauthNeg = await handler(
      new Request("https://ops.example.com/", {
        headers: { accept: "text/markdown, text/html;q=0.5" },
      }),
    );
    expect(unauthNeg?.status).toBe(401);
    expect(unauthNeg?.headers.get("www-authenticate")).toBe(
      'Bearer resource_metadata="https://ops.example.com/.well-known/oauth-protected-resource"',
    );
    expect(unauthNeg?.headers.get("link")).toContain('rel="mcp"');
    expect(unauthNeg?.headers.get("vary")).toContain("Accept");
    const unauthNegText = await unauthNeg!.text();
    expect(unauthNegText).not.toContain("orders");
    expect(unauthNegText).not.toContain("refundOrder");
    expect(unauthNegText).not.toContain("billingApiKey");

    // Authenticated Accept: text/markdown returns 200 Markdown v2
    const authNeg = await handler(
      new Request("https://ops.example.com/", {
        headers: {
          accept: "text/markdown",
          authorization: "Bearer valid-token",
        },
      }),
    );
    expect(authNeg?.status).toBe(200);
    expect(authNeg?.headers.get("content-type")).toBe("text/markdown; charset=utf-8");
    expect(authNeg?.headers.get("vary")).toContain("Accept");
    expect(authNeg?.headers.get("link")).toContain('rel="describedby"');
    expect(await authNeg!.text()).toContain("## Query Rules & 1-Line JSON Examples");

    // Without oauth option, /.well-known/oauth-protected-resource returns null
    const noOauthHandler = createDiscoveryHandler(runtime, { name: "No OAuth" });
    expect(
      await noOauthHandler(
        new Request("https://ops.example.com/.well-known/oauth-protected-resource"),
      ),
    ).toBeNull();
  });

  it("supports compact query, action with approvalUrl, and read-only confirmations in createTalvyFetchHandler", async () => {
    const runtime = createFiveEntityOpsRuntime();
    const aliceCtx: TalvyContext = {
      tenantId: "org_acme",
      userId: "alice",
      sessionId: "sess_1",
      roles: ["operator"],
    };
    const handler = createTalvyFetchHandler({
      runtime,
      getContext: () => aliceCtx,
      approvalUrl: (id) => `/approvals/${encodeURIComponent(id)}`,
    });

    const compactQueryRes = await handler(
      new Request("https://ops.example.com/api/talvy/query", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          origin: "https://ops.example.com",
        },
        body: JSON.stringify({
          batch: [{ entity: "customers", fields: ["id", "name"] }],
        }),
      }),
    );
    expect(compactQueryRes.status).toBe(200);
    const batchJson = (await compactQueryRes.json()) as {
      results: Array<{ entity: string; cols: string[]; rows: unknown[][] }>;
    };
    expect(batchJson.results[0]?.entity).toBe("customers");
    expect(batchJson.results[0]?.rows).toEqual([["CUST-1", "Atlas Logistics"]]);

    const actionRes = await handler(
      new Request("https://ops.example.com/api/talvy/action", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          origin: "https://ops.example.com",
          "x-talvy-source": "webmcp",
        },
        body: JSON.stringify({
          entity: "orders",
          action: "refundOrder",
          ids: ["ORD-101"],
          params: { reason: "Damaged item" },
        }),
      }),
    );
    expect(actionRes.status).toBe(200);
    const actionJson = (await actionRes.json()) as {
      result: { status: string; confirmation?: { confirmationId: string } };
      approvalUrl?: string;
    };
    expect(actionJson.result.status).toBe("awaiting_human_confirmation");
    const confirmationId = actionJson.result.confirmation?.confirmationId ?? "";
    expect(confirmationId).not.toBe("");
    expect(actionJson.approvalUrl).toBe(`/approvals/${encodeURIComponent(confirmationId)}`);

    const agentConfirm = await handler(new Request("https://ops.example.com/api/talvy/confirm", {
      method: "POST",
      headers: { "content-type": "application/json", "x-talvy-source": "webmcp" },
      body: JSON.stringify({ confirmationId }),
    }));
    expect(agentConfirm.status).toBe(403);

    // Read-only POST /api/talvy/confirmations checks status without approving
    const checkRes = await handler(
      new Request("https://ops.example.com/api/talvy/confirmations", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          origin: "https://ops.example.com",
        },
        body: JSON.stringify({ confirmationId }),
      }),
    );
    expect(checkRes.status).toBe(200);
    expect(await checkRes.json()).toMatchObject({ status: "waiting" });
    const anotherTenant = createTalvyFetchHandler({
      runtime, getContext: () => ({ ...aliceCtx, tenantId: "another" }),
    });
    const otherStatus = await anotherTenant(new Request("https://ops.example.com/api/talvy/confirmations", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ confirmationId }),
    }));
    expect(otherStatus.status).toBe(404);
    expect(await otherStatus.text()).not.toMatch(/refundOrder|ORD-101/);
  });

  it("protects standalone runtime and prebuilt manifests without a resolver", async () => {
    const runtime = createFiveEntityOpsRuntime();
    const manifest = createDiscoveryManifest(runtime, { name: "Ops" });
    for (const options of [{ runtime, name: "Ops" }, { manifest }]) {
      const handler = createTalvyWellKnownFetchHandler(options);
      for (const method of ["GET", "HEAD"]) {
        const response = await handler(new Request("https://ops.example/.well-known/talvy.json", { method }));
        expect(response.status).toBe(401);
        expect(response.headers.get("cache-control")).toBe("no-store");
        expect(response.headers.get("www-authenticate")).toContain("resource_metadata");
        expect(await response.text()).not.toMatch(/orders|refundOrder|amountCents|tenantId/);
      }
    }
  });

  it("keeps all discovery routes private when a session has no identity", async () => {
    const runtime = createFiveEntityOpsRuntime();
    const getContext = () => ({ tenantId: "", userId: "", sessionId: "", roles: [] });
    const handle = createDiscoveryHandler(runtime, {
      getContext,
      negotiatePaths: ["/"],
      notes: "private details",
      oauth: { resource: "https://ops.example", authorizationServers: ["https://auth.example"] },
    });
    for (const path of ["/", "/llms.txt", "/.well-known/talvy.json", "/.well-known/mcp/server-card.json", "/.well-known/oauth-protected-resource"]) {
      const response = await handle(new Request("https://ops.example" + path, { headers: { accept: "text/markdown" } }));
      expect(response?.status).toBe(path === "/" || path.endsWith("talvy.json") ? 401 : 200);
      expect(await response?.text()).not.toMatch(/private details|orders|refundOrder|amountCents|tenantId/);
    }
    const standalone = createTalvyWellKnownFetchHandler({ runtime, name: "Ops", getContext });
    expect((await standalone(new Request("https://ops.example"))).status).toBe(401);
  });

  it("serves /.well-known/talvy.json fail-closed in createDiscoveryHandler and createTalvyWellKnownFetchHandler", async () => {
    const runtime = createFiveEntityOpsRuntime();
    const aliceCtx: TalvyContext = {
      tenantId: "org_acme",
      userId: "alice",
      sessionId: "sess_1",
      roles: ["operator"],
    };

    const discovery = createDiscoveryHandler(runtime, {
      name: "Northwind Ops",
      description: "Operations portal",
      origin: "https://ops.example.com",
      getContext: (req) =>
        req.headers.get("authorization") === "Bearer valid-token" ? aliceCtx : null,
      oauth: {
        resource: "https://ops.example.com",
        authorizationServers: ["https://auth.example.com"],
      },
    });

    const unauthCatalog = await discovery(
      new Request("https://ops.example.com/.well-known/talvy.json"),
    );
    expect(unauthCatalog?.status).toBe(401);
    expect(unauthCatalog?.headers.get("www-authenticate")).toBe(
      'Bearer resource_metadata="https://ops.example.com/.well-known/oauth-protected-resource"',
    );
    expect(unauthCatalog?.headers.get("link")).toContain('rel="describedby"');
    const unauthCatalogText = await unauthCatalog!.text();
    for (const leaked of ["orders", "customers", "refundOrder", "amountCents", "billingApiKey"]) {
      expect(unauthCatalogText).not.toContain(leaked);
    }

    const authCatalog = await discovery(
      new Request("https://ops.example.com/.well-known/talvy.json", {
        headers: { authorization: "Bearer valid-token" },
      }),
    );
    expect(authCatalog?.status).toBe(200);
    expect(authCatalog?.headers.get("cache-control")).toBe("private, no-store");
    const parsedCatalog = talvyDiscoveryManifestSchema.parse(await authCatalog!.json());
    expect(parsedCatalog.name).toBe("Northwind Ops");
    expect(parsedCatalog.entities.map((e) => e.name)).toContain("orders");

    // createTalvyWellKnownFetchHandler with getContext fails closed with 401 + RFC 9728 WWW-Authenticate + Link
    expect(() => createTalvyWellKnownFetchHandler({
      runtime, name: "Ops", cacheControl: "public\r\nX-Forged: true",
    })).toThrow();
    const gatedWellKnown = createTalvyWellKnownFetchHandler({
      cacheControl: "public",
      runtime,
      name: "Northwind Ops",
      endpoints: { rpc: "/api/talvy", mcp: "/api/mcp" },
      getContext: (req) =>
        req.headers.get("authorization") === "Bearer valid-token" ? aliceCtx : null,
      resourceMetadataUrl: "https://ops.example.com/.well-known/oauth-protected-resource",
    });

    const unauthRes = await gatedWellKnown(
      new Request("https://ops.example.com/.well-known/talvy.json"),
    );
    expect(unauthRes.status).toBe(401);
    expect(unauthRes.headers.get("www-authenticate")).toBe(
      'Bearer resource_metadata="https://ops.example.com/.well-known/oauth-protected-resource"',
    );
    expect(unauthRes.headers.get("link")).toContain('rel="describedby"');
    const unauthBody = await unauthRes.text();
    expect(unauthBody).not.toContain("orders");
    expect(unauthBody).not.toContain("refundOrder");

    const authRes = await gatedWellKnown(
      new Request("https://ops.example.com/.well-known/talvy.json", {
        headers: { authorization: "Bearer valid-token" },
      }),
    );
    expect(authRes.status).toBe(200);
    expect(authRes.headers.get("cache-control")).toBe("private, no-store");
    expect(talvyDiscoveryManifestSchema.parse(await authRes.json()).name).toBe("Northwind Ops");
  });

  it("emits RFC 9728 WWW-Authenticate and optional Link headers on 401 from createTalvyFetchHandler", async () => {
    const runtime = createFiveEntityOpsRuntime();
    const handler = createTalvyFetchHandler({
      runtime,
      getContext: () => null,
      resourceMetadataUrl: "https://ops.example.com/.well-known/oauth-protected-resource",
      discoveryLinkHeader: { origin: "https://ops.example.com" },
    });

    const res = await handler(
      new Request("https://ops.example.com/api/talvy/query", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          origin: "https://ops.example.com",
        },
        body: JSON.stringify({ entity: "orders" }),
      }),
    );
    expect(res.status).toBe(401);
    expect(res.headers.get("www-authenticate")).toBe(
      'Bearer resource_metadata="https://ops.example.com/.well-known/oauth-protected-resource"',
    );
    expect(res.headers.get("link")).toContain(
      '<https://ops.example.com/.well-known/talvy.json>; rel="describedby"',
    );
    expect(res.headers.get("cache-control")).toBe("no-store");
  });

  it("filters /.well-known/talvy.json, /llms.txt, and Markdown negotiation by entity authorizeRead per caller", async () => {
    const orders = createSourceEntity({
      name: "orders",
      description: "Customer orders",
      schema: z.object({
        id: z.string(),
        tenantId: z.string(),
        totalCents: z.number().int(),
      }),
      expose: ["id", "totalCents"],
      scope: (ctx) => ({ tenantId: ctx.tenantId }),
      source: { list: async () => [] },
    });

    const auditLogs = createSourceEntity({
      name: "auditLogs",
      description: "Internal admin audit trail",
      schema: z.object({
        id: z.string(),
        tenantId: z.string(),
        actorEmail: z.string(),
      }),
      expose: ["id", "actorEmail"],
      scope: (ctx) => ({ tenantId: ctx.tenantId }),
      authorizeRead: async (ctx) => ctx.roles.includes("admin"),
      source: { list: async () => [] },
      actions: {
        purgeAuditLogs: defineAction({
          risk: "irreversible",
          description: "Delete expired audit records",
          params: { reason: z.string().min(1) },
          authorize: ({ ctx }) => ctx.roles.includes("admin"),
          execute: async () => ({ purged: true }),
        }),
      },
    });

    const brokenGate = createSourceEntity({
      name: "brokenGate",
      description: "Entity whose authorizeRead throws",
      schema: z.object({
        id: z.string(),
        tenantId: z.string(),
      }),
      expose: ["id"],
      scope: (ctx) => ({ tenantId: ctx.tenantId }),
      authorizeRead: () => {
        throw new Error("policy engine unreachable");
      },
      source: { list: async () => [] },
    });

    const syncAdminEntity = createSourceEntity({
      name: "billingSecrets",
      description: "Sync-gated admin billing config",
      schema: z.object({
        id: z.string(),
        tenantId: z.string(),
        planCode: z.string(),
      }),
      expose: ["id", "planCode"],
      scope: (ctx) => ({ tenantId: ctx.tenantId }),
      authorizeRead: (ctx) => ctx.roles.includes("admin"),
      source: { list: async () => [] },
    });

    const runtime = createTalvyRuntime<TalvyContext>({
      entities: [orders, auditLogs, brokenGate, syncAdminEntity],
      store: createInMemoryTestStore(),
    });

    const memberCtx: TalvyContext = {
      tenantId: "org_acme",
      userId: "member_1",
      sessionId: "sess_member",
      roles: ["member"],
    };
    const adminCtx: TalvyContext = {
      tenantId: "org_acme",
      userId: "admin_1",
      sessionId: "sess_admin",
      roles: ["admin"],
    };

    const getContext = (req: Request): TalvyContext | null => {
      const auth = req.headers.get("authorization");
      if (auth === "Bearer member") return memberCtx;
      if (auth === "Bearer admin") return adminCtx;
      return null;
    };

    // Direct synchronous renderLlmsMarkdown hides sync-denied, async-unverified, and throwing entities.
    const directMemberMd = renderLlmsMarkdown(runtime, memberCtx, { name: "Portal" });
    expect(directMemberMd).toContain("`orders`");
    expect(directMemberMd).not.toContain("billingSecrets");
    expect(directMemberMd).not.toContain("auditLogs");
    expect(directMemberMd).not.toContain("purgeAuditLogs");
    expect(directMemberMd).not.toContain("brokenGate");

    const directAdminMd = renderLlmsMarkdown(runtime, adminCtx, { name: "Portal" });
    expect(directAdminMd).toContain("`orders`");
    expect(directAdminMd).toContain("`billingSecrets`");
    expect(directAdminMd).not.toContain("brokenGate");

    // createDiscoveryHandler resolves async authorizeRead per request across manifest, /llms.txt, and Accept: text/markdown.
    const discovery = createDiscoveryHandler(runtime, {
      name: "Portal",
      negotiatePaths: ["/"],
      getContext,
    });

    const memberManifestRes = await discovery(
      new Request("https://portal.example/.well-known/talvy.json", {
        headers: { authorization: "Bearer member" },
      }),
    );
    expect(memberManifestRes?.status).toBe(200);
    expect(memberManifestRes?.headers.get("cache-control")).toBe("private, no-store");
    const memberManifestText = await memberManifestRes!.text();
    expect(memberManifestText).toContain('"orders"');
    expect(memberManifestText).not.toContain("auditLogs");
    expect(memberManifestText).not.toContain("purgeAuditLogs");
    expect(memberManifestText).not.toContain("billingSecrets");
    expect(memberManifestText).not.toContain("brokenGate");

    const adminManifestRes = await discovery(
      new Request("https://portal.example/.well-known/talvy.json", {
        headers: { authorization: "Bearer admin" },
      }),
    );
    expect(adminManifestRes?.status).toBe(200);
    const adminManifest = talvyDiscoveryManifestSchema.parse(await adminManifestRes!.json());
    expect(adminManifest.entities.map((e) => e.name)).toEqual([
      "orders",
      "auditLogs",
      "billingSecrets",
    ]);
    expect(adminManifest.capabilities.twoTierConfirmation).toBe(true);

    const memberLlmsRes = await discovery(
      new Request("https://portal.example/llms.txt", {
        headers: { authorization: "Bearer member" },
      }),
    );
    const memberLlms = await memberLlmsRes!.text();
    expect(memberLlms).toContain("`orders`");
    expect(memberLlms).not.toContain("auditLogs");
    expect(memberLlms).not.toContain("purgeAuditLogs");
    expect(memberLlms).not.toContain("billingSecrets");
    expect(memberLlms).not.toContain("brokenGate");

    const adminLlmsRes = await discovery(
      new Request("https://portal.example/llms.txt", {
        headers: { authorization: "Bearer admin" },
      }),
    );
    const adminLlms = await adminLlmsRes!.text();
    expect(adminLlms).toContain("`auditLogs`");
    expect(adminLlms).toContain("`auditLogs.purgeAuditLogs`");
    expect(adminLlms).not.toContain("brokenGate");

    const memberNegRes = await discovery(
      new Request("https://portal.example/", {
        headers: { accept: "text/markdown", authorization: "Bearer member" },
      }),
    );
    const memberNeg = await memberNegRes!.text();
    expect(memberNeg).toContain("`orders`");
    expect(memberNeg).not.toContain("auditLogs");
    expect(memberNeg).not.toContain("purgeAuditLogs");

    // createTalvyWellKnownFetchHandler filters per caller as well.
    const wellKnown = createTalvyWellKnownFetchHandler({
      runtime,
      name: "Portal",
      getContext,
    });
    const wkMember = talvyDiscoveryManifestSchema.parse(
      await (
        await wellKnown(
          new Request("https://portal.example/.well-known/talvy.json", {
            headers: { authorization: "Bearer member" },
          }),
        )
      ).json(),
    );
    expect(wkMember.entities.map((e) => e.name)).toEqual(["orders"]);
    expect(wkMember.capabilities.twoTierConfirmation).toBe(false);

    const wkAdmin = talvyDiscoveryManifestSchema.parse(
      await (
        await wellKnown(
          new Request("https://portal.example/.well-known/talvy.json", {
            headers: { authorization: "Bearer admin" },
          }),
        )
      ).json(),
    );
    expect(wkAdmin.entities.map((e) => e.name)).toEqual([
      "orders",
      "auditLogs",
      "billingSecrets",
    ]);

    // Public catalogs (requireAuthForCatalog: false) never leak authorizeRead-gated entities to anonymous callers,
    // and still elevate authorized callers when getContext is supplied.
    const publicDiscovery = createDiscoveryHandler(runtime, {
      name: "Portal",
      requireAuthForCatalog: false,
      getContext,
    });
    const anonPublicRes = await publicDiscovery(
      new Request("https://portal.example/.well-known/talvy.json"),
    );
    expect(anonPublicRes?.status).toBe(200);
    expect(anonPublicRes?.headers.get("cache-control")).toBe("private, no-store");
    const anonPublic = talvyDiscoveryManifestSchema.parse(await anonPublicRes!.json());
    expect(anonPublic.entities.map((e) => e.name)).toEqual(["orders"]);

    const adminPublicRes = await publicDiscovery(
      new Request("https://portal.example/.well-known/talvy.json", {
        headers: { authorization: "Bearer admin" },
      }),
    );
    expect(adminPublicRes?.status).toBe(200);
    const adminPublic = talvyDiscoveryManifestSchema.parse(await adminPublicRes!.json());
    expect(adminPublic.entities.map((e) => e.name)).toEqual([
      "orders",
      "auditLogs",
      "billingSecrets",
    ]);

    const publicWellKnown = createTalvyWellKnownFetchHandler({
      runtime,
      name: "Portal",
      requireAuthForCatalog: false,
    });
    const anonWk = talvyDiscoveryManifestSchema.parse(
      await (await publicWellKnown(new Request("https://portal.example/.well-known/talvy.json"))).json(),
    );
    expect(anonWk.entities.map((e) => e.name)).toEqual(["orders"]);
  });

  it("skips primary-key and foreign-key aggregates like sum_id in llms.txt dynamic examples", () => {
    const users = createSourceEntity({
      name: "users",
      schema: z.object({
        id: z.number().int(),
        tenantId: z.string(),
        orgId: z.number().int(),
        role: z.string(),
      }),
      expose: ["id", "orgId", "role"],
      scope: (ctx) => ({ tenantId: ctx.tenantId }),
      source: { list: async () => [] },
    });

    const products = createSourceEntity({
      name: "products",
      schema: z.object({
        id: z.number().int(),
        tenantId: z.string(),
        vendorId: z.number().int(),
        priceCents: z.number().int(),
        category: z.string(),
      }),
      expose: ["id", "vendorId", "priceCents", "category"],
      scope: (ctx) => ({ tenantId: ctx.tenantId }),
      source: { list: async () => [] },
    });

    const ctx: TalvyContext = {
      tenantId: "org_acme",
      userId: "u1",
      sessionId: "s1",
      roles: ["member"],
    };

    const runtime = createTalvyRuntime<TalvyContext>({
      entities: [users, products],
      store: createInMemoryTestStore(),
    });
    const md = renderLlmsMarkdown(runtime, ctx, { name: "Shop" });
    const groupedLine = md.split("\n").find((line) => line.startsWith("- Grouped aggregate:"));
    expect(groupedLine).toBeDefined();
    expect(groupedLine).toContain('"entity":"products"');
    expect(groupedLine).toContain('"aggregate":"sum_priceCents"');
    expect(groupedLine).toContain('"groupBy":["category"]');
    expect(groupedLine).not.toContain("sum_id");
    expect(groupedLine).not.toContain("sum_vendorId");

    const keyOnlyRuntime = createTalvyRuntime<TalvyContext>({
      entities: [users],
      store: createInMemoryTestStore(),
    });
    const keyOnlyMd = renderLlmsMarkdown(keyOnlyRuntime, ctx, { name: "Users" });
    const keyOnlyGroupedLine = keyOnlyMd
      .split("\n")
      .find((line) => line.startsWith("- Grouped aggregate:"));
    expect(keyOnlyGroupedLine).toBeDefined();
    expect(keyOnlyGroupedLine).toContain('"aggregate":"count"');
    expect(keyOnlyGroupedLine).toContain('"groupBy":["role"]');
    expect(keyOnlyGroupedLine).not.toContain("sum_id");
    expect(keyOnlyGroupedLine).not.toContain("sum_orgId");
  });

  it("strips restricted manyToMany target relation metadata from manifests, /llms.txt, and tool descriptions", async () => {
    const secretTags = createSourceEntity({
      name: "secretTags",
      schema: z.object({ id: z.number().int(), code: z.string(), secretNote: z.string() }),
      expose: ["id", "code"],
      filters: { code: ["eq"] },
      authorizeRead: async (ctx) => ctx.roles.includes("admin"),
      source: { list: async () => [] },
    });
    const publicTags = createSourceEntity({
      name: "publicTags",
      schema: z.object({ id: z.number().int(), label: z.string() }),
      expose: ["id", "label"],
      filters: { label: ["eq"] },
      source: { list: async () => [] },
    });
    const docs = createSourceEntity({
      name: "documents",
      schema: z.object({ id: z.number().int(), title: z.string() }),
      expose: ["id", "title"],
      relations: {
        secretTags: { kind: "manyToMany", target: secretTags, through: async () => [] },
        publicTags: { kind: "manyToMany", target: publicTags, through: async () => [] },
      },
      source: { list: async () => [] },
    });

    const memberCtx: TalvyContext = { tenantId: "t1", userId: "m1", sessionId: "s1", roles: ["member"] };
    const adminCtx: TalvyContext = { tenantId: "t1", userId: "a1", sessionId: "s2", roles: ["admin"] };

    // Test both when secretTags is registered AND when it is only referenced as a manyToMany target.
    for (const entities of [
      [docs, secretTags, publicTags],
      [docs],
    ]) {
      const runtime = createTalvyRuntime<TalvyContext>({
        entities,
        store: createInMemoryTestStore(),
      });
      const discovery = createDiscoveryHandler(runtime, {
        name: "Docs",
        getContext: (req) =>
          req.headers.get("authorization") === "Bearer admin" ? adminCtx : memberCtx,
      });

      const memberManifest = talvyDiscoveryManifestSchema.parse(
        await (await discovery(new Request("https://docs.example/.well-known/talvy.json")))!.json(),
      );
      const memberDocs = memberManifest.entities.find((e) => e.name === "documents");
      expect(memberDocs?.lazyRelations).toEqual(["publicTags"]);
      expect(JSON.stringify(memberManifest)).not.toContain("secretTags");

      const memberLlms = await (await discovery(new Request("https://docs.example/llms.txt")))!.text();
      expect(memberLlms).toContain("publicTags");
      expect(memberLlms).not.toContain("secretTags");

      const adminManifest = talvyDiscoveryManifestSchema.parse(
        await (
          await discovery(
            new Request("https://docs.example/.well-known/talvy.json", {
              headers: { authorization: "Bearer admin" },
            }),
          )
        )!.json(),
      );
      const adminDocs = adminManifest.entities.find((e) => e.name === "documents");
      expect(adminDocs?.lazyRelations).toEqual(["secretTags", "publicTags"]);

      const adminLlms = await (
        await discovery(
          new Request("https://docs.example/llms.txt", {
            headers: { authorization: "Bearer admin" },
          }),
        )
      )!.text();
      expect(adminLlms).toContain("secretTags");
      expect(adminLlms).toContain("secretTags.code");
    }

    // Tool descriptions filtered by allowed entities strip restricted manyToMany relations in compact and entity modes.
    for (const toolMode of ["compact", "entity"] as const) {
      const runtime = createTalvyRuntime<TalvyContext>({
        entities: [docs, secretTags, publicTags],
        toolMode,
        store: createInMemoryTestStore(),
      });
      const memberTools = runtime.getToolDescriptors({ entities: ["documents", "publicTags"] });
      const memberDesc = memberTools.map((t) => t.description).join("\n");
      expect(memberDesc).toContain("publicTags");
      expect(memberDesc).not.toContain("secretTags");

      const adminTools = runtime.getToolDescriptors({
        entities: ["documents", "publicTags", "secretTags"],
      });
      const adminDesc = adminTools.map((t) => t.description).join("\n");
      expect(adminDesc).toContain("secretTags");
    }
  });

  it("excludes lazy one-relations from exposedFields/orderBy and non-mapFilter computed fields from orderBy in discovery manifests", () => {
    const items = createSourceEntity({
      name: "items",
      schema: z.object({
        id: z.string(),
        priceCents: z.number().int(),
        details: z.object({ body: z.string() }),
      }),
      expose: ["id"],
      computed: {
        priceUsd: {
          schema: z.number(),
          from: ["priceCents"],
          compute: (raw) => Number(raw["priceCents"]) / 100,
          mapFilter: {
            column: "priceCents",
            toSourceValue: (v) => Math.round(Number(v) * 100),
          },
        },
        summary: {
          schema: z.string(),
          from: ["id"],
          compute: (raw) => `Item ${String(raw["id"])}`,
        },
      },
      relations: {
        details: { expose: ["body"], cardinality: "one", lazy: true },
      },
      source: { list: async () => [], expand: async () => ({}) },
    });
    const runtime = createTalvyRuntime({
      entities: [items],
      store: createInMemoryTestStore(),
    });
    const manifest = createDiscoveryManifest(runtime, { name: "Items" });
    const entity = manifest.entities[0];
    expect(entity?.exposedFields).toEqual(["id", "priceUsd", "summary"]);
    expect(entity?.exposedFields).not.toContain("details.body");
    expect(entity?.orderBy).toEqual(["id:asc", "id:desc", "priceUsd:asc", "priceUsd:desc"]);
    expect(entity?.orderBy).not.toContain("summary:asc");
    expect(entity?.orderBy).not.toContain("details.body:asc");
    expect(entity?.lazyRelations).toEqual(["details"]);
  });
});
