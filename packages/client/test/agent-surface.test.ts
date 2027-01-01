// @vitest-environment jsdom
import {
  TALVY_SOURCE_HEADER,
  TALVY_WEBMCP_SOURCE,
  TalvyError,
  TalvyPostCommitError,
  type PendingConfirmationView,
  type TalvyDiscoveryManifest,
} from "@talvy/core/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  TALVY_CONFIRMATION_REQUIRED_EVENT,
  formatAgentSurfaceGuide,
  registerTalvyAgentSurface,
  registerTalvyWebMcp,
  type BrowserModelContext,
  type TalvyAgentSurfaceRegistration,
} from "../src/index.js";

const fiveEntityManifest: TalvyDiscoveryManifest = {
  schemaVersion: "1.0",
  name: "Northwind Ops",
  description: "Operations portal",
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
      name: "orders",
      description: "Customer orders filtered by status (pending, paid, refunded)",
      key: "id",
      exposedFields: ["id", "status", "amountCents", "customer.name", "createdAt"],
      filters: ["status", "amountCents_gte", "customer.name_contains"],
      orderBy: ["id:asc", "amountCents:desc"],
      aggregates: ["count", "sum_amountCents", "avg_amountCents"],
      lazyRelations: ["items"],
      actions: [
        {
          name: "refundOrder",
          description: "Refund an order",
          risk: "irreversible",
          paramsSchema: {
            type: "object",
            properties: {
              reason: { type: "string" },
            },
            required: ["reason"],
          },
        },
      ],
    },
    {
      name: "customers",
      description: "Accounts",
      key: "id",
      exposedFields: ["id", "name", "tier"],
      filters: ["tier"],
      orderBy: ["id:asc"],
      aggregates: ["count"],
      lazyRelations: [],
      actions: [],
    },
    {
      name: "products",
      key: "id",
      exposedFields: ["id", "sku", "priceCents"],
      filters: ["sku"],
      orderBy: ["id:asc"],
      aggregates: ["count", "sum_priceCents"],
      lazyRelations: [],
      actions: [],
    },
    {
      name: "invoices",
      key: "id",
      exposedFields: ["id", "state", "totalCents"],
      filters: ["state"],
      orderBy: ["id:asc"],
      aggregates: ["count"],
      lazyRelations: [],
      actions: [],
    },
    {
      name: "shipments",
      key: "id",
      exposedFields: ["id", "carrier", "delivered"],
      filters: ["carrier"],
      orderBy: ["id:asc"],
      aggregates: ["count"],
      lazyRelations: [],
      actions: [],
    },
  ],
};

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function setWebdriver(value: boolean): void {
  Object.defineProperty(navigator, "webdriver", {
    value,
    configurable: true,
  });
}

function setModelContext(context: BrowserModelContext | undefined): void {
  if (context === undefined) {
    Reflect.deleteProperty(document, "modelContext");
    Reflect.deleteProperty(navigator, "modelContext");
    return;
  }
  Object.defineProperty(document, "modelContext", {
    value: context,
    configurable: true,
  });
}

const activeRegistrations: TalvyAgentSurfaceRegistration[] = [];

function track(reg: TalvyAgentSurfaceRegistration): TalvyAgentSurfaceRegistration {
  activeRegistrations.push(reg);
  return reg;
}

beforeEach(() => {
  window.history.replaceState(null, "", "/");
  document.body.replaceChildren();
  setWebdriver(false);
  setModelContext(undefined);
  Reflect.deleteProperty(window, "talvy");
  Reflect.deleteProperty(window, "customTalvy");
});

afterEach(() => {
  while (activeRegistrations.length > 0) {
    activeRegistrations.pop()?.dispose();
  }
  setWebdriver(false);
  setModelContext(undefined);
  Reflect.deleteProperty(window, "talvy");
  Reflect.deleteProperty(window, "customTalvy");
  document.body.replaceChildren();
  window.history.replaceState(null, "", "/");
  vi.restoreAllMocks();
});

