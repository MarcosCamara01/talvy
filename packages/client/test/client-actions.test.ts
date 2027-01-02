// @vitest-environment jsdom
import {
  STANDALONE_ENTITY,
  STATIC_SITE_INDEX_VERSION,
  TalvyError,
  createStaticDiscoveryManifest,
  type StaticSiteIndex,
  type TalvyDiscoveryManifest,
} from "@talvy/core/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import {
  CLIENT_TALVY_RPC_PREFIX,
  STATIC_TALVY_RPC_PREFIX,
  createClientActionDiscoveryManifest,
  createClientActionRegistry,
  createClientActionsFetch,
  defineClientAction,
  formatAgentSurfaceGuide,
  getDefaultClientActionRegistry,
  registerClientAction,
  registerClientActions,
  registerStaticTalvyBrowser,
  registerTalvyWebMcp,
  type BrowserModelContext,
  type WebMcpToolDefinition,
} from "../src/index.js";

const ORIGIN = "https://client-actions.example";

const sampleIndex: StaticSiteIndex = {
  schemaVersion: STATIC_SITE_INDEX_VERSION,
  name: "Acme Static Docs",
  description: "Static docs paired with client actions",
  origin: ORIGIN,
  generatedAt: "2026-12-30T00:00:00.000Z",
  pages: [
    {
      id: "intro",
      url: "/docs/intro.html",
      markdownUrl: "/docs/intro.md",
      kind: "article",
      title: "Introduction",
      date: "2026-12-01",
      author: "Ada Lovelace",
      category: "guides",
      tags: ["getting-started"],
      wordCount: 350,
      readingTimeMin: 2,
      headings: ["Overview"],
      excerpt: "Introduction to Acme docs.",
      searchText: "Introduction Overview Introduction to Acme docs.",
    },
  ],
};

const sampleStaticManifest: TalvyDiscoveryManifest = createStaticDiscoveryManifest(sampleIndex, {
  origin: ORIGIN,
});

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function createStaticFetchMock() {
  return vi.fn<typeof globalThis.fetch>(async (input) => {
    const raw =
      typeof input === "string"
        ? input
        : input instanceof URL
          ? input.href
          : input.url;
    const url = new URL(raw, ORIGIN);
    if (url.pathname === "/.well-known/talvy.json") {
      return jsonResponse(sampleStaticManifest);
    }
    if (url.pathname === "/talvy/index.json") {
      return jsonResponse(sampleIndex);
    }
    if (url.pathname === "/docs/intro.md") {
      return new Response("# Introduction\n\nWelcome.", {
        status: 200,
        headers: { "Content-Type": "text/markdown" },
      });
    }
    return new Response("Not Found", { status: 404 });
  });
}

function setWebdriver(value: boolean): void {
  Object.defineProperty(navigator, "webdriver", {
    value,
    configurable: true,
  });
}

function setModelContext(
  context: BrowserModelContext | undefined,
  host: "document" | "navigator" = "document",
): void {
  Reflect.deleteProperty(document, "modelContext");
  Reflect.deleteProperty(navigator, "modelContext");
  if (context !== undefined) {
    Object.defineProperty(host === "document" ? document : navigator, "modelContext", {
      value: context,
      configurable: true,
    });
  }
}

function createMockModelContext() {
  const tools = new Map<string, WebMcpToolDefinition>();
  const context: BrowserModelContext = {
    registerTool(tool, options) {
      if (tools.has(tool.name)) {
        throw new DOMException("Duplicate tool", "InvalidStateError");
      }
      tools.set(tool.name, tool);
      options?.signal?.addEventListener("abort", () => {
        tools.delete(tool.name);
      });
    },
  };
  return { context, tools };
}

const disposables: Array<{ dispose(): void }> = [];

function track<T extends { dispose(): void }>(reg: T): T {
  disposables.push(reg);
  return reg;
}

beforeEach(() => {
  window.history.replaceState(null, "", "/");
  document.title = "Interactive Demo";
  document.body.innerHTML =
    '<main id="app"><h1>Human UI</h1><button id="btn">Click</button></main>';
  setWebdriver(false);
  setModelContext(undefined);
  Reflect.deleteProperty(window, "talvy");
  getDefaultClientActionRegistry().clear();
});

afterEach(() => {
  while (disposables.length > 0) {
    disposables.pop()?.dispose();
  }
  getDefaultClientActionRegistry().clear();
  setWebdriver(false);
  setModelContext(undefined);
  Reflect.deleteProperty(window, "talvy");
  document.body.replaceChildren();
  window.history.replaceState(null, "", "/");
  vi.restoreAllMocks();
});

