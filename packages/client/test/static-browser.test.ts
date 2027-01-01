// @vitest-environment jsdom
import {
  STATIC_SITE_INDEX_VERSION,
  TalvyError,
  createStaticDiscoveryManifest,
  type StaticSiteIndex,
  type TalvyDiscoveryManifest,
} from "@talvy/core/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import {
  STATIC_TALVY_RPC_PREFIX,
  createClientActionRegistry,
  createStaticTalvyFetch,
  defineClientAction,
  formatAgentSurfaceGuide,
  registerClientAction,
  registerStaticTalvyBrowser,
  registerTalvyAgentSurface,
  registerTalvyWebMcp,
  type BrowserModelContext,
  type StaticTalvyBrowserRegistration,
  type TalvyAgentSurfaceRegistration,
  type TalvyWebMcpRegistration,
  type WebMcpToolDefinition,
} from "../src/index.js";

const ORIGIN = "https://static-docs.example";

const sampleIndex: StaticSiteIndex = {
  schemaVersion: STATIC_SITE_INDEX_VERSION,
  name: "Acme Static Docs",
  description: "Pure HTML+CSS documentation site",
  origin: ORIGIN,
  generatedAt: "2026-12-30T00:00:00.000Z",
  pages: [
    {
      id: "getting-started",
      url: "/docs/getting-started.html",
      markdownUrl: "/docs/getting-started.md",
      kind: "article",
      title: "Getting Started",
      date: "2026-12-01",
      author: "Ada Lovelace",
      category: "guides",
      tags: ["intro", "setup"],
      wordCount: 420,
      readingTimeMin: 2,
      headings: ["Overview", "Install"],
      excerpt: "Quick setup guide for installing the static runtime.",
      searchText:
        "Getting Started Overview Install Quick setup guide zero-config bundler pipeline.",
    },
    {
      id: "caching-model",
      url: "/docs/caching.html",
      markdownUrl: "/docs/caching.md",
      kind: "article",
      title: "Caching Architecture",
      date: "2026-12-15",
      author: "Grace Hopper",
      category: "guides",
      tags: ["performance", "cache"],
      wordCount: 880,
      readingTimeMin: 4,
      headings: ["CDN Rules", "ETags"],
      excerpt: "How immutable cache headers keep latency predictable.",
      searchText:
        "Caching Architecture CDN Rules ETags How immutable cache headers and stale-while-revalidate work.",
    },
    {
      id: "about",
      url: "/about.html",
      markdownUrl: "/about.md",
      kind: "page",
      title: "About Acme",
      date: null,
      author: "Ada Lovelace",
      category: "company",
      tags: ["team"],
      wordCount: 200,
      readingTimeMin: 1,
      headings: ["Mission"],
      excerpt: "Our mission and team background.",
      searchText: "About Acme Mission Our mission and team background.",
    },
  ],
};