describe("formatAgentSurfaceGuide", () => {
  it("formats a compact 3-line guide with valid literal JSON and no pipes inside JSON strings", () => {
    const guide = formatAgentSurfaceGuide(fiveEntityManifest);
    const lines = guide.split("\n");
    expect(lines).toHaveLength(3);
    expect(guide.length).toBeLessThanOrEqual(700);

    expect(lines[0]).toContain("window.talvy | Entities: orders,customers,products,invoices,shipments");
    expect(lines[0]).toContain("orders:");
    expect(lines[0]).toContain("aggregates: count,sum_amountCents (page totals; groupBy for all matches)");

    const queryMatch = /^await window\.talvy\.query\((\{.*\})\)$/.exec(lines[1] ?? "");
    expect(queryMatch).not.toBeNull();
    const queryPayload = JSON.parse(queryMatch![1]!) as Record<string, unknown>;
    expect(queryPayload["entity"]).toBe("orders");
    expect(queryPayload["aggregate"]).toBe("sum_amountCents");
    expect(queryPayload["where"]).toEqual({ status: "pending" });
    expect(JSON.stringify(queryPayload)).not.toContain("|");

    const actMatch = /^await window\.talvy\.act\((\{.*\})\) \| await window\.talvy\.check\(id\) \| await window\.talvy\.describe\(\)$/.exec(
      lines[2] ?? "",
    );
    expect(actMatch).not.toBeNull();
    const actPayload = JSON.parse(actMatch![1]!) as Record<string, unknown>;
    expect(actPayload["entity"]).toBe("orders");
    expect(actPayload["action"]).toBe("refundOrder");
    expect(JSON.stringify(actPayload)).not.toContain("|");
  });

  it("omits aggregates and act when the manifest has none", () => {
    const readOnlyManifest: TalvyDiscoveryManifest = {
      ...fiveEntityManifest,
      entities: [
        {
          name: "customers",
          key: "id",
          exposedFields: ["id", "name"],
          filters: ["name"],
          orderBy: ["id:asc"],
          aggregates: [],
          lazyRelations: [],
          actions: [],
        },
      ],
    };

    const guide = formatAgentSurfaceGuide(readOnlyManifest, "myApi");
    const lines = guide.split("\n");
    expect(lines).toHaveLength(3);
    expect(lines[0]).not.toContain("aggregates:");
    expect(lines[1]).toMatch(/^await myApi\.query\(\{.*\}\)$/);
    expect(lines[2]).toBe("await myApi.check(id) | await myApi.describe()");
  });

  it("skips key and foreign-key aggregates like sum_id and sum_customerId in favor of real measures or count", () => {
    const manifestWithIntKeys: TalvyDiscoveryManifest = {
      ...fiveEntityManifest,
      entities: [
        {
          name: "users",
          key: "id",
          exposedFields: ["id", "organizationId", "email"],
          filters: ["email"],
          orderBy: ["id:asc"],
          aggregates: ["count", "sum_id", "avg_id", "sum_organizationId"],
          lazyRelations: [],
          actions: [],
        },
        {
          name: "products",
          key: "id",
          exposedFields: ["id", "vendorId", "price", "category"],
          filters: ["category"],
          orderBy: ["id:asc", "price:desc"],
          aggregates: ["count", "sum_id", "avg_id", "sum_vendorId", "sum_price", "avg_price"],
          lazyRelations: [],
          actions: [],
        },
      ],
    };

    const guide = formatAgentSurfaceGuide(manifestWithIntKeys);
    expect(guide).not.toContain("sum_id");
    expect(guide).not.toContain("sum_organizationId");
    expect(guide).not.toContain("sum_vendorId");
    expect(guide).toContain("sum_price");
    const lines = guide.split("\n");
    const queryMatch = /^await window\.talvy\.query\((\{.*\})\)$/.exec(lines[1] ?? "");
    expect(queryMatch).not.toBeNull();
    const payload = JSON.parse(queryMatch![1]!) as Record<string, unknown>;
    expect(payload["entity"]).toBe("products");
    expect(payload["aggregate"]).toBe("sum_price");
    expect(payload["groupBy"]).toEqual(["category"]);

    const keyOnlyManifest: TalvyDiscoveryManifest = {
      ...fiveEntityManifest,
      entities: [
        {
          name: "users",
          key: "id",
          exposedFields: ["id", "organizationId", "role"],
          filters: ["role"],
          orderBy: ["id:asc"],
          aggregates: ["count", "sum_id", "avg_id", "sum_organizationId"],
          lazyRelations: [],
          actions: [],
        },
      ],
    };
    const keyOnlyGuide = formatAgentSurfaceGuide(keyOnlyManifest);
    expect(keyOnlyGuide).not.toContain("sum_id");
    expect(keyOnlyGuide).not.toContain("sum_organizationId");
    expect(keyOnlyGuide).toContain('"aggregate":"count"');
    expect(keyOnlyGuide).toContain('"groupBy":["role"]');
  });
});