describe("defineClientAction validation", () => {
  it("creates frozen definitions for readOnly, mutating, and destructive actions", () => {
    const readAction = defineClientAction({
      name: "getCartSummary",
      description: "Read the current cart summary",
      readOnly: true,
      inputSchema: z.object({}),
      execute: () => ({ count: 2 }),
    });
    expect(readAction.kind).toBe("talvy_client_action");
    expect(readAction.readOnly).toBe(true);
    expect(readAction.destructive).toBe(false);
    expect(Object.isFrozen(readAction)).toBe(true);
    expect(readAction.paramsSchema["additionalProperties"]).toBe(false);

    const mutateAction = defineClientAction({
      name: "setTheme",
      description: "Switch the active UI theme",
      inputSchema: z.object({ theme: z.enum(["light", "dark"]) }),
      execute: ({ theme }) => ({ theme }),
    });
    expect(mutateAction.readOnly).toBe(false);
    expect(mutateAction.destructive).toBe(false);

    const destructiveAction = defineClientAction({
      name: "clearCart",
      description: "Remove all items from the cart",
      destructive: true,
      inputSchema: z.object({ reason: z.string().optional() }),
      execute: () => ({ cleared: true }),
    });
    expect(destructiveAction.readOnly).toBe(false);
    expect(destructiveAction.destructive).toBe(true);
  });

  it("rejects readOnly: true combined with destructive: true", () => {
    expect(() =>
      // @ts-expect-error readOnly and destructive cannot both be true
      defineClientAction({
        name: "contradiction",
        description: "Invalid metadata combination",
        readOnly: true,
        destructive: true,
        inputSchema: z.object({}),
        execute: () => ({}),
      }),
    ).toThrow(TalvyError);

    expect(() =>
      defineClientAction({
        name: "contradiction",
        description: "Invalid metadata combination",
        readOnly: true,
        destructive: true,
        inputSchema: z.object({}),
        execute: () => ({}),
      } as never),
    ).toThrow('Client action cannot be both "readOnly" and "destructive"');
  });

  it("rejects invalid, empty, reserved, and forbidden action names", () => {
    const badNames = [
      "",
      "   ",
      " leadingSpace",
      "trailingSpace ",
      "1startsWithDigit",
      "has.dot",
      "has space",
      "a".repeat(129),
      "__proto__",
      "constructor",
      "prototype",
      "confirm",
      "talvy_query",
      "talvy_act",
      "talvy_check",
    ];
    for (const name of badNames) {
      expect(
        () =>
          defineClientAction({
            name,
            description: "Valid description",
            inputSchema: z.object({}),
            execute: () => ({}),
          }),
        `should reject name ${JSON.stringify(name)}`,
      ).toThrow(TalvyError);
    }
  });

  it("sanitizes description and rejects empty or control-only descriptions", () => {
    const action = defineClientAction({
      name: "cleanDesc",
      description: "  Hello\u202E \t World\r\nNext  ",
      inputSchema: z.object({}),
      execute: () => ({}),
    });
    expect(action.description).toBe("Hello World Next");

    expect(() =>
      defineClientAction({
        name: "emptyDesc",
        description: " \u202E\u0000\t\n ",
        inputSchema: z.object({}),
        execute: () => ({}),
      }),
    ).toThrow(TalvyError);
  });

  it("rejects non-object Zod schemas and reserved keys in shapes", () => {
    expect(() =>
      defineClientAction({
        name: "badSchema",
        description: "Not an object schema",
        inputSchema: z.string() as unknown as z.ZodObject<z.ZodRawShape>,
        execute: () => ({}),
      }),
    ).toThrow(TalvyError);

    expect(() =>
      defineClientAction({
        name: "reservedShape",
        description: "Has constructor key",
        inputSchema: z.object({ constructor: z.string() }),
        execute: () => ({}),
      }),
    ).toThrow(TalvyError);

    expect(() =>
      defineClientAction({
        name: "nestedReservedShape",
        description: "Has nested prototype key",
        inputSchema: z.object({
          nested: z.object({ prototype: z.string() }).optional(),
        }),
        execute: () => ({}),
      }),
    ).toThrow(TalvyError);
  });

  it("recursively strictifies nested Zod objects across wrappers", async () => {
    const action = defineClientAction({
      name: "updateConfig",
      description: "Update deeply nested config",
      inputSchema: z.object({
        profile: z.object({ name: z.string() }).optional(),
        tags: z.array(z.object({ key: z.string() })).default([]),
        mode: z
          .discriminatedUnion("kind", [
            z.object({ kind: z.literal("a"), val: z.number() }),
            z.object({ kind: z.literal("b"), flag: z.boolean() }),
          ])
          .nullable()
          .optional(),
      }),
      execute: (input) => input,
    });

    const registry = createClientActionRegistry([action]);

    await expect(
      registry.execute("updateConfig", {
        profile: { name: "Ada" },
        tags: [{ key: "v1" }],
        mode: { kind: "a", val: 42 },
      }),
    ).resolves.toEqual({
      profile: { name: "Ada" },
      tags: [{ key: "v1" }],
      mode: { kind: "a", val: 42 },
    });

    // Top-level unknown key rejected.
    await expect(
      registry.execute("updateConfig", { extra: 1 }),
    ).rejects.toMatchObject({ code: "INVALID_INPUT" });

    // Nested optional object unknown key rejected.
    await expect(
      registry.execute("updateConfig", { profile: { name: "Ada", extra: true } }),
    ).rejects.toMatchObject({ code: "INVALID_INPUT" });

    // Nested array item object unknown key rejected.
    await expect(
      registry.execute("updateConfig", { tags: [{ key: "v1", extra: "bad" }] }),
    ).rejects.toMatchObject({ code: "INVALID_INPUT" });

    // Nested discriminated union branch unknown key rejected.
    await expect(
      registry.execute("updateConfig", { mode: { kind: "a", val: 1, extra: 2 } }),
    ).rejects.toMatchObject({ code: "INVALID_INPUT" });
  });
});