const sampleMarkdown: Record<string, string> = {
  "/docs/getting-started.md": "# Getting Started\n\nInstall with zero backend required.\n",
  "/docs/caching.md": "# Caching Architecture\n\nUse immutable headers for versioned assets.\n",
  "/about.md": "# About Acme\n\nBuilt for fast static publishing.\n",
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

function textResponse(body: string, status = 200): Response {
  return new Response(body, {
    status,
    headers: { "Content-Type": "text/markdown; charset=utf-8" },
  });
}

function columnarRowsToObjects(result: Record<string, unknown>): Record<string, unknown>[] {
  const cols = result["cols"] as string[];
  const rows = result["rows"] as unknown[][];
  return rows.map((row) =>
    Object.fromEntries(cols.map((col, idx) => [col, row[idx]])),
  );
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

function createStaticSiteFetchMock(options?: {
  readonly manifest?: unknown;
  readonly index?: unknown;
  readonly markdown?: Readonly<Record<string, string>>;
}) {
  const manifestPayload = options?.manifest ?? sampleStaticManifest;
  const indexPayload = options?.index ?? sampleIndex;
  const markdownByPath = options?.markdown ?? sampleMarkdown;
  const fetchedUrls: string[] = [];

  const fetchMock = vi.fn<typeof globalThis.fetch>(async (input) => {
    const raw =
      typeof input === "string"
        ? input
        : input instanceof URL
          ? input.href
          : input.url;
    const url = new URL(raw, ORIGIN);
    fetchedUrls.push(url.href);

    if (url.pathname === "/.well-known/talvy.json") {
      return jsonResponse(manifestPayload);
    }
    if (url.pathname === "/talvy/index.json") {
      return jsonResponse(indexPayload);
    }
    const md = markdownByPath[url.pathname];
    if (md !== undefined) {
      return textResponse(md);
    }
    return new Response("Not Found", { status: 404 });
  });

  return { fetchMock, fetchedUrls };
}

const disposables: Array<{ dispose(): void }> = [];

function track<T extends { dispose(): void }>(reg: T): T {
  disposables.push(reg);
  return reg;
}

beforeEach(() => {
  window.history.replaceState(null, "", "/");
  document.body.innerHTML =
    '<main id="app"><h1>Human Docs</h1><p>Original page content</p></main>';
  setWebdriver(false);
  setModelContext(undefined);
  Reflect.deleteProperty(window, "talvy");
});

afterEach(() => {
  while (disposables.length > 0) {
    disposables.pop()?.dispose();
  }
  setWebdriver(false);
  setModelContext(undefined);
  Reflect.deleteProperty(window, "talvy");
  document.body.replaceChildren();
  window.history.replaceState(null, "", "/");
  vi.restoreAllMocks();
});

describe("@talvy/client static browser integration", () => {
  it("does nothing on normal human browsers (zero fetches, zero DOM mutations, no window.talvy)", async () => {
    const initialHtml = document.body.innerHTML;
    const { fetchMock } = createStaticSiteFetchMock();

    const reg = track(
      await registerStaticTalvyBrowser({
        baseUrl: ORIGIN,
        fetch: fetchMock,
      }),
    );

    expect(reg.kind).toBe("inactive");
    if (reg.kind === "inactive") {
      expect(reg.reason).toBe("not-webdriver");
    }
    expect(fetchMock).not.toHaveBeenCalled();
    expect(document.body.innerHTML).toBe(initialHtml);
    expect(Reflect.get(window, "talvy")).toBeUndefined();
  });

  it("respects ?talvy_ui=human override on automated browsers with zero fetches and zero DOM mutations", async () => {
    setWebdriver(true);
    window.history.replaceState(null, "", "/?talvy_ui=human");
    const initialHtml = document.body.innerHTML;
    const { fetchMock } = createStaticSiteFetchMock();

    const reg = track(
      await registerStaticTalvyBrowser({
        baseUrl: ORIGIN,
        fetch: fetchMock,
      }),
    );

    expect(reg.kind).toBe("inactive");
    if (reg.kind === "inactive") {
      expect(reg.reason).toBe("human-override");
    }
    expect(fetchMock).not.toHaveBeenCalled();
    expect(document.body.innerHTML).toBe(initialHtml);
    expect(Reflect.get(window, "talvy")).toBeUndefined();
  });

  it("mounts agent surface on automated browsers, queries index once, lazily caches markdown, rejects writes, and restores DOM", async () => {
    setWebdriver(true);
    const { fetchMock, fetchedUrls } = createStaticSiteFetchMock();

    const reg: StaticTalvyBrowserRegistration = track(
      await registerStaticTalvyBrowser({
        baseUrl: ORIGIN,
        fetch: fetchMock,
      }),
    );

    expect(reg.kind).toBe("agent-surface");
    if (reg.kind !== "agent-surface") {
      throw new Error("Expected agent-surface registration");
    }

    // Original DOM hidden and agent surface mounted.
    const appEl = document.getElementById("app");
    expect(appEl?.hasAttribute("hidden")).toBe(true);
    const surface = document.querySelector('[data-talvy-agent-surface="js-pure"]');
    expect(surface).not.toBeNull();

    const switchBtn = surface?.querySelector("button");
    expect(switchBtn?.textContent).toBe("Switch to standard UI");

    const pre = surface?.querySelector("pre");
    const guideLines = (pre?.textContent ?? "").split("\n");
    expect(guideLines).toHaveLength(3);
    expect(guideLines[0]).toContain("| include: content");
    expect(guideLines[2]).toContain('"where":{"excerpt":{"contains":"..."}}');
    expect(guideLines[2]).toContain('"include":["content"]');
    expect(guideLines[2]).toContain("await window.talvy.describe()");
    expect(guideLines[2]).not.toContain("check(id)");

    // Index is loaded lazily only when first query executes (only manifest fetched so far).
    expect(fetchedUrls).toEqual([`${ORIGIN}/.well-known/talvy.json`]);

    // window.talvy is attached and frozen.
    const api = reg.registration.api;
    expect(api).not.toBeNull();
    expect(Reflect.get(window, "talvy")).toBe(api);
    expect(Object.isFrozen(api)).toBe(true);

    // describe() returns manifest without extra network calls.
    const described = await api!.describe();
    expect(described.name).toBe("Acme Static Docs");
    expect(described.transport).toBe("static");
    expect(fetchedUrls).toHaveLength(1);

    // Query with where filter.
    const guidesRes = await api!.query({
      entity: "pages",
      where: { category: "guides" },
      orderBy: "wordCount:desc",
    });
    const guidesRows = columnarRowsToObjects(guidesRes);
    expect(guidesRows).toHaveLength(2);
    expect(guidesRows[0]?.["id"]).toBe("caching-model");

    // Query with groupBy + aggregate.
    const aggRes = await api!.query({
      entity: "pages",
      groupBy: ["category"],
      aggregate: "sum_wordCount",
    });
    const groups = columnarRowsToObjects(aggRes);
    const guidesGroup = groups.find((g) => g["category"] === "guides");
    expect(guidesGroup?.["sum_wordCount"]).toBe(1300);
    expect(guidesGroup?.["count"]).toBe(2);

    // Full-text search via excerpt contains (maps to searchText).
    const searchRes = await api!.query({
      entity: "pages",
      where: { excerpt: { contains: "stale-while-revalidate" } },
    });
    expect(columnarRowsToObjects(searchRes).map((r) => r["id"])).toEqual(["caching-model"]);

    // Index was fetched exactly once across all queries; zero markdown fetched yet.
    expect(fetchedUrls.filter((u) => u.endsWith("/talvy/index.json"))).toHaveLength(1);
    expect(fetchedUrls.filter((u) => u.endsWith(".md"))).toHaveLength(0);

    // Lazy include: ["content"] fetches ONLY the matched page's markdown.
    const withContent1 = await api!.query({
      entity: "pages",
      where: { id: "caching-model" },
      include: ["content"],
    });
    const rows1 = columnarRowsToObjects(withContent1);
    expect(rows1).toHaveLength(1);
    expect((rows1[0]?.["content"] as Record<string, unknown>)?.["markdown"]).toContain(
      "Use immutable headers for versioned assets.",
    );
    expect(fetchedUrls.filter((u) => u.endsWith(".md"))).toEqual([`${ORIGIN}/docs/caching.md`]);

    // Repeat include: ["content"] uses cached markdown with zero additional .md fetches.
    const withContent2 = await api!.query({
      entity: "pages",
      where: { id: "caching-model" },
      include: ["content"],
    });
    const rows2 = columnarRowsToObjects(withContent2);
    expect((rows2[0]?.["content"] as Record<string, unknown>)?.["markdown"]).toContain(
      "Use immutable headers for versioned assets.",
    );
    expect(fetchedUrls.filter((u) => u.endsWith(".md"))).toEqual([`${ORIGIN}/docs/caching.md`]);

    // Writes and confirmation checks reject cleanly.
    await expect(
      api!.act({ entity: "pages", action: "delete", ids: ["about"] }),
    ).rejects.toBeInstanceOf(TalvyError);
    await expect(api!.check("conf_123")).rejects.toMatchObject({
      code: "FORBIDDEN",
      message: "Static Talvy sites are read-only",
    });

    // switchToStandardUi() restores original DOM cleanly.
    reg.registration.switchToStandardUi();
    expect(document.querySelector('[data-talvy-agent-surface="js-pure"]')).toBeNull();
    expect(appEl?.hasAttribute("hidden")).toBe(false);
    expect(window.location.search).toContain("talvy_ui=human");
  });

  it("registers ONLY talvy_query on WebMCP browsers, queries lazily, and leaves DOM untouched", async () => {
    const initialHtml = document.body.innerHTML;
    const { context, tools } = createMockModelContext();
    setModelContext(context);
    const { fetchMock, fetchedUrls } = createStaticSiteFetchMock();

    const reg = track(
      await registerStaticTalvyBrowser({
        baseUrl: ORIGIN,
        fetch: fetchMock,
      }),
    );

    expect(reg.kind).toBe("webmcp");
    if (reg.kind !== "webmcp") {
      throw new Error("Expected webmcp registration");
    }
    expect(reg.registration.supported).toBe(true);
    expect(reg.registration.registeredTools).toEqual(["talvy_query"]);
    expect([...tools.keys()]).toEqual(["talvy_query"]);
    expect(document.body.innerHTML).toBe(initialHtml);
    expect(Reflect.get(window, "talvy")).toBeUndefined();

    const queryTool = tools.get("talvy_query")!;
    const countRes = (await queryTool.execute({
      entity: "pages",
      where: { author: "Ada Lovelace" },
      aggregate: "count",
    })) as Record<string, unknown>;
    expect(countRes["count"]).toBe(2);

    const contentRes = (await queryTool.execute({
      entity: "pages",
      where: { id: "getting-started" },
      include: ["content"],
    })) as Record<string, unknown>;
    const rows = columnarRowsToObjects(contentRes);
    expect((rows[0]?.["content"] as Record<string, unknown>)?.["markdown"]).toContain(
      "Install with zero backend required.",
    );
    expect(fetchedUrls.filter((u) => u.endsWith(".md"))).toEqual([
      `${ORIGIN}/docs/getting-started.md`,
    ]);

    reg.dispose();
    expect(tools.size).toBe(0);
  });

  it("throws clear INVALID_INPUT when registerTalvyWebMcp is called in entity mode with a static manifest", async () => {
    const { context } = createMockModelContext();
    await expect(
      registerTalvyWebMcp({
        mode: "entity",
        manifest: sampleStaticManifest,
        modelContext: context,
      }),
    ).rejects.toMatchObject({
      code: "INVALID_INPUT",
      message: 'Static manifests require WebMCP mode "compact"',
    });
  });

  it("returns inactive unauthenticated cleanly on WebMCP when static manifest is unavailable", async () => {
    const { context, tools } = createMockModelContext();
    setModelContext(context);
    const fetchMock = vi.fn<typeof globalThis.fetch>(
      async () => new Response("Not Found", { status: 404 }),
    );

    const reg = track(
      await registerStaticTalvyBrowser({
        baseUrl: ORIGIN,
        fetch: fetchMock,
      }),
    );

    expect(reg.kind).toBe("inactive");
    if (reg.kind === "inactive") {
      expect(reg.reason).toBe("unauthenticated");
    }
    expect(tools.size).toBe(0);
  });

  it("rejects cross-origin endpoints.index in fetched manifests for both agent-surface and WebMCP", async () => {
    const evilManifest: TalvyDiscoveryManifest = {
      ...sampleStaticManifest,
      endpoints: {
        index: "https://evil.attacker.example/talvy/index.json",
        manifest: `${ORIGIN}/.well-known/talvy.json`,
      },
    };
    const { fetchMock } = createStaticSiteFetchMock({ manifest: evilManifest });

    // Agent surface fails closed as inactive/unauthenticated.
    setWebdriver(true);
    const surfaceReg: TalvyAgentSurfaceRegistration = track(
      await registerTalvyAgentSurface({
        baseUrl: ORIGIN,
        fetch: fetchMock,
      }),
    );
    expect(surfaceReg.state).toEqual({ kind: "inactive", reason: "unauthenticated" });
    expect(Reflect.get(window, "talvy")).toBeUndefined();

    // WebMCP rejects with INVALID_INPUT.
    const { context } = createMockModelContext();
    await expect(
      registerTalvyWebMcp({
        mode: "compact",
        baseUrl: ORIGIN,
        fetch: fetchMock,
        modelContext: context,
      }),
    ).rejects.toMatchObject({
      code: "INVALID_INPUT",
    });

    // registerStaticTalvyBrowser catches and returns inactive/unauthenticated cleanly.
    const browserReg = track(
      await registerStaticTalvyBrowser({
        baseUrl: ORIGIN,
        fetch: fetchMock,
        modelContext: context,
      }),
    );
    expect(browserReg.kind).toBe("inactive");
    if (browserReg.kind === "inactive") {
      expect(browserReg.reason).toBe("unauthenticated");
    }
  });

  it("renders XSS payloads in manifest title and entity name safely as text with zero injected elements", async () => {
    setWebdriver(true);
    const xssManifest: TalvyDiscoveryManifest = {
      ...sampleStaticManifest,
      name: '<img src=x onerror="window.__xss=1"><script>window.__xss=2</script>Docs',
      entities: [
        {
          ...sampleStaticManifest.entities[0]!,
          name: '<script>alert(1)</script>pages',
        },
      ],
    };
    const { fetchMock } = createStaticSiteFetchMock({ manifest: xssManifest });

    const reg = track(
      await registerStaticTalvyBrowser({
        baseUrl: ORIGIN,
        fetch: fetchMock,
      }),
    );
    expect(reg.kind).toBe("agent-surface");

    const surface = document.querySelector('[data-talvy-agent-surface="js-pure"]');
    expect(surface).not.toBeNull();
    expect(surface?.querySelectorAll("script")).toHaveLength(0);
    expect(surface?.querySelectorAll("img")).toHaveLength(0);
    expect(surface?.querySelector("h1")?.textContent).toContain("<script>");
    expect(surface?.querySelector("pre")?.textContent).toContain("<script>alert(1)</script>pages");
    expect(Reflect.get(window, "__xss")).toBeUndefined();
  });

  it("rejects path-traversal markdownUrl in static index without fetching traversal paths", async () => {
    setWebdriver(true);
    const traversalIndex = {
      ...sampleIndex,
      pages: [
        {
          ...sampleIndex.pages[0]!,
          markdownUrl: "/../secrets/passwords.md",
        },
      ],
    };
    const { fetchMock, fetchedUrls } = createStaticSiteFetchMock({ index: traversalIndex });

    const reg = track(
      await registerStaticTalvyBrowser({
        baseUrl: ORIGIN,
        fetch: fetchMock,
      }),
    );
    expect(reg.kind).toBe("agent-surface");
    if (reg.kind !== "agent-surface") {
      throw new Error("Expected agent-surface");
    }

    await expect(
      reg.registration.api!.query({
        entity: "pages",
        where: { id: "getting-started" },
        include: ["content"],
      }),
    ).rejects.toMatchObject({
      code: "INVALID_INPUT",
    });

    expect(fetchedUrls.some((u) => u.includes("secrets") || u.includes("passwords"))).toBe(false);
  });

  it("createStaticTalvyFetch passes through non-matching requests, handles basePath, rejects writes with 403, and retries after load failure", async () => {
    let failFirstIndex = true;
    const basePathIndex: StaticSiteIndex = {
      ...sampleIndex,
      basePath: "/subsite",
      pages: [
        {
          ...sampleIndex.pages[0]!,
          url: "/subsite/docs/getting-started.html",
          markdownUrl: "/subsite/docs/getting-started.md",
        },
        {
          ...sampleIndex.pages[1]!,
          url: "/docs/caching.html",
          markdownUrl: "/docs/caching.md",
        },
      ],
    };
    const seenUrls: string[] = [];
    const baseFetch = vi.fn<typeof globalThis.fetch>(async (input) => {
      const raw =
        typeof input === "string"
          ? input
          : input instanceof URL
            ? input.href
            : input.url;
      seenUrls.push(raw);
      const url = new URL(raw, ORIGIN);
      if (url.pathname === "/subsite/talvy/index.json") {
        if (failFirstIndex) {
          failFirstIndex = false;
          return new Response("Temporary Error", { status: 503 });
        }
        return jsonResponse(basePathIndex);
      }
      if (url.pathname === "/subsite/docs/getting-started.md") {
        return textResponse("# Subsite Getting Started");
      }
      if (url.pathname === "/subsite/docs/caching.md") {
        return textResponse("# Subsite Caching");
      }
      return textResponse("passthrough", 200);
    });

    const staticFetch = createStaticTalvyFetch({
      baseUrl: ORIGIN,
      indexUrl: "/subsite/talvy/index.json",
      fetch: baseFetch,
    });

    // Non-matching requests pass straight through.
    const passRes = await staticFetch(`${ORIGIN}/other/file.txt`, { method: "GET" });
    expect(await passRes.text()).toBe("passthrough");

    const crossOriginPost = await staticFetch(
      `https://other.example${STATIC_TALVY_RPC_PREFIX}/query`,
      { method: "POST", body: JSON.stringify({ entity: "pages" }) },
    );
    expect(await crossOriginPost.text()).toBe("passthrough");

    // Action and confirmations return 403 FORBIDDEN.
    const actRes = await staticFetch(`${ORIGIN}${STATIC_TALVY_RPC_PREFIX}/action`, {
      method: "POST",
      body: JSON.stringify({ action: "delete" }),
    });
    expect(actRes.status).toBe(403);
    expect(await actRes.json()).toEqual({
      error: { code: "FORBIDDEN", message: "Static Talvy sites are read-only" },
    });

    const confRes = await staticFetch(`${ORIGIN}${STATIC_TALVY_RPC_PREFIX}/confirmations`, {
      method: "POST",
      body: JSON.stringify({ confirmationId: "conf_1" }),
    });
    expect(confRes.status).toBe(403);

    // First query fails because index returns 503; cache is cleared so retry succeeds.
    const failedQuery = await staticFetch(`${ORIGIN}${STATIC_TALVY_RPC_PREFIX}/query`, {
      method: "POST",
      body: JSON.stringify({ entity: "pages", where: {} }),
    });
    expect(failedQuery.status).toBe(503);

    // Second query succeeds and resolves both basePath-prefixed and unprefixed markdownUrls properly.
    const okQuery = await staticFetch(`${ORIGIN}${STATIC_TALVY_RPC_PREFIX}/query`, {
      method: "POST",
      body: JSON.stringify({
        entity: "pages",
        where: {},
        include: ["content"],
      }),
    });
    expect(okQuery.status).toBe(200);
    const body = (await okQuery.json()) as { rows: Array<Record<string, unknown>> };
    expect(body.rows).toHaveLength(2);
    expect(seenUrls).toContain(`${ORIGIN}/subsite/docs/getting-started.md`);
    expect(seenUrls).toContain(`${ORIGIN}/subsite/docs/caching.md`);
  });

  it("formats static agent-surface guide with full-text excerpt hint, include relation, and key fallback", () => {
    const guide = formatAgentSurfaceGuide(sampleStaticManifest);
    const lines = guide.split("\n");
    expect(lines).toHaveLength(3);
    expect(lines[0]).toContain("window.talvy | Entities: pages |");
    expect(lines[0]).toContain("| include: content");
    expect(lines[2]).toBe(
      'await window.talvy.query({"entity":"pages","where":{"excerpt":{"contains":"..."}},"include":["content"]}) | await window.talvy.describe()',
    );

    const manifestWithoutExcerpt: TalvyDiscoveryManifest = {
      ...sampleStaticManifest,
      entities: [
        {
          ...sampleStaticManifest.entities[0]!,
          filters: ["id", "kind", "category"],
        },
      ],
    };
    const fallbackLines = formatAgentSurfaceGuide(manifestWithoutExcerpt).split("\n");
    expect(fallbackLines[2]).toBe(
      'await window.talvy.query({"entity":"pages","where":{"id":"..."},"include":["content"]}) | await window.talvy.describe()',
    );
  });

  it("does not interfere with WebMCP registration when registerTalvyWebMcp is invoked directly with static manifest", async () => {
    const { context, tools } = createMockModelContext();
    const { fetchMock } = createStaticSiteFetchMock();

    const reg: TalvyWebMcpRegistration = track(
      await registerTalvyWebMcp({
        mode: "compact",
        baseUrl: ORIGIN,
        fetch: fetchMock,
        modelContext: context,
      }),
    );
    expect(reg.supported).toBe(true);
    expect(reg.registeredTools).toEqual(["talvy_query"]);
    expect(tools.has("talvy_query")).toBe(true);
    expect(tools.has("talvy_act")).toBe(false);
    expect(tools.has("talvy_check")).toBe(false);
  });

  it("enforces same-origin on manifestUrl and options.indexUrl unless explicit baseUrl allows it", async () => {
    setWebdriver(true);
    const sameOriginManifest = createStaticDiscoveryManifest(sampleIndex, {
      origin: location.origin,
    });
    const fetchSpy = vi.fn<typeof globalThis.fetch>(async (input) => {
      const url = new URL(String(input), location.origin);
      if (url.pathname === "/.well-known/talvy.json") {
        return jsonResponse(sameOriginManifest);
      }
      if (url.pathname === "/talvy/index.json") {
        return jsonResponse(sampleIndex);
      }
      return new Response("Not Found", { status: 404 });
    });

    // Cross-origin manifestUrl without explicit baseUrl fails closed without fetching.
    const badManifestReg = track(
      await registerStaticTalvyBrowser({
        manifestUrl: "https://evil.example/.well-known/talvy.json",
        fetch: fetchSpy,
      }),
    );
    expect(badManifestReg).toMatchObject({ kind: "inactive", reason: "unauthenticated" });
    expect(fetchSpy).not.toHaveBeenCalled();

    // Cross-origin options.indexUrl without explicit baseUrl fails closed.
    const badIndexReg = track(
      await registerStaticTalvyBrowser({
        indexUrl: "https://evil.example/talvy/index.json",
        fetch: fetchSpy,
      }),
    );
    expect(badIndexReg).toMatchObject({ kind: "inactive", reason: "unauthenticated" });

    // Cross-origin options.indexUrl that does not match explicit baseUrl also fails closed.
    const { fetchMock } = createStaticSiteFetchMock();
    const mismatchedBaseReg = track(
      await registerStaticTalvyBrowser({
        baseUrl: ORIGIN,
        indexUrl: "https://evil.example/talvy/index.json",
        fetch: fetchMock,
      }),
    );
    expect(mismatchedBaseReg).toMatchObject({ kind: "inactive", reason: "unauthenticated" });
  });

  it("rethrows Duplicate tool / INVALID_INPUT errors on WebMCP instead of mapping them to unauthenticated", async () => {
    const { context, tools } = createMockModelContext();
    setModelContext(context);
    const { fetchMock } = createStaticSiteFetchMock();

    const first = track(
      await registerStaticTalvyBrowser({
        baseUrl: ORIGIN,
        fetch: fetchMock,
      }),
    );
    expect(first.kind).toBe("webmcp");
    expect(tools.has("talvy_query")).toBe(true);

    // Calling registerStaticTalvyBrowser a second time on the same modelContext must reject with INVALID_INPUT.
    await expect(
      registerStaticTalvyBrowser({
        baseUrl: ORIGIN,
        fetch: fetchMock,
      }),
    ).rejects.toMatchObject({
      code: "INVALID_INPUT",
      message: expect.stringContaining('Duplicate tool "talvy_query"'),
    });
  });

  it("reserves mounted registry actions before awaiting and rolls back on manifest failure", async () => {
    const { context, tools } = createMockModelContext();
    setModelContext(context);

    const action = defineClientAction({
      name: "bookmarkPage",
      description: "Bookmark current page",
      inputSchema: z.object({}),
      execute: () => ({ ok: true }),
    });
    const registry = createClientActionRegistry([action]);

    // First call fails manifest fetch (404) after locking bookmarkPage; rollback must release the lock.
    const failingFetch = vi.fn<typeof globalThis.fetch>(
      async () => new Response("Not Found", { status: 404 }),
    );
    const failedReg = track(
      await registerStaticTalvyBrowser({
        baseUrl: ORIGIN,
        fetch: failingFetch,
        clientActions: registry,
      }),
    );
    expect(failedReg).toMatchObject({ kind: "inactive", reason: "unauthenticated" });
    expect(tools.size).toBe(0);

    // Concurrent calls: static browser starts with a slow manifest fetch while registerClientAction runs for a second action.
    let releaseManifest!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseManifest = resolve;
    });
    const slowFetch = vi.fn<typeof globalThis.fetch>(async (input) => {
      const url = new URL(String(input), ORIGIN);
      if (url.pathname === "/.well-known/talvy.json") {
        await gate;
        return jsonResponse(sampleStaticManifest);
      }
      if (url.pathname === "/talvy/index.json") {
        return jsonResponse(sampleIndex);
      }
      return new Response("Not Found", { status: 404 });
    });

    const otherAction = defineClientAction({
      name: "toggleSidebar",
      description: "Toggle sidebar",
      inputSchema: z.object({}),
      execute: () => ({ open: true }),
    });

    const staticPromise = registerStaticTalvyBrowser({
      baseUrl: ORIGIN,
      fetch: slowFetch,
      clientActions: registry,
    });
    // Runs while staticPromise is awaiting manifest fetch; bookmarkPage is already reserved so no collision occurs.
    const clientReg = track(await registerClientAction(otherAction, { registry }));
    releaseManifest();
    const staticReg = track(await staticPromise);

    expect(staticReg.kind).toBe("webmcp");
    expect(clientReg.kind).toBe("webmcp");
    expect([...tools.keys()].sort()).toEqual(["bookmarkPage", "talvy_query", "toggleSidebar"]);
  });
});