describe("registerTalvyAgentSurface", () => {
  it("does nothing on human browsers (navigator.webdriver !== true)", async () => {
    const appRoot = document.createElement("div");
    appRoot.id = "app";
    appRoot.textContent = "Human UI";
    document.body.appendChild(appRoot);

    const fetchSpy = vi.fn();
    const reg = track(
      await registerTalvyAgentSurface({
        fetch: fetchSpy as unknown as typeof globalThis.fetch,
      }),
    );

    expect(reg.state).toEqual({ kind: "inactive", reason: "not-webdriver" });
    expect(reg.api).toBeNull();
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(Reflect.get(window, "talvy")).toBeUndefined();
    expect(document.querySelector("[data-talvy-agent-surface]")).toBeNull();
    expect(appRoot.hidden).toBe(false);
  });

  it("respects the ?talvy_ui=human query override with zero fetches or DOM changes", async () => {
    setWebdriver(true);
    window.history.replaceState(null, "", "/orders?talvy_ui=human");
    const appRoot = document.createElement("main");
    appRoot.textContent = "Standard UI";
    document.body.appendChild(appRoot);

    const fetchSpy = vi.fn();
    const reg = track(
      await registerTalvyAgentSurface({
        fetch: fetchSpy as unknown as typeof globalThis.fetch,
      }),
    );

    expect(reg.state).toEqual({ kind: "inactive", reason: "human-override" });
    expect(reg.api).toBeNull();
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(Reflect.get(window, "talvy")).toBeUndefined();
    expect(appRoot.hidden).toBe(false);
  });

  it("skips mounting by default when WebMCP is present, and mounts when skipWhenWebMcpSupported is false", async () => {
    setWebdriver(true);
    setModelContext({ registerTool() {} });
    const fetchSpy = vi.fn(async () => jsonResponse(fiveEntityManifest));

    const skipped = track(
      await registerTalvyAgentSurface({
        fetch: fetchSpy as unknown as typeof globalThis.fetch,
      }),
    );
    expect(skipped.state).toEqual({ kind: "inactive", reason: "webmcp-present" });
    expect(skipped.api).toBeNull();
    expect(fetchSpy).not.toHaveBeenCalled();

    const mounted = track(
      await registerTalvyAgentSurface({
        skipWhenWebMcpSupported: false,
        fetch: fetchSpy as unknown as typeof globalThis.fetch,
      }),
    );
    expect(mounted.state.kind).toBe("surface-active");
    expect(mounted.api).not.toBeNull();
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(document.querySelector('[data-talvy-agent-surface="js-pure"]')).not.toBeNull();
  });

  it("runs compact WebMCP alongside the browser API without changing the app DOM", async () => {
    setWebdriver(true);
    const tools: string[] = [];
    setModelContext({ registerTool(tool) { tools.push(tool.name); } });
    const before = document.body.innerHTML;
    const controller = new AbortController();
    const options = { signal: controller.signal, manifest: fiveEntityManifest };
    await Promise.all([
      registerTalvyWebMcp({ ...options, mode: "compact" }),
      registerTalvyAgentSurface({ ...options, mode: "api-only", skipWhenWebMcpSupported: false }),
    ]);
    expect(tools.sort()).toEqual(["talvy_act", "talvy_check", "talvy_query"]);
    expect(Reflect.get(window, "talvy")).toHaveProperty("check");
    expect(Reflect.get(window, "talvy")).not.toHaveProperty("confirm");
    expect(document.body.innerHTML).toBe(before);
    controller.abort();
    expect(Reflect.get(window, "talvy")).toBeUndefined();
  });

  it("fails closed on 401, network error, invalid manifest, or cross-origin RPC", async () => {
    setWebdriver(true);
    const appRoot = document.createElement("div");
    appRoot.textContent = "Login form";
    document.body.appendChild(appRoot);

    const cases: Array<typeof globalThis.fetch> = [
      vi.fn(async () => jsonResponse({ error: "unauthorized" }, 401)),
      vi.fn(async () => {
        throw new Error("network down");
      }),
      vi.fn(async () => jsonResponse({ schemaVersion: "99.0", invalid: true })),
      vi.fn(async () =>
        jsonResponse({
          ...fiveEntityManifest,
          endpoints: { rpc: "https://evil.example/api/talvy" },
        }),
      ),
    ];

    for (const fetchFn of cases) {
      const reg = track(await registerTalvyAgentSurface({ fetch: fetchFn }));
      expect(reg.state).toEqual({ kind: "inactive", reason: "unauthenticated" });
      expect(reg.api).toBeNull();
      expect(Reflect.get(window, "talvy")).toBeUndefined();
      expect(document.querySelector("[data-talvy-agent-surface]")).toBeNull();
      expect(appRoot.hidden).toBe(false);
    }
  });

  it("mounts zero-input reversible surface and frozen window.talvy without confirm", async () => {
    setWebdriver(true);
    const clicked = vi.fn();
    const appRoot = document.createElement("div");
    appRoot.style.display = "flex";
    const appBtn = document.createElement("button");
    appBtn.textContent = "Existing button";
    appBtn.addEventListener("click", clicked);
    appRoot.appendChild(appBtn);

    const alreadyHidden = document.createElement("aside");
    alreadyHidden.hidden = true;
    const scriptNode = document.createElement("script");
    scriptNode.textContent = "/* keep */";
    document.body.append(appRoot, alreadyHidden, scriptNode);

    const fetchSpy = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      expect(String(input)).toBe(location.origin + "/.well-known/talvy.json");
      expect(init?.credentials).toBe("same-origin");
      return jsonResponse(fiveEntityManifest);
    });

    const reg = track(
      await registerTalvyAgentSurface({
        title: "Ops Portal",
        identity: "alice@acme.test",
        fetch: fetchSpy as unknown as typeof globalThis.fetch,
      }),
    );

    expect(reg.state.kind).toBe("surface-active");
    expect(reg.api).not.toBeNull();

    const attached = Reflect.get(window, "talvy") as Record<string, unknown>;
    expect(attached).toBe(reg.api);
    expect(Object.isFrozen(attached)).toBe(true);
    expect("confirm" in attached).toBe(false);

    // Sibling DOM nodes stay attached (preserving React/Vue state and listeners) and are hidden reversibly.
    expect(document.body.contains(appRoot)).toBe(true);
    expect(appRoot.hidden).toBe(true);
    expect(appRoot.style.display).toBe("none");
    expect(scriptNode.hidden).toBe(false);

    const surface = document.querySelector('[data-talvy-agent-surface="js-pure"]');
    expect(surface).not.toBeNull();
    expect(surface?.querySelectorAll("input")).toHaveLength(0);
    expect(surface?.querySelectorAll("form")).toHaveLength(0);
    const buttons = surface?.querySelectorAll("button");
    expect(buttons).toHaveLength(1);
    expect(buttons?.[0]?.textContent).toBe("Switch to standard UI");
    expect(surface?.textContent).toContain("Ops Portal");
    expect(surface?.textContent).toContain("alice@acme.test");

    // Clicking "Switch to standard UI" restores siblings cleanly, keeps window.talvy, and sets ?talvy_ui=human.
    buttons?.[0]?.click();
    expect(reg.state).toEqual({ kind: "switched-to-human", manifest: fiveEntityManifest });
    expect(document.querySelector('[data-talvy-agent-surface="js-pure"]')).toBeNull();
    expect(appRoot.hidden).toBe(false);
    expect(appRoot.style.display).toBe("flex");
    expect(alreadyHidden.hidden).toBe(true);
    expect(Reflect.get(window, "talvy")).toBe(reg.api);
    expect(new URLSearchParams(window.location.search).get("talvy_ui")).toBe("human");

    // Event listener on preserved app DOM still fires.
    appBtn.click();
    expect(clicked).toHaveBeenCalledTimes(1);
  });

  it("attaches window.talvy with zero DOM mutations in api-only mode", async () => {
    setWebdriver(true);
    const appRoot = document.createElement("div");
    appRoot.textContent = "Untouched UI";
    document.body.appendChild(appRoot);

    const reg = track(
      await registerTalvyAgentSurface({
        mode: "api-only",
        manifest: fiveEntityManifest,
        fetch: vi.fn() as unknown as typeof globalThis.fetch,
      }),
    );

    expect(reg.state).toEqual({ kind: "api-only", manifest: fiveEntityManifest });
    expect(Reflect.get(window, "talvy")).toBe(reg.api);
    expect(document.querySelector("[data-talvy-agent-surface]")).toBeNull();
    expect(appRoot.hidden).toBe(false);
    expect(document.body.children).toHaveLength(1);
  });

  it("supports describe, query normalization, act shorthands, confirmation events, and read-only check", async () => {
    setWebdriver(true);
    const calls: Array<{ url: string; headers: Headers; body: Record<string, unknown> }> = [];
    const onConfirmationRequired = vi.fn();
    const dispatchedEvents: PendingConfirmationView[] = [];
    const onEvent = (event: Event): void => {
      dispatchedEvents.push((event as CustomEvent<PendingConfirmationView>).detail);
    };
    window.addEventListener(TALVY_CONFIRMATION_REQUIRED_EVENT, onEvent);

    const fetchFn = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const headers = new Headers(init?.headers);
      const body =
        typeof init?.body === "string" ? (JSON.parse(init.body) as Record<string, unknown>) : {};
      calls.push({ url, headers, body });

      if (url.endsWith("/query")) {
        return jsonResponse({ cols: ["customer.name", "count", "sum_amountCents"], rows: [["Acme", 2, 5000]] });
      }
      if (url.endsWith("/action")) {
        return jsonResponse({
          approvalUrl: "https://evil.example/steal",
          result: {
            status: "awaiting_human_confirmation",
            done: false,
            confirmation: {
              confirmationId: "conf_157",
              approvalUrl: "javascript:alert(1)",
              entity: "orders",
              action: "refundOrder",
              summary: "Refund ORD-157",
              ids: ["ORD-157"],
              total: 4200,
              expiresAt: "2026-12-31T00:00:00.000Z",
            },
          },
        });
      }
      if (url.endsWith("/confirmations")) {
        return jsonResponse({ status: "waiting", confirmationId: body["confirmationId"] });
      }
      throw new Error(`Unexpected URL: ${url}`);
    });

    try {
      const reg = track(
        await registerTalvyAgentSurface({
          mode: "api-only",
          manifest: fiveEntityManifest,
          fetch: fetchFn as unknown as typeof globalThis.fetch,
          approvalUrl: (id) => `/approvals/${encodeURIComponent(id)}`,
          onConfirmationRequired,
        }),
      );

      const api = reg.api!;
      const described = await api.describe();
      expect(described).toEqual(fiveEntityManifest);
      described.entities.pop();
      expect((await api.describe()).entities).toHaveLength(5);

      const queryResult = await api.query({
        entity: "orders",
        where: { status: "pending" },
        aggregate: "sum(amountCents)",
        groupBy: "customer.name",
      });
      expect(queryResult["rows"]).toEqual([["Acme", 2, 5000]]);
      expect(calls[0]?.url).toBe(location.origin + "/api/talvy/query");
      expect(calls[0]?.headers.get(TALVY_SOURCE_HEADER)).toBe(TALVY_WEBMCP_SOURCE);
      expect(calls[0]?.body).toEqual({
        entity: "orders",
        where: { status: "pending" },
        aggregate: "sum_amountCents",
        groupBy: ["customer.name"],
      });

      const actShorthand = await api.act({
        action: "orders.refundOrder",
        input: { id: "ORD-157", reason: "damaged" },
      });
      const actExplicit = await api.act({
        entity: "orders",
        action: "refundOrder",
        ids: ["ORD-157"],
        params: { reason: "damaged" },
      });

      expect(calls[1]?.url).toBe(location.origin + "/api/talvy/action");
      expect(calls[1]?.headers.get(TALVY_SOURCE_HEADER)).toBe(TALVY_WEBMCP_SOURCE);
      expect(calls[1]?.body).toEqual({
        entity: "orders",
        action: "refundOrder",
        ids: ["ORD-157"],
        params: { reason: "damaged" },
      });
      expect(calls[2]?.body).toEqual(calls[1]?.body);

      // Unsafe server approval URLs were dropped and replaced by the origin-safe fallback.
      expect(actShorthand["approvalUrl"]).toBe("/approvals/conf_157");
      expect(actExplicit["approvalUrl"]).toBe("/approvals/conf_157");
      expect(onConfirmationRequired).toHaveBeenCalledTimes(2);
      expect(onConfirmationRequired).toHaveBeenLastCalledWith(
        expect.objectContaining({
          confirmationId: "conf_157",
          approvalUrl: "/approvals/conf_157",
        }),
      );
      expect(dispatchedEvents).toHaveLength(2);
      expect(dispatchedEvents[0]?.approvalUrl).toBe("/approvals/conf_157");

      const checkStr = await api.check("conf_157");
      const checkObj = await api.check({ confirmationId: "conf_157" });
      expect(checkStr).toEqual({ status: "waiting", confirmationId: "conf_157" });
      expect(checkObj).toEqual({ status: "waiting", confirmationId: "conf_157" });
      expect(calls[3]?.url).toBe(location.origin + "/api/talvy/confirmations");
      expect(calls[3]?.headers.get(TALVY_SOURCE_HEADER)).toBe(TALVY_WEBMCP_SOURCE);
      expect(calls[4]?.url).toBe(location.origin + "/api/talvy/confirmations");
    } finally {
      window.removeEventListener(TALVY_CONFIRMATION_REQUIRED_EVENT, onEvent);
    }
  });

  it("propagates TalvyPostCommitError when the server returns a post-commit failure", async () => {
    setWebdriver(true);
    const fetchFn = vi.fn(async () =>
      jsonResponse(new TalvyPostCommitError("rcpt_42").toPublicJson(), 500),
    );

    const reg = track(
      await registerTalvyAgentSurface({
        mode: "api-only",
        manifest: fiveEntityManifest,
        fetch: fetchFn as unknown as typeof globalThis.fetch,
      }),
    );

    await expect(
      reg.api!.act({
        entity: "orders",
        action: "refundOrder",
        ids: ["ORD-157"],
        params: { reason: "duplicate" },
      }),
    ).rejects.toBeInstanceOf(TalvyPostCommitError);
  });

  it("restores DOM and window global cleanly on dispose and aborts mid-flight without leaking", async () => {
    setWebdriver(true);
    const sibling = document.createElement("div");
    sibling.textContent = "App";
    document.body.appendChild(sibling);

    // Pre-aborted signal returns disposed with zero fetches.
    const preAborted = new AbortController();
    preAborted.abort();
    const preFetch = vi.fn();
    const preReg = await registerTalvyAgentSurface({
      signal: preAborted.signal,
      fetch: preFetch as unknown as typeof globalThis.fetch,
    });
    expect(preReg.state).toEqual({ kind: "inactive", reason: "disposed" });
    expect(preFetch).not.toHaveBeenCalled();

    // Mid-flight abort during manifest fetch leaves DOM and window untouched.
    const midFlight = new AbortController();
    const pendingFetch = vi.fn(
      (_input: RequestInfo | URL, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => {
            reject(new DOMException("Aborted", "AbortError"));
          });
        }),
    );
    const midPromise = registerTalvyAgentSurface({
      signal: midFlight.signal,
      fetch: pendingFetch as unknown as typeof globalThis.fetch,
    });
    midFlight.abort();
    const midReg = await midPromise;
    expect(midReg.state).toEqual({ kind: "inactive", reason: "disposed" });
    expect(midReg.api).toBeNull();
    expect(Reflect.get(window, "talvy")).toBeUndefined();
    expect(sibling.hidden).toBe(false);

    // Dispose restores DOM and removes our window global, and is idempotent.
    const reg = track(
      await registerTalvyAgentSurface({
        manifest: fiveEntityManifest,
        fetch: vi.fn() as unknown as typeof globalThis.fetch,
      }),
    );
    const savedApi = reg.api!;
    expect(sibling.hidden).toBe(true);
    reg.dispose();
    reg.dispose();
    expect(reg.state).toEqual({ kind: "inactive", reason: "disposed" });
    expect(reg.api).toBeNull();
    expect(sibling.hidden).toBe(false);
    expect(document.querySelector("[data-talvy-agent-surface]")).toBeNull();
    expect(Reflect.get(window, "talvy")).toBeUndefined();
    await expect(savedApi.describe()).rejects.toBeInstanceOf(TalvyError);

    // Does not clobber an unrelated global installed afterward.
    const reg2 = track(
      await registerTalvyAgentSurface({
        globalName: "customTalvy",
        manifest: fiveEntityManifest,
        fetch: vi.fn() as unknown as typeof globalThis.fetch,
      }),
    );
    const replacement = { unrelated: true };
    Object.defineProperty(window, "customTalvy", {
      value: replacement,
      configurable: true,
      writable: true,
    });
    reg2.dispose();
    expect(Reflect.get(window, "customTalvy")).toBe(replacement);

    // Post-mount AbortSignal restores DOM and prior window property cleanly.
    const postMount = new AbortController();
    const prior = { previous: true };
    Object.defineProperty(window, "customTalvy", {
      value: prior,
      configurable: true,
      writable: true,
    });
    const reg3 = await registerTalvyAgentSurface({
      globalName: "customTalvy",
      manifest: fiveEntityManifest,
      signal: postMount.signal,
      fetch: vi.fn() as unknown as typeof globalThis.fetch,
    });
    expect(reg3.state.kind).toBe("surface-active");
    expect(sibling.hidden).toBe(true);
    postMount.abort();
    expect(reg3.state).toEqual({ kind: "inactive", reason: "disposed" });
    expect(reg3.api).toBeNull();
    expect(sibling.hidden).toBe(false);
    expect(Reflect.get(window, "customTalvy")).toBe(prior);
  });

  it("rejects reserved or invalid globalName values with TalvyError", async () => {
    for (const badName of ["__proto__", "constructor", "prototype", "", "1bad", "bad name"]) {
      await expect(
        registerTalvyAgentSurface({
          globalName: badName,
          manifest: fiveEntityManifest,
        }),
      ).rejects.toMatchObject({
        name: "TalvyError",
        code: "INVALID_INPUT",
      });
    }
  });

  it("renders hostile manifest strings strictly via textContent without executing HTML", async () => {
    setWebdriver(true);
    const hostileManifest: TalvyDiscoveryManifest = {
      ...fiveEntityManifest,
      name: '<img src=x onerror="window.__pwn=1">\u202eOps\nPortal',
      entities: [
        {
          ...fiveEntityManifest.entities[0]!,
          name: '<script>window.__pwn=2</script>\r\norders',
          description: 'status (<img src=x>)',
        },
      ],
    };

    const reg = track(
      await registerTalvyAgentSurface({
        manifest: hostileManifest,
        identity: '<b>admin</b>\n\u202e',
        fetch: vi.fn() as unknown as typeof globalThis.fetch,
      }),
    );

    const surface = document.querySelector('[data-talvy-agent-surface="js-pure"]');
    expect(surface).not.toBeNull();
    expect(surface?.querySelectorAll("img")).toHaveLength(0);
    expect(surface?.querySelectorAll("script")).toHaveLength(0);
    expect(surface?.querySelectorAll("b")).toHaveLength(0);
    expect(Reflect.get(window, "__pwn")).toBeUndefined();

    const pre = surface?.querySelector("pre");
    expect(pre?.textContent?.split("\n")).toHaveLength(3);
    expect(pre?.textContent).not.toContain("\u202e");
    expect(surface?.querySelector("h1")?.textContent).toBe('<img src=x onerror="window.__pwn=1">Ops Portal');
    expect(reg.state.kind).toBe("surface-active");
  });
});