describe("standalone registerClientAction and registerClientActions", () => {
  const setFilter = defineClientAction({
    name: "setFilter",
    description: "Filter visible rows by category",
    inputSchema: z.object({
      category: z.enum(["all", "docs", "api"]),
    }),
    execute: ({ category }) => ({ activeCategory: category }),
  });

  const getStatus = defineClientAction({
    name: "getStatus",
    description: "Read current application status",
    readOnly: true,
    inputSchema: z.object({}),
    execute: () => ({ ready: true }),
  });

  const resetAll = defineClientAction({
    name: "resetAll",
    description: "Clear all local filters and state",
    destructive: true,
    inputSchema: z.object({}),
    execute: () => ({ reset: true }),
  });

  it("has zero impact on normal human browsers (no DOM changes, no window.talvy, no fetches)", async () => {
    const initialHtml = document.body.innerHTML;
    const fetchSpy = vi.spyOn(globalThis, "fetch");

    const reg = track(await registerClientAction(setFilter));

    expect(reg.kind).toBe("inactive");
    if (reg.kind === "inactive") {
      expect(reg.reason).toBe("not-webdriver");
    }
    expect(reg.registeredActions).toEqual([]);
    expect(document.body.innerHTML).toBe(initialHtml);
    expect(Reflect.get(window, "talvy")).toBeUndefined();
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("respects ?talvy_ui=human override with zero DOM changes and no window.talvy", async () => {
    setWebdriver(true);
    window.history.replaceState(null, "", "/?talvy_ui=human");
    const initialHtml = document.body.innerHTML;

    const reg = track(await registerClientActions([setFilter, getStatus]));

    expect(reg.kind).toBe("inactive");
    if (reg.kind === "inactive") {
      expect(reg.reason).toBe("human-override");
    }
    expect(reg.registeredActions).toEqual([]);
    expect(document.body.innerHTML).toBe(initialHtml);
    expect(Reflect.get(window, "talvy")).toBeUndefined();
  });

  it("mounts window.talvy on automated browsers, composes multiple registrations live, and restores DOM on last dispose", async () => {
    setWebdriver(true);

    const r1 = track(await registerClientAction(setFilter, { name: "Filter Workbench" }));
    expect(r1.kind).toBe("agent-surface");
    if (r1.kind !== "agent-surface") {
      throw new Error("Expected agent-surface");
    }
    expect(r1.registeredActions).toEqual(["setFilter"]);

    const appEl = document.getElementById("app");
    expect(appEl?.hasAttribute("hidden")).toBe(true);
    const surface = document.querySelector('[data-talvy-agent-surface="js-pure"]');
    expect(surface).not.toBeNull();

    const pre = surface?.querySelector("pre");
    const lines1 = (pre?.textContent ?? "").split("\n");
    expect(lines1).toHaveLength(3);
    expect(lines1[0]).toBe("window.talvy | Client actions: setFilter(category)");
    expect(lines1[1]).toBe('await window.talvy.act({"action":"setFilter","params":{"category":"..."}})');
    expect(lines1[2]).toBe("await window.talvy.describe()");
    expect(pre?.textContent).not.toContain("check(id)");

    // Second registration composes into the exact same window.talvy surface without duplicate-global errors.
    const r2 = track(await registerClientAction(getStatus));
    expect(r2.kind).toBe("agent-surface");
    expect(r2.registeredActions).toEqual(["getStatus"]);
    expect(pre?.textContent).toContain("setFilter(category), getStatus()");

    const api = r1.registration.api!;
    expect(Reflect.get(window, "talvy")).toBe(api);

    // describe() returns transport: "client" manifest with readOnly/destructive/paramsSchema.
    const manifest = await api.describe();
    expect(manifest.transport).toBe("client");
    expect(manifest.name).toBe("Filter Workbench");
    expect(manifest.entities).toEqual([]);
    expect(manifest.actions).toHaveLength(2);
    expect(manifest.actions?.[0]).toMatchObject({
      name: "setFilter",
      risk: "reversible",
      readOnly: false,
      destructive: false,
    });
    expect(manifest.actions?.[1]).toMatchObject({
      name: "getStatus",
      risk: "reversible",
      readOnly: true,
      destructive: false,
    });

    // act() executes client actions and returns structured TalvyActionResponse.
    const res1 = await api.act({ action: "setFilter", params: { category: "docs" } });
    expect(res1["result"]).toMatchObject({
      status: "executed",
      done: true,
      entity: STANDALONE_ENTITY,
      action: "setFilter",
      ids: [],
      data: { activeCategory: "docs" },
    });

    const res2 = await api.act({ action: "getStatus" });
    expect(res2["result"]).toMatchObject({
      status: "executed",
      done: true,
      entity: STANDALONE_ENTITY,
      action: "getStatus",
      ids: [],
      data: { ready: true },
    });

    // Disposing r1 removes setFilter, updates the guide, and keeps window.talvy mounted for r2.
    r1.dispose();
    expect(pre?.textContent).toContain("Client actions: getStatus()");
    expect(pre?.textContent).not.toContain("setFilter");
    expect((await api.describe()).actions?.map((a) => a.name)).toEqual(["getStatus"]);
    await expect(api.act({ action: "setFilter", params: { category: "docs" } })).rejects.toThrow(
      TalvyError,
    );

    // Disposing r2 removes the last action, restores DOM, and cleans up window.talvy.
    r2.dispose();
    expect(document.querySelector('[data-talvy-agent-surface="js-pure"]')).toBeNull();
    expect(appEl?.hasAttribute("hidden")).toBe(false);
    expect(Reflect.get(window, "talvy")).toBeUndefined();
  });

  it("composes parallel registerClientAction calls safely and supports registerClientActions config object", async () => {
    setWebdriver(true);
    const [r1, r2] = await Promise.all([
      registerClientAction(setFilter),
      registerClientAction(getStatus),
    ]);
    track(r1);
    track(r2);
    expect(r1.kind).toBe("agent-surface");
    expect(r2.kind).toBe("agent-surface");
    if (r1.kind === "agent-surface" && r2.kind === "agent-surface") {
      expect(r1.registration).not.toBe(r2.registration);
      expect(r1.registration.api).toBe(r2.registration.api);
      expect((await r1.registration.api!.describe()).actions?.map((a) => a.name).sort()).toEqual([
        "getStatus",
        "setFilter",
      ]);
    }
    r1.dispose();
    r2.dispose();
    expect(Reflect.get(window, "talvy")).toBeUndefined();

    const batchReg = track(
      await registerClientActions({
        name: "Batch App",
        description: "Registered in one call",
        actions: [setFilter, resetAll],
      }),
    );
    expect(batchReg.kind).toBe("agent-surface");
    if (batchReg.kind === "agent-surface") {
      const manifest = await batchReg.registration.api!.describe();
      expect(manifest.name).toBe("Batch App");
      expect(manifest.description).toBe("Registered in one call");
      expect(manifest.actions?.map((a) => a.name)).toEqual(["setFilter", "resetAll"]);
    }
  });

  it("registers per-action tools on document.modelContext and navigator.modelContext with exact annotations, wraps errors, and cleans up on dispose and AbortSignal", async () => {
    const initialHtml = document.body.innerHTML;
    const { context, tools } = createMockModelContext();
    setModelContext(context, "document");

    const controller = new AbortController();
    const r1 = track(await registerClientActions([getStatus, setFilter, resetAll], { signal: controller.signal }));
    expect(r1.kind).toBe("webmcp");
    expect(r1.registeredActions).toEqual(["getStatus", "setFilter", "resetAll"]);
    expect(document.body.innerHTML).toBe(initialHtml);
    expect(Reflect.get(window, "talvy")).toBeUndefined();

    expect([...tools.keys()]).toEqual(["getStatus", "setFilter", "resetAll"]);
    expect(tools.has("confirm")).toBe(false);
    expect(tools.has("talvy_check")).toBe(false);
    expect(tools.has("talvy_query")).toBe(false);
    expect(tools.has("talvy_act")).toBe(false);

    expect(tools.get("getStatus")?.annotations).toEqual({
      readOnlyHint: true,
      destructiveHint: false,
    });
    expect(tools.get("setFilter")?.annotations).toEqual({
      readOnlyHint: false,
      destructiveHint: false,
    });
    expect(tools.get("resetAll")?.annotations).toEqual({
      readOnlyHint: false,
      destructiveHint: true,
    });

    const ok = (await tools.get("setFilter")!.execute({ category: "api" })) as Record<string, unknown>;
    expect(ok["result"]).toMatchObject({
      status: "executed",
      done: true,
      action: "setFilter",
      data: { activeCategory: "api" },
    });

    const invalid = (await tools.get("setFilter")!.execute({
      category: "invalid",
    })) as Record<string, unknown>;
    expect(invalid["isError"]).toBe(true);
    expect((invalid["error"] as Record<string, unknown>)["code"]).toBe("INVALID_INPUT");

    // AbortSignal removes all tools and unregisters from registry.
    controller.abort();
    expect(tools.size).toBe(0);
    expect(getDefaultClientActionRegistry().size).toBe(0);

    // Fallback to navigator.modelContext works too.
    const navMock = createMockModelContext();
    setModelContext(navMock.context, "navigator");
    const r2 = track(await registerClientAction(getStatus));
    expect(r2.kind).toBe("webmcp");
    expect([...navMock.tools.keys()]).toEqual(["getStatus"]);
    r2.dispose();
    expect(navMock.tools.size).toBe(0);
  });

  it("supports registerTalvyWebMcp directly with a client transport manifest", async () => {
    const { context, tools } = createMockModelContext();
    const registry = createClientActionRegistry([getStatus, resetAll]);
    const manifest = createClientActionDiscoveryManifest(registry, { name: "Direct WebMCP" });
    const fetchFn = createClientActionsFetch({ registry });

    const reg = track(
      await registerTalvyWebMcp({
        mode: "compact",
        manifest,
        fetch: fetchFn,
        modelContext: context,
      }),
    );

    expect(reg.supported).toBe(true);
    expect(reg.registeredTools).toEqual(["getStatus", "resetAll"]);
    expect(tools.has("talvy_query")).toBe(false);
    expect(tools.has("talvy_check")).toBe(false);
    expect(tools.has("confirm")).toBe(false);
    expect(tools.get("getStatus")?.annotations).toEqual({
      readOnlyHint: true,
      destructiveHint: false,
    });
    expect(tools.get("resetAll")?.annotations).toEqual({
      readOnlyHint: false,
      destructiveHint: true,
    });

    const out = (await tools.get("resetAll")!.execute({})) as Record<string, unknown>;
    expect(out["result"]).toMatchObject({
      status: "executed",
      done: true,
      action: "resetAll",
      data: { reset: true },
    });
  });
});

describe("combined static site + client actions", () => {
  const toggleTheme = defineClientAction({
    name: "toggleTheme",
    description: "Toggle light or dark theme",
    inputSchema: z.object({ theme: z.enum(["light", "dark"]) }),
    execute: ({ theme }) => ({ theme }),
  });

  const readTheme = defineClientAction({
    name: "readTheme",
    description: "Read current theme",
    readOnly: true,
    inputSchema: z.object({}),
    execute: () => ({ theme: "dark" }),
  });

  const clearStorage = defineClientAction({
    name: "clearStorage",
    description: "Erase local bookmarks",
    destructive: true,
    inputSchema: z.object({}),
    execute: () => ({ cleared: true }),
  });

  it("supports inline actions in registerStaticTalvyBrowser on automated browsers", async () => {
    setWebdriver(true);
    const fetchMock = createStaticFetchMock();

    const reg = track(
      await registerStaticTalvyBrowser({
        baseUrl: ORIGIN,
        fetch: fetchMock,
        actions: [toggleTheme, readTheme],
      }),
    );
    expect(reg.kind).toBe("agent-surface");
    if (reg.kind !== "agent-surface") {
      throw new Error("Expected agent-surface");
    }

    const pre = document.querySelector('[data-talvy-agent-surface="js-pure"] pre');
    const lines = (pre?.textContent ?? "").split("\n");
    expect(lines).toHaveLength(3);
    expect(lines[0]).toContain("| Actions: toggleTheme(theme), readTheme()");
    expect(lines[2]).toBe(
      'await window.talvy.act({"action":"toggleTheme","params":{"theme":"..."}}) | await window.talvy.describe()',
    );
    expect(lines[2]).not.toContain("check(id)");

    const api = reg.registration.api!;
    const queryRes = await api.query({ entity: "pages", where: { category: "guides" } });
    expect((queryRes["rows"] as unknown[]).length).toBe(1);

    const actRes = await api.act({ action: "toggleTheme", params: { theme: "dark" } });
    expect(actRes["result"]).toMatchObject({
      status: "executed",
      done: true,
      action: "toggleTheme",
      data: { theme: "dark" },
    });

    await expect(api.check("conf_1")).rejects.toMatchObject({ code: "FORBIDDEN" });
  });

  it("composes registerStaticTalvyBrowser and registerClientAction in BOTH orders on automated browsers", async () => {
    setWebdriver(true);
    const fetchMock = createStaticFetchMock();

    // Order 1: registerStaticTalvyBrowser first, then registerClientAction second.
    const staticFirst = track(
      await registerStaticTalvyBrowser({ baseUrl: ORIGIN, fetch: fetchMock }),
    );
    const actionSecond = track(await registerClientAction(toggleTheme));

    expect(staticFirst.kind).toBe("agent-surface");
    expect(actionSecond.kind).toBe("agent-surface");
    if (staticFirst.kind !== "agent-surface") throw new Error("Expected agent-surface");

    const api1 = staticFirst.registration.api!;
    expect((await api1.describe()).actions?.map((a) => a.name)).toEqual(["toggleTheme"]);
    expect(
      document.querySelector('[data-talvy-agent-surface="js-pure"] pre')?.textContent,
    ).toContain("| Actions: toggleTheme(theme)");
    expect((await api1.query({ entity: "pages", where: {} }))["rows"]).toHaveLength(1);
    expect(
      ((await api1.act({ action: "toggleTheme", params: { theme: "light" } }))["result"] as Record<string, unknown>)["data"],
    ).toEqual({ theme: "light" });

    actionSecond.dispose();
    expect((await api1.describe()).actions).toBeUndefined();
    staticFirst.dispose();
    expect(Reflect.get(window, "talvy")).toBeUndefined();

    // Order 2: registerClientAction first, then registerStaticTalvyBrowser second.
    const actionFirst = track(await registerClientAction(readTheme));
    expect(actionFirst.kind).toBe("agent-surface");

    const staticSecond = track(
      await registerStaticTalvyBrowser({ baseUrl: ORIGIN, fetch: fetchMock }),
    );
    expect(staticSecond.kind).toBe("agent-surface");
    if (staticSecond.kind !== "agent-surface") throw new Error("Expected agent-surface");

    const api2 = staticSecond.registration.api!;
    const described2 = await api2.describe();
    expect(described2.transport).toBe("static");
    expect(described2.entities.map((e) => e.name)).toEqual(["pages"]);
    expect(described2.actions?.map((a) => a.name)).toEqual(["readTheme"]);

    expect((await api2.query({ entity: "pages", where: {} }))["rows"]).toHaveLength(1);
    expect(
      ((await api2.act({ action: "readTheme" }))["result"] as Record<string, unknown>)["data"],
    ).toEqual({ theme: "dark" });

    actionFirst.dispose();
    staticSecond.dispose();
    expect(Reflect.get(window, "talvy")).toBeUndefined();
  });

  it("keeps window.talvy alive when static registration disposes while client actions remain active and keeps superseded handles consistent", async () => {
    setWebdriver(true);
    const fetchMock = createStaticFetchMock();

    // Order A: registerClientAction first, superseded by registerStaticTalvyBrowser, then static disposes first.
    const actionReg = track(await registerClientAction(readTheme));
    expect(actionReg.kind).toBe("agent-surface");
    if (actionReg.kind !== "agent-surface") throw new Error("Expected agent-surface");

    const staticReg = track(
      await registerStaticTalvyBrowser({ baseUrl: ORIGIN, fetch: fetchMock }),
    );
    expect(staticReg.kind).toBe("agent-surface");
    if (staticReg.kind !== "agent-surface") throw new Error("Expected agent-surface");

    // Earlier ClientActionsRegistration surface handle remains consistent with the active static surface.
    expect(actionReg.registration.api).toBe(Reflect.get(window, "talvy"));
    expect(actionReg.registration.api).toBe(staticReg.registration.api);
    expect(actionReg.registration.state.kind).toBe("surface-active");

    // Disposing static registration MUST NOT destroy window.talvy while actionReg is still active.
    staticReg.dispose();
    const liveApi = Reflect.get(window, "talvy") as typeof actionReg.registration.api;
    expect(liveApi).not.toBeUndefined();
    expect(actionReg.registration.api).toBe(liveApi);
    expect((await liveApi!.describe()).transport).toBe("client");
    expect((await liveApi!.describe()).actions?.map((a) => a.name)).toEqual(["readTheme"]);
    await expect(liveApi!.query({ entity: "pages", where: {} })).rejects.toMatchObject({
      code: "FORBIDDEN",
    });
    expect(
      ((await liveApi!.act({ action: "readTheme" }))["result"] as Record<string, unknown>)["data"],
    ).toEqual({ theme: "dark" });

    // Once the last client action disposes, window.talvy and the agent surface are cleaned up.
    actionReg.dispose();
    expect(Reflect.get(window, "talvy")).toBeUndefined();
    expect(document.querySelector('[data-talvy-agent-surface="js-pure"]')).toBeNull();

    // Order B: registerStaticTalvyBrowser first, registerClientAction second, static disposes first.
    const staticFirst = track(
      await registerStaticTalvyBrowser({ baseUrl: ORIGIN, fetch: fetchMock, actions: [clearStorage] }),
    );
    const actionSecond = track(await registerClientAction(toggleTheme));
    expect(staticFirst.kind).toBe("agent-surface");
    expect(actionSecond.kind).toBe("agent-surface");

    staticFirst.dispose();
    const survivingApi = Reflect.get(window, "talvy") as typeof actionReg.registration.api;
    expect(survivingApi).not.toBeUndefined();
    // Inline action from staticFirst was unregistered; toggleTheme from actionSecond remains active.
    expect((await survivingApi!.describe()).actions?.map((a) => a.name)).toEqual(["toggleTheme"]);
    expect(
      ((await survivingApi!.act({ action: "toggleTheme", params: { theme: "dark" } }))["result"] as Record<string, unknown>)["data"],
    ).toEqual({ theme: "dark" });

    actionSecond.dispose();
    expect(Reflect.get(window, "talvy")).toBeUndefined();
  });

  it("exposes talvy_query plus typed client actions on WebMCP in inline mode and in BOTH registration orders without talvy_check", async () => {
    const { context, tools } = createMockModelContext();
    setModelContext(context);
    const fetchMock = createStaticFetchMock();

    // Inline actions.
    const inlineReg = track(
      await registerStaticTalvyBrowser({
        baseUrl: ORIGIN,
        fetch: fetchMock,
        actions: [readTheme, clearStorage],
      }),
    );
    expect(inlineReg.kind).toBe("webmcp");
    expect([...tools.keys()]).toEqual(["talvy_query", "readTheme", "clearStorage"]);
    expect(tools.has("talvy_check")).toBe(false);
    expect(tools.has("confirm")).toBe(false);
    expect(tools.get("talvy_query")?.annotations).toEqual({
      readOnlyHint: true,
      destructiveHint: false,
    });
    expect(tools.get("readTheme")?.annotations).toEqual({
      readOnlyHint: true,
      destructiveHint: false,
    });
    expect(tools.get("clearStorage")?.annotations).toEqual({
      readOnlyHint: false,
      destructiveHint: true,
    });

    const qRes = (await tools.get("talvy_query")!.execute({ entity: "pages" })) as Record<string, unknown>;
    expect(qRes["rows"]).toHaveLength(1);
    const aRes = (await tools.get("clearStorage")!.execute({})) as Record<string, unknown>;
    expect((aRes["result"] as Record<string, unknown>)["data"]).toEqual({ cleared: true });

    inlineReg.dispose();
    expect(tools.size).toBe(0);

    // Order 1: registerStaticTalvyBrowser first, registerClientAction second.
    const s1 = track(await registerStaticTalvyBrowser({ baseUrl: ORIGIN, fetch: fetchMock }));
    const c1 = track(await registerClientAction(toggleTheme));
    expect([...tools.keys()].sort()).toEqual(["talvy_query", "toggleTheme"]);
    expect(tools.has("talvy_check")).toBe(false);
    c1.dispose();
    expect([...tools.keys()]).toEqual(["talvy_query"]);
    s1.dispose();
    expect(tools.size).toBe(0);

    // Order 2: registerClientAction first, registerStaticTalvyBrowser second.
    const c2 = track(await registerClientAction(toggleTheme));
    const s2 = track(await registerStaticTalvyBrowser({ baseUrl: ORIGIN, fetch: fetchMock }));
    expect([...tools.keys()].sort()).toEqual(["talvy_query", "toggleTheme"]);
    expect(tools.has("talvy_check")).toBe(false);
    expect(
      ((await tools.get("toggleTheme")!.execute({ theme: "dark" })) as { result: { data: unknown } }).result.data,
    ).toEqual({ theme: "dark" });
    s2.dispose();
    expect([...tools.keys()]).toEqual(["toggleTheme"]);
    c2.dispose();
    expect(tools.size).toBe(0);
  });
});

describe("fail-closed security boundaries", () => {
  it("rejects duplicate action names in registry with CONFLICT", () => {
    const action = defineClientAction({
      name: "ping",
      description: "Ping",
      readOnly: true,
      inputSchema: z.object({}),
      execute: () => ({ ok: true }),
    });
    const registry = createClientActionRegistry([action]);
    expect(() => registry.register(action)).toThrow(TalvyError);
    try {
      registry.register(action);
    } catch (error) {
      expect(error).toBeInstanceOf(TalvyError);
      expect((error as TalvyError).code).toBe("CONFLICT");
    }
  });

  it("rejects prototype pollution payloads at top level and nested depths without polluting Object.prototype", async () => {
    const echo = defineClientAction({
      name: "echo",
      description: "Echo payload",
      inputSchema: z.object({
        nested: z.object({ value: z.string() }).optional(),
      }),
      execute: (input) => input,
    });
    const registry = createClientActionRegistry([echo]);
    const fetchFn = createClientActionsFetch({ registry, baseUrl: ORIGIN });

    const topProto = JSON.parse('{"__proto__":{"polluted":true}}') as unknown;
    const nestedProto = JSON.parse(
      '{"nested":{"value":"ok","__proto__":{"polluted":true}}}',
    ) as unknown;
    const ctorPayload = { constructor: { prototype: { polluted: true } } };
    const protoKeyPayload = { prototype: { polluted: true } };

    for (const payload of [topProto, nestedProto, ctorPayload, protoKeyPayload]) {
      await expect(registry.execute("echo", payload)).rejects.toMatchObject({
        code: "INVALID_INPUT",
      });
    }

    // Over HTTP fetch transport too.
    const httpRes = await fetchFn(`${ORIGIN}${CLIENT_TALVY_RPC_PREFIX}/action`, {
      method: "POST",
      body: '{"action":"echo","params":{"__proto__":{"polluted":true}}}',
    });
    expect(httpRes.status).toBe(400);
    expect(((await httpRes.json()) as { error: { code: string } }).error.code).toBe("INVALID_INPUT");

    // Over window.talvy.act too.
    setWebdriver(true);
    const reg = track(await registerClientAction(echo));
    expect(reg.kind).toBe("agent-surface");
    if (reg.kind === "agent-surface") {
      await expect(
        reg.registration.api!.act({ action: "echo", params: topProto }),
      ).rejects.toMatchObject({ code: "INVALID_INPUT" });
    }

    expect(({} as Record<string, unknown>)["polluted"]).toBeUndefined();
  });

  it("rejects non-JSON inputs, invalid types, and unregistered/prototype action names", async () => {
    const add = defineClientAction({
      name: "add",
      description: "Add two numbers",
      readOnly: true,
      inputSchema: z.object({ a: z.number(), b: z.number() }),
      execute: ({ a, b }) => ({ sum: a + b }),
    });
    const registry = createClientActionRegistry([add]);

    const circular: Record<string, unknown> = { a: 1, b: 2 };
    circular["self"] = circular;

    const badInputs: unknown[] = [
      null,
      undefined,
      "string",
      42,
      [1, 2],
      new Date(),
      { a: Number.NaN, b: 1 },
      { a: Number.POSITIVE_INFINITY, b: 1 },
      { a: "1", b: 2 },
      { a: 1, b: 2, fn: () => 1 },
      { a: 1, b: BigInt(2) },
      circular,
    ];
    for (const input of badInputs) {
      await expect(registry.execute("add", input)).rejects.toMatchObject({
        code: "INVALID_INPUT",
      });
    }

    for (const badName of ["toString", "valueOf", "__proto__", "constructor", "window", "document", "eval"]) {
      await expect(registry.execute(badName, {})).rejects.toMatchObject({
        code: "NOT_FOUND",
      });
    }
  });

  it("rejects non-JSON outputs fail-closed with INTERNAL_ERROR and deep-clones valid JSON outputs", async () => {
    class CustomBox {
      readonly value = 1;
    }

    const state = { items: ["alpha"] };

    const badOutputs: Array<{ readonly label: string; readonly make: () => unknown }> = [
      { label: "undefined", make: () => undefined },
      { label: "array with undefined", make: () => [1, undefined] },
      { label: "DOM element", make: () => document.createElement("div") },
      { label: "function", make: () => () => "nope" },
      { label: "NaN", make: () => ({ n: Number.NaN }) },
      { label: "Infinity", make: () => ({ n: Number.POSITIVE_INFINITY }) },
      { label: "-Infinity", make: () => ({ n: Number.NEGATIVE_INFINITY }) },
      { label: "BigInt", make: () => ({ n: BigInt(1) }) },
      { label: "Symbol", make: () => ({ s: Symbol("x") }) },
      { label: "Date instance", make: () => new Date() },
      { label: "class instance", make: () => new CustomBox() },
      {
        label: "circular object",
        make: () => {
          const obj: Record<string, unknown> = { ok: true };
          obj["self"] = obj;
          return obj;
        },
      },
      {
        label: "own __proto__ key",
        make: () => JSON.parse('{"__proto__":{"polluted":true}}'),
      },
    ];

    const registry = createClientActionRegistry();
    for (let i = 0; i < badOutputs.length; i += 1) {
      const entry = badOutputs[i]!;
      const name = `badOut_${i}`;
      registry.register(
        defineClientAction({
          name,
          description: `Returns ${entry.label}`,
          inputSchema: z.object({}),
          execute: () => entry.make(),
        }),
      );
      await expect(
        registry.execute(name, {}),
        `should reject ${entry.label}`,
      ).rejects.toMatchObject({
        code: "INTERNAL_ERROR",
        message: `Client action "${name}" returned non-JSON output`,
      });
    }

    // Valid JSON output omits undefined object properties and is deep-cloned.
    registry.register(
      defineClientAction({
        name: "readState",
        description: "Returns internal state",
        readOnly: true,
        inputSchema: z.object({}),
        execute: () => ({ items: state.items, ignored: undefined }),
      }),
    );
    const out = (await registry.execute("readState", {})) as {
      items: string[];
      ignored?: unknown;
    };
    expect(out).toEqual({ items: ["alpha"] });
    expect("ignored" in out).toBe(false);
    out.items.push("mutated-by-caller");
    expect(state.items).toEqual(["alpha"]);
  });

  it("fails closed with FORBIDDEN for query, check, /confirm, and /confirmations on client-only pages", async () => {
    const ping = defineClientAction({
      name: "ping",
      description: "Ping",
      readOnly: true,
      inputSchema: z.object({}),
      execute: () => ({ pong: true }),
    });
    const registry = createClientActionRegistry([ping]);
    const fetchFn = createClientActionsFetch({ registry, baseUrl: ORIGIN });

    const queryRes = await fetchFn(`${ORIGIN}${CLIENT_TALVY_RPC_PREFIX}/query`, {
      method: "POST",
      body: JSON.stringify({ entity: "pages" }),
    });
    expect(queryRes.status).toBe(403);
    expect(((await queryRes.json()) as { error: { code: string } }).error.code).toBe("FORBIDDEN");

    for (const route of ["confirm", "confirmations"]) {
      const res = await fetchFn(`${ORIGIN}${CLIENT_TALVY_RPC_PREFIX}/${route}`, {
        method: "POST",
        body: JSON.stringify({ confirmationId: "conf_1" }),
      });
      expect(res.status).toBe(403);
      expect(((await res.json()) as { error: { code: string } }).error.code).toBe("FORBIDDEN");
    }

    // Entity targets on /action rejected with 400 INVALID_INPUT.
    const targetedRes = await fetchFn(`${ORIGIN}${CLIENT_TALVY_RPC_PREFIX}/action`, {
      method: "POST",
      body: JSON.stringify({ entity: "pages", action: "ping", ids: ["intro"] }),
    });
    expect(targetedRes.status).toBe(400);

    // Same via window.talvy.query and window.talvy.check.
    setWebdriver(true);
    const reg = track(await registerClientAction(ping));
    expect(reg.kind).toBe("agent-surface");
    if (reg.kind === "agent-surface") {
      await expect(
        reg.registration.api!.query({ entity: "pages", where: {} }),
      ).rejects.toMatchObject({ code: "FORBIDDEN" });
      await expect(reg.registration.api!.check("conf_1")).rejects.toMatchObject({
        code: "FORBIDDEN",
      });
    }
  });

  it("preserves structured 4xx TalvyError while sanitizing unexpected errors and 5xx errors", async () => {
    const conflictAction = defineClientAction({
      name: "claimSeat",
      description: "Claim a seat",
      inputSchema: z.object({ seat: z.string() }),
      execute: ({ seat }) => {
        throw new TalvyError("CONFLICT", `Seat "${seat}" is already taken`);
      },
    });
    const crashingAction = defineClientAction({
      name: "crashAction",
      description: "Throws an unexpected error",
      inputSchema: z.object({}),
      execute: () => {
        throw new Error("secret internal token sk_live_12345");
      },
    });
    const internalTalvyErrorAction = defineClientAction({
      name: "internalErrAction",
      description: "Throws INTERNAL_ERROR",
      inputSchema: z.object({}),
      execute: () => {
        throw new TalvyError("INTERNAL_ERROR", "secret database string");
      },
    });

    const registry = createClientActionRegistry([
      conflictAction,
      crashingAction,
      internalTalvyErrorAction,
    ]);

    await expect(registry.execute("claimSeat", { seat: "A1" })).rejects.toMatchObject({
      code: "CONFLICT",
      message: 'Seat "A1" is already taken',
    });

    try {
      await registry.execute("crashAction", {});
      throw new Error("Should have failed");
    } catch (error) {
      expect(error).toBeInstanceOf(TalvyError);
      expect((error as TalvyError).code).toBe("INTERNAL_ERROR");
      expect((error as TalvyError).message).toBe('Client action "crashAction" failed');
      expect((error as TalvyError).message).not.toContain("sk_live_12345");
    }

    try {
      await registry.execute("internalErrAction", {});
      throw new Error("Should have failed");
    } catch (error) {
      expect(error).toBeInstanceOf(TalvyError);
      expect((error as TalvyError).code).toBe("INTERNAL_ERROR");
      expect((error as TalvyError).message).toBe('Client action "internalErrAction" failed');
      expect((error as TalvyError).message).not.toContain("secret database");
    }

    // Verify WebMCP answerErrors also preserves CONFLICT and sanitizes Error.
    const { context, tools } = createMockModelContext();
    setModelContext(context);
    track(await registerClientActions([conflictAction, crashingAction], { registry: createClientActionRegistry() }));

    const conflictOut = (await tools.get("claimSeat")!.execute({ seat: "B2" })) as {
      isError: boolean;
      error: { code: string; message: string };
    };
    expect(conflictOut).toEqual({
      isError: true,
      error: { code: "CONFLICT", message: 'Seat "B2" is already taken' },
    });

    const crashOut = (await tools.get("crashAction")!.execute({})) as {
      isError: boolean;
      error: { code: string; message: string };
    };
    expect(crashOut.isError).toBe(true);
    expect(crashOut.error.code).toBe("INTERNAL_ERROR");
    expect(crashOut.error.message).not.toContain("sk_live_12345");
  });

  it("formats client-only and static+client agent surface guides cleanly", () => {
    const registry = createClientActionRegistry([
      defineClientAction({
        name: "calculate",
        description: "Compute expression",
        readOnly: true,
        inputSchema: z.object({ a: z.number(), b: z.number().optional() }),
        execute: ({ a, b }) => ({ result: a + (b ?? 0) }),
      }),
    ]);

    const clientGuide = formatAgentSurfaceGuide(createClientActionDiscoveryManifest(registry));
    expect(clientGuide.split("\n")).toEqual([
      "window.talvy | Client actions: calculate(a,b?)",
      'await window.talvy.act({"action":"calculate","params":{"a":"...","b":"..."}})',
      "await window.talvy.describe()",
    ]);

    const staticWithActionsGuide = formatAgentSurfaceGuide({
      ...sampleStaticManifest,
      actions: [...registry.toDiscoveryActions()],
    });
    const staticLines = staticWithActionsGuide.split("\n");
    expect(staticLines[0]).toContain("| Actions: calculate(a,b?)");
    expect(staticLines[2]).toBe(
      'await window.talvy.act({"action":"calculate","params":{"a":"...","b":"..."}}) | await window.talvy.describe()',
    );
    expect(staticLines[2]).not.toContain("check(id)");
    expect(STATIC_TALVY_RPC_PREFIX).toBe("/__talvy_static__");
  });
});