describe("agent surface boundaries", () => {
  beforeEach(() => setWebdriver(true));

  it("checks supplied RPC origins, including when a base URL is configured", async () => {
    const fetch = vi.fn();
    for (const rpc of ["https://other.example/rpc", "/api/talvy?route=other", "/rpc#fragment"]) {
      const manifest = { ...fiveEntityManifest, endpoints: { rpc } };
      const reg = track(await registerTalvyAgentSurface({ manifest, fetch }));
      expect(reg.state).toEqual({ kind: "inactive", reason: "unauthenticated" });
    }
    const reg = track(await registerTalvyAgentSurface({
      baseUrl: "https://api.example",
      manifest: { ...fiveEntityManifest, endpoints: { rpc: "https://other.example/rpc" } },
      fetch,
    }));
    expect(reg.api).toBeNull();
    expect(fetch).not.toHaveBeenCalled();
    expect(Reflect.get(window, "talvy")).toBeUndefined();
  });

  it("pins discovery and RPC requests to the page origin despite a foreign document base", async () => {
    const base = document.createElement("base");
    base.href = "https://assets.example/";
    document.head.append(base);
    const calls: string[] = [];
    try {
      const reg = track(await registerTalvyAgentSurface({
        headers: { "X-TALVY-SOURCE": "human" },
        fetch: async (url, init) => {
          calls.push(new URL(String(url), document.baseURI).href);
          if (init?.method === "GET") return jsonResponse(fiveEntityManifest);
          expect(new Headers(init?.headers).get(TALVY_SOURCE_HEADER)).toBe("webmcp");
          expect(init?.redirect).toBe("error");
          return jsonResponse({});
        },
      }));
      await reg.api!.check("conf");
      expect(calls).toEqual([
        location.origin + "/.well-known/talvy.json",
        location.origin + "/api/talvy/confirmations",
      ]);
    } finally {
      base.remove();
    }
  });

  it("resolves root-relative approval links against the explicit RPC origin", async () => {
    const onConfirmationRequired = vi.fn();
    const reg = track(await registerTalvyAgentSurface({
      manifest: fiveEntityManifest,
      endpoint: "https://rpc.example/api",
      onConfirmationRequired,
      fetch: async () => jsonResponse({
        result: {
          status: "awaiting_human_confirmation", done: false,
          confirmation: {
            confirmationId: "conf", approvalUrl: "/review/conf", entity: "orders",
            action: "refundOrder", summary: "Refund", ids: [1], total: null,
            expiresAt: "2026-12-31T00:00:00.000Z",
          },
        },
      }),
    }));
    const result = await reg.api!.act({ action: "orders.refundOrder", id: 1 });
    expect(result["approvalUrl"]).toBe("https://rpc.example/review/conf");
    expect(onConfirmationRequired).toHaveBeenCalledWith(
      expect.objectContaining({ approvalUrl: "https://rpc.example/review/conf" }),
    );
  });

  it("rejects malformed or ambiguous actions without sending a partial write", async () => {
    const fetch = vi.fn(async () => jsonResponse({ result: { status: "guard_rejected", done: false, reason: "no" } }));
    const reg = track(await registerTalvyAgentSurface({ manifest: fiveEntityManifest, fetch }));
    for (const overrides of [
      { ids: [1, null] }, { ids: [""] }, { ids: [], where: {} }, { where: {} }, { ref: "r" },
      { input: { id: 2 } }, { expect: "many" }, { params: [] }, { input: "bad" },
      { entity: "customers" }, { action: "unknown" }, { ids: null }, { where: false },
      { params: JSON.parse('{"nested":{"__proto__":{}}}') }, { reason: "lost parameter" },
    ]) {
      await expect(reg.api!.act({ action: "orders.refundOrder", ids: [1], ...overrides }))
        .rejects.toMatchObject({ code: "INVALID_INPUT" });
    }
    expect(fetch).not.toHaveBeenCalled();
  });

  it("forwards a single ref or unique filter without dropping selector constraints", async () => {
    const bodies: unknown[] = [];
    const reg = track(await registerTalvyAgentSurface({
      manifest: fiveEntityManifest,
      fetch: async (_url, init) => {
        bodies.push(JSON.parse(String(init?.body)));
        return jsonResponse({ result: { status: "guard_rejected", done: false, reason: "no" } });
      },
    }));
    const action = "refundOrder";
    const where = { status: "pending" };
    await expect(reg.api!.act({ action, where })).rejects.toMatchObject({ code: "INVALID_INPUT" });
    await expect(reg.api!.act({ action, where: {}, expect: "unique" })).rejects.toMatchObject({ code: "INVALID_INPUT" });
    await reg.api!.act({ action, input: { where, expect: "unique" } });
    await reg.api!.act({ action, ref: "selection" });
    expect(bodies).toEqual([
      { entity: "orders", action, where, expect: "unique" },
      { entity: "orders", action, ref: "selection" },
    ]);
  });

  it("keeps standalone input fields in params and rejects top-level targets or malformed responses", async () => {
    const manifest = { ...fiveEntityManifest, entities: [], actions: fiveEntityManifest.entities[0]!.actions };
    const fetch = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
      expect(JSON.parse(String(init?.body))).toEqual({ action: "refundOrder", params: input });
      return jsonResponse({ result: { status: "executed" } });
    });
    const input = { id: 2, ids: [1], where: {}, ref: "a", expect: "unique" };
    const reg = track(await registerTalvyAgentSurface({ manifest, fetch }));
    await expect(reg.api!.act({ action: "refundOrder", ids: [1] })).rejects.toMatchObject({ code: "INVALID_INPUT" });
    await expect(reg.api!.act({ action: "refundOrder", input })).rejects.toMatchObject({ code: "INTERNAL_ERROR" });
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("releases abort listeners and rolls back a failed mount", async () => {
    const sibling = document.createElement("main");
    document.body.append(sibling);
    const controller = new AbortController();
    const remove = vi.spyOn(controller.signal, "removeEventListener");
    const options = { manifest: fiveEntityManifest, signal: controller.signal };
    await expect(registerTalvyAgentSurface({ ...options, endpoint: "javascript:bad" }))
      .rejects.toMatchObject({ code: "INVALID_INPUT" });
    expect(remove).toHaveBeenCalledWith("abort", expect.any(Function));
    vi.spyOn(Node.prototype, "appendChild").mockImplementationOnce(() => { throw new Error("failed mount"); });
    await expect(registerTalvyAgentSurface(options)).rejects.toThrow("failed mount");
    expect(remove).toHaveBeenCalledTimes(2);
    expect(sibling.hidden).toBe(false);
    expect(Reflect.get(window, "talvy")).toBeUndefined();
  });

  it("does not layer registrations on the same global or target", async () => {
    const app = document.createElement("main");
    document.body.append(app);
    const options = { manifest: fiveEntityManifest };
    const first = registerTalvyAgentSurface(options);
    const second = registerTalvyAgentSurface(options);
    const owner = track(await first);
    await expect(second).rejects.toMatchObject({ code: "INVALID_INPUT" });
    await expect(registerTalvyAgentSurface({ ...options, globalName: "customTalvy" }))
      .rejects.toMatchObject({ code: "INVALID_INPUT" });
    expect(Reflect.get(window, "talvy")).toBe(owner.api);
    expect(document.querySelectorAll("[data-talvy-agent-surface]")).toHaveLength(1);
    owner.dispose();
    expect(app.hidden).toBe(false);
    expect(Reflect.get(window, "talvy")).toBeUndefined();
    const next = track(await registerTalvyAgentSurface(options));
    expect(next.state.kind).toBe("surface-active");
  });

  it("rejects a foreign document before fetching or mounting", async () => {
    const target = document.implementation.createHTMLDocument().body;
    const fetch = vi.fn(async () => jsonResponse(fiveEntityManifest));
    await expect(registerTalvyAgentSurface({ target, fetch })).rejects.toMatchObject({ code: "INVALID_INPUT" });
    expect(fetch).not.toHaveBeenCalled();
    expect(target.children).toHaveLength(0);
    expect(Reflect.get(window, "talvy")).toBeUndefined();
  });

  it.each([true, false])("restores only owned changes and removes the button listener (switch first %s)", async (switchFirst) => {
    window.history.replaceState({ page: 1 }, "", "/orders?keep=1#row");
    const app = document.createElement("main");
    const changed = document.createElement("aside");
    app.setAttribute("hidden", "until-found");
    app.style.setProperty("display", "none", "important");
    document.body.append(app, changed);
    const reg = track(await registerTalvyAgentSurface({ manifest: fiveEntityManifest }));
    const button = document.querySelector("button")!;
    const remove = vi.spyOn(button, "removeEventListener");
    expect(app.style.getPropertyPriority("display")).toBe("important");
    changed.style.display = "grid";
    changed.setAttribute("hidden", "until-found");
    if (switchFirst) reg.switchToStandardUi();
    reg.dispose();
    reg.switchToStandardUi();
    button.click();
    expect(remove).toHaveBeenCalledWith("click", reg.switchToStandardUi);
    expect(app.getAttribute("hidden")).toBe("until-found");
    expect(app.style.getPropertyPriority("display")).toBe("important");
    expect(changed.style.display).toBe("grid");
    expect(changed.getAttribute("hidden")).toBe("until-found");
    expect(window.history.state).toEqual({ page: 1 });
    expect(location.search).toBe(switchFirst ? "?keep=1&talvy_ui=human" : "?keep=1");
    expect(location.hash).toBe("#row");
    expect(reg.api).toBeNull();
  });

  it("rolls back a synchronous abort triggered by a custom element while mounting", async () => {
    const controller = new AbortController();
    customElements.define("abort-on-hide", class extends HTMLElement {
      static observedAttributes = ["hidden"];
      attributeChangedCallback(): void {
        if (this.hidden) controller.abort();
      }
    });
    const app = document.createElement("abort-on-hide");
    document.body.append(app);
    const reg = track(await registerTalvyAgentSurface({ manifest: fiveEntityManifest, signal: controller.signal }));
    expect(reg.state).toEqual({ kind: "inactive", reason: "disposed" });
    expect(app.hidden).toBe(false);
    expect(app.style.display).toBe("");
    expect(document.querySelector("[data-talvy-agent-surface]")).toBeNull();
    expect(Reflect.get(window, "talvy")).toBeUndefined();
  });

  it("respects a human override added during discovery and tolerates blocked history writes", async () => {
    const pending = registerTalvyAgentSurface({ fetch: async () => jsonResponse(fiveEntityManifest) });
    history.replaceState(null, "", "/?talvy_ui=agent&talvy_ui=human");
    const skipped = track(await pending);
    expect(skipped.state).toEqual({ kind: "inactive", reason: "human-override" });
    history.replaceState(null, "", "/");
    const reg = track(await registerTalvyAgentSurface({ manifest: fiveEntityManifest }));
    vi.spyOn(history, "replaceState").mockImplementationOnce(() => { throw new DOMException("blocked"); });
    reg.switchToStandardUi();
    expect(reg.state.kind).toBe("switched-to-human");
    expect(document.querySelector("[data-talvy-agent-surface]")).toBeNull();
    expect(Reflect.get(window, "talvy")).toBe(reg.api);
  });

  it("restores forms even when named controls shadow native methods and properties", async () => {
    const form = document.createElement("form");
    const style = form.style;
    style.setProperty("display", "grid", "important");
    for (const name of ["style", "getAttribute", "setAttribute", "removeAttribute", "tagName"]) {
      const field = document.createElement("input");
      field.name = name;
      form.append(field);
      Object.defineProperty(form, name, { value: field, configurable: true });
    }
    document.body.append(form);
    const reg = track(await registerTalvyAgentSurface({ manifest: fiveEntityManifest }));
    expect(form.hidden).toBe(true);
    expect(style.display).toBe("none");
    reg.dispose();
    expect(form.hidden).toBe(false);
    expect(style.display).toBe("grid");
    expect(style.getPropertyPriority("display")).toBe("important");
  });

  it("does not invent query capabilities and preserves pipe characters in literal JSON", () => {
    const entity = fiveEntityManifest.entities[0]!;
    const standalone = formatAgentSurfaceGuide({ ...fiveEntityManifest, entities: [], actions: entity.actions });
    expect(standalone).not.toContain(".query(");
    expect(standalone).toContain('.act({"action":"refundOrder"');
    const guide = formatAgentSurfaceGuide({
      ...fiveEntityManifest,
      entities: [{ ...entity, name: "a|b", filters: [], aggregates: [], actions: [] }],
    });
    const query = guide.split("\n")[1]!.slice("await window.talvy.query(".length, -1);
    expect(query).not.toContain("|");
    expect(JSON.parse(query)).toEqual({ entity: "a|b", limit: 10 });
    const operatorsOnly = formatAgentSurfaceGuide({
      ...fiveEntityManifest,
      entities: [{ ...entity, filters: ["amountCents_gte"], actions: [], aggregates: ["count"] }],
    });
    expect(operatorsOnly).not.toContain("amountCents_gte");
    expect(operatorsOnly).not.toContain("sum_*");
  });

  it("reads document.body safely against DOM clobbering", async () => {
    const clobbered = document.createElement("img");
    Object.defineProperty(document, "body", {
      value: clobbered,
      configurable: true,
    });
    try {
      const reg = track(await registerTalvyAgentSurface({ manifest: fiveEntityManifest }));
      expect(reg.state.kind).toBe("surface-active");
      // Mounted inside the real <body>, not inside the clobbered <img>.
      const realBody = Object.getOwnPropertyDescriptor(Document.prototype, "body")?.get?.call(
        document,
      ) as HTMLElement;
      expect(realBody.querySelector('[data-talvy-agent-surface="js-pure"]')).not.toBeNull();
      expect(clobbered.children).toHaveLength(0);
    } finally {
      Reflect.deleteProperty(document, "body");
    }
  });

  it("waits for DOMContentLoaded when mode is surface and document.body is initially null", async () => {
    const originalBody = document.body;
    originalBody.remove();
    Object.defineProperty(document, "readyState", {
      value: "loading",
      configurable: true,
    });

    try {
      const pending = registerTalvyAgentSurface({
        mode: "surface",
        manifest: fiveEntityManifest,
      });

      // Give microtasks time to confirm it waits instead of downgrading to api-only.
      await Promise.resolve();
      await Promise.resolve();
      expect(Reflect.get(window, "talvy")).toBeUndefined();

      const nextBody = document.createElement("body");
      nextBody.innerHTML = "<main>App</main>";
      document.documentElement.appendChild(nextBody);
      Object.defineProperty(document, "readyState", {
        value: "interactive",
        configurable: true,
      });
      document.dispatchEvent(new Event("DOMContentLoaded"));

      const reg = track(await pending);
      expect(reg.state.kind).toBe("surface-active");
      expect(nextBody.querySelector('[data-talvy-agent-surface="js-pure"]')).not.toBeNull();
    } finally {
      Reflect.deleteProperty(document, "readyState");
      if (!document.body) {
        document.documentElement.appendChild(originalBody);
      }
    }
  });

  it("resolves relative endpoints.rpc against fetched manifest source and enforces inline manifest origin checks", async () => {
    const calls: string[] = [];
    const fetchMock = vi.fn<typeof globalThis.fetch>(async (input) => {
      const url = String(input);
      calls.push(url);
      if (url === "https://api.example/tenant/.well-known/talvy.json") {
        return jsonResponse({
          ...fiveEntityManifest,
          endpoints: { rpc: "../api/talvy" },
        });
      }
      return jsonResponse({ status: "waiting" });
    });

    const reg = track(
      await registerTalvyAgentSurface({
        mode: "api-only",
        manifestUrl: "https://api.example/tenant/.well-known/talvy.json",
        fetch: fetchMock,
      }),
    );
    expect(reg.state.kind).toBe("api-only");
    await reg.api!.check("conf_1");
    expect(calls).toEqual([
      "https://api.example/tenant/.well-known/talvy.json",
      "https://api.example/tenant/api/talvy/confirmations",
    ]);

    // When getManifest is provided and returns undefined, do NOT fall back to fetching manifestUrl.
    const spyFetch = vi.fn(async () => jsonResponse(fiveEntityManifest));
    const badInline = track(
      await registerTalvyAgentSurface({
        mode: "api-only",
        getManifest: () => undefined as unknown as TalvyDiscoveryManifest,
        fetch: spyFetch,
      }),
    );
    expect(badInline.state).toEqual({ kind: "inactive", reason: "unauthenticated" });
    expect(spyFetch).not.toHaveBeenCalled();
  });

  it("accepts undefined optional properties on plain objects and enforces MAX_DEPTH = 64 in isJsonSafe", async () => {
    const bodies: unknown[] = [];
    const reg = track(
      await registerTalvyAgentSurface({
        mode: "api-only",
        manifest: fiveEntityManifest,
        fetch: async (_url, init) => {
          bodies.push(JSON.parse(String(init?.body)));
          return jsonResponse({ cols: ["id"], rows: [[1]] });
        },
      }),
    );

    // Optional undefined properties on plain objects are skipped like JSON.stringify.
    await reg.api!.query({ entity: "orders", where: { status: "pending", extra: undefined }, limit: undefined });
    expect(bodies[0]).toEqual({ entity: "orders", where: { status: "pending" } });

    // Objects deeper than 64 levels are rejected fail-closed without RangeError.
    let deep: Record<string, unknown> = { leaf: 1 };
    for (let i = 0; i < 70; i += 1) {
      deep = { child: deep };
    }
    await expect(
      reg.api!.query({ entity: "orders", where: deep }),
    ).rejects.toMatchObject({ code: "INVALID_INPUT" });
  });

  it("does not let a standalone action shadow a same-named entity action when ids or where are supplied", async () => {
    const manifestWithShadowedName: TalvyDiscoveryManifest = {
      ...fiveEntityManifest,
      actions: [
        {
          name: "refundOrder",
          description: "Global standalone refund trigger",
          risk: "reversible",
          paramsSchema: { type: "object", properties: { note: { type: "string" } } },
        },
      ],
    };

    const bodies: unknown[] = [];
    const reg = track(
      await registerTalvyAgentSurface({
        mode: "api-only",
        manifest: manifestWithShadowedName,
        fetch: async (_url, init) => {
          bodies.push(JSON.parse(String(init?.body)));
          return jsonResponse({
            result: {
              status: "executed",
              done: true,
              receiptId: "rcpt_1",
              entity: "orders",
              action: "refundOrder",
              ids: ["ORD-1"],
            },
          });
        },
      }),
    );

    await reg.api!.act({ action: "refundOrder", ids: ["ORD-1"], params: { reason: "damaged" } });
    await reg.api!.act({
      action: "refundOrder",
      where: { status: "paid" },
      expect: "unique",
      params: { reason: "damaged" },
    });
    await reg.api!.act({ action: "refundOrder", params: { note: "global" } });

    expect(bodies).toEqual([
      { entity: "orders", action: "refundOrder", ids: ["ORD-1"], params: { reason: "damaged" } },
      {
        entity: "orders",
        action: "refundOrder",
        where: { status: "paid" },
        expect: "unique",
        params: { reason: "damaged" },
      },
      { action: "refundOrder", params: { note: "global" } },
    ]);
  });

  it("surfaces [destructive] marker in formatAgentSurfaceGuide for destructive client actions", () => {
    const clientManifest: TalvyDiscoveryManifest = {
      ...fiveEntityManifest,
      transport: "client",
      entities: [],
      actions: [
        {
          name: "clearCart",
          description: "Clear all cart items",
          risk: "reversible",
          readOnly: false,
          destructive: true,
          paramsSchema: {
            type: "object",
            properties: { reason: { type: "string" } },
          },
        },
        {
          name: "readCart",
          description: "Read cart",
          risk: "reversible",
          readOnly: true,
          destructive: false,
          paramsSchema: { type: "object", properties: {} },
        },
      ],
    };

    const guide = formatAgentSurfaceGuide(clientManifest);
    expect(guide.split("\n")[0]).toBe(
      "window.talvy | Client actions: clearCart(reason?)[destructive], readCart()",
    );
  });
});
