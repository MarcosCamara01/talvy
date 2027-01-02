import { describe, expect, it, vi } from "vitest";
import {
  STATIC_PUBLIC_CONTEXT,
  STATIC_SITE_INDEX_VERSION,
  assertSafeStaticSitePath,
  createStaticDiscoveryManifest,
  createStaticSiteRuntime,
  executeStaticSiteQuery,
  renderStaticLlmsMarkdown,
  sanitizeStaticInlineText,
  sanitizeStaticMarkdown,
  staticPageRecordSchema,
  staticSiteIndexSchema,
  talvyDiscoveryEndpointsSchema,
  talvyDiscoveryManifestSchema,
  type StaticPageRecord,
  type StaticSiteIndex,
} from "../src/index.js";
import {
  createStaticSiteRuntime as createStaticSiteRuntimeFromClient,
  executeStaticSiteQuery as executeStaticSiteQueryFromClient,
} from "../src/client.js";

function createSampleIndex(): StaticSiteIndex {
  return {
    schemaVersion: STATIC_SITE_INDEX_VERSION,
    name: "Field Notes Journal",
    description: "Static engineering essays and reference pages.",
    generatedAt: "2026-12-30T12:00:00Z",
    pages: [
      {
        id: "post-caching",
        url: "/posts/edge-caching.html",
        markdownUrl: "/posts/edge-caching.md",
        kind: "article",
        title: "Edge Caching Patterns",
        date: "2026-11-10",
        author: "Ada Lovelace",
        category: "infrastructure",
        tags: ["cdn", "http", "performance"],
        wordCount: 1200,
        readingTimeMin: 6,
        headings: ["Cache-Control", "Stale-While-Revalidate"],
        excerpt: "Practical HTTP caching headers for static content.",
        searchText:
          "Edge Caching Patterns Cache-Control Stale-While-Revalidate surrogate-key invalidation varnish fastly",
      },
      {
        id: "post-sqlite",
        url: "/posts/sqlite-wal.html",
        markdownUrl: "/posts/sqlite-wal.md",
        kind: "article",
        title: "SQLite WAL Mode in Production",
        date: "2026-12-02",
        author: "Grace Hopper",
        category: "databases",
        tags: ["sqlite", "storage"],
        wordCount: 1850,
        readingTimeMin: 9,
        headings: ["Checkpoints", "Concurrency"],
        excerpt: "Tuning write-ahead logging for read-heavy workloads.",
        searchText:
          "SQLite WAL Mode in Production Checkpoints Concurrency pragma busy_timeout mmap_size",
      },
      {
        id: "post-css",
        url: "/posts/container-queries.html",
        markdownUrl: "/posts/container-queries.md",
        kind: "article",
        title: "CSS Container Queries",
        date: "2026-09-15",
        author: "Ada Lovelace",
        category: "infrastructure",
        tags: ["css", "layout"],
        wordCount: 950,
        readingTimeMin: 5,
        headings: ["Size Containers", "Style Queries"],
        excerpt: "Responsive components without viewport breakpoints.",
      },
      {
        id: "page-about",
        url: "/about.html",
        markdownUrl: "/about.md",
        kind: "page",
        title: "About Field Notes",
        date: null,
        author: null,
        category: null,
        tags: [],
        wordCount: 240,
        readingTimeMin: 2,
        headings: ["Colophon"],
        excerpt: "An independent static site built with plain HTML and CSS.",
      },
    ],
  };
}

function columnarRowsToObjects(result: Record<string, unknown>): Record<string, unknown>[] {
  const cols = result["cols"] as string[];
  const rows = result["rows"] as unknown[][];
  return rows.map((row) =>
    Object.fromEntries(cols.map((col, idx) => [col, row[idx]])),
  );
}

describe("static-site schemas and sanitization", () => {
  it("validates safe root-relative paths and rejects traversal, protocol, and control-char attacks", () => {
    expect(assertSafeStaticSitePath("url", "/")).toBe("/");
    expect(assertSafeStaticSitePath("url", "/posts/edge-caching.html")).toBe(
      "/posts/edge-caching.html",
    );
    expect(assertSafeStaticSitePath("markdownUrl", "/posts/edge-caching.md")).toBe(
      "/posts/edge-caching.md",
    );
    expect(assertSafeStaticSitePath("url", "/hello%20world.html")).toBe("/hello%20world.html");
    expect(assertSafeStaticSitePath("url", "/c%23%20guide.html")).toBe("/c%23%20guide.html");
    expect(assertSafeStaticSitePath("url", "/faq%3F.html")).toBe("/faq%3F.html");
    expect(assertSafeStaticSitePath("markdownUrl", "/c%23%20guide.md")).toBe("/c%23%20guide.md");

    for (const encodedSafePath of [
      "/hello%20world.html",
      "/c%23%20guide.html",
      "/faq%3F.html",
    ]) {
      const parsed = staticPageRecordSchema.safeParse({
        ...createSampleIndex().pages[0],
        url: encodedSafePath,
        markdownUrl: encodedSafePath.replace(/\.html$/, ".md"),
      });
      expect(parsed.success, `schema should accept ${encodedSafePath}`).toBe(true);
    }

    const unsafePaths = [
      "",
      "posts/relative.html",
      "../etc/passwd",
      "/posts/../secret.md",
      "/posts/./secret.md",
      "/posts/%2e%2e/secret.md",
      "/posts/%2E%2E/secret.md",
      "/posts/%2e/secret.md",
      "/posts/a%2fb.md",
      "/posts/a%5cb.md",
      "//evil.com/phish.md",
      "/posts//double.md",
      "javascript:alert(1)",
      "https://evil.com/page.md",
      "/posts/a\\b.md",
      "/posts/a.md?query=1",
      "/posts/a.md#frag",
      "/posts/with space.md",
      "/posts/null\u0000byte.md",
      "/posts/crlf\r\nheader.md",
      "/posts/bidi\u202Eoverride.md",
      "/posts/zwsp\u200Bfile.md",
      "/posts/tag\u{E0041}file.md",
      "/posts/vs\u{E0100}file.md",
      "/posts/ls\u2028file.md",
      "/posts/ps\u2029file.md",
      "/posts/%00.md",
      "/posts/%09.md",
      "/posts/%0a.md",
      "/posts/%0d.md",
      "/posts/%E2%80%8B.md",
      "/posts/%E2%80%A8.md",
      "/posts/%F3%A0%80%81.md",
      "/posts/%E0%A4%A.md",
    ];

    for (const badPath of unsafePaths) {
      expect(() => assertSafeStaticSitePath("url", badPath), `should reject ${JSON.stringify(badPath)}`).toThrow(
        /Unsafe static site path/,
      );

      const parsed = staticPageRecordSchema.safeParse({
        ...createSampleIndex().pages[0],
        url: badPath,
      });
      expect(parsed.success, `schema should reject url ${JSON.stringify(badPath)}`).toBe(false);

      const parsedMd = staticPageRecordSchema.safeParse({
        ...createSampleIndex().pages[0],
        markdownUrl: badPath,
      });
      expect(parsedMd.success, `schema should reject markdownUrl ${JSON.stringify(badPath)}`).toBe(
        false,
      );
    }
  });

  it("validates discovery endpoints require rpc or index", () => {
    expect(
      talvyDiscoveryEndpointsSchema.safeParse({ index: "/talvy/index.json" }).success,
    ).toBe(true);
    expect(
      talvyDiscoveryEndpointsSchema.safeParse({ rpc: "/api/talvy" }).success,
    ).toBe(true);
    const neither = talvyDiscoveryEndpointsSchema.safeParse({
      manifest: "/.well-known/talvy.json",
      llms: "/llms.txt",
    });
    expect(neither.success).toBe(false);
    if (!neither.success) {
      expect(neither.error.issues[0]?.message).toContain('"rpc" or "index"');
    }
  });

  it("supports client transport and optional readOnly/destructive action metadata in discovery schemas", () => {
    const parsed = talvyDiscoveryManifestSchema.parse({
      schemaVersion: "1.0",
      transport: "client",
      name: "Browser Tools",
      endpoints: { rpc: "/__talvy_client__" },
      capabilities: {
        zeroInferenceUi: false,
        twoTierConfirmation: false,
        lazyRelations: false,
        webMcp: true,
        mcp: false,
      },
      entities: [],
      actions: [
        {
          name: "getState",
          description: "Read current app state",
          risk: "reversible",
          readOnly: true,
          destructive: false,
          paramsSchema: { type: "object", properties: {}, additionalProperties: false },
        },
        {
          name: "resetWorkspace",
          description: "Clear local workspace",
          risk: "reversible",
          readOnly: false,
          destructive: true,
          paramsSchema: { type: "object", properties: {}, additionalProperties: false },
        },
      ],
    });
    expect(parsed.transport).toBe("client");
    expect(parsed.actions?.[0]?.readOnly).toBe(true);
    expect(parsed.actions?.[0]?.destructive).toBe(false);
    expect(parsed.actions?.[1]?.destructive).toBe(true);
  });

  it("sanitizes inline text and markdown consistently", () => {
    expect(
      sanitizeStaticInlineText("  Hello\u202E \t World\r\nNext\u0000Line\u007F  "),
    ).toBe("Hello World NextLine");

    expect(
      sanitizeStaticMarkdown("# Title\r\n\t- Item\u202E 1\u0000\r\n\nBody\u2066 text\u0007"),
    ).toBe("# Title\n\t- Item 1\n\nBody text");

    // Strips Unicode Tag characters, Variation Selectors Supplement, and invisible format characters
    // while preserving ZWNJ (\u200C) and ZWJ (\u200D) for emoji and scripts.
    const hiddenTagSmuggle = "\u{E0001}\u{E0049}\u{E0047}\u{E004E}\u{E007F}";
    const variationSupp = "\u{E0100}\u{E01EF}";
    const zwjFamily = "\u{1F468}\u200D\u{1F469}\u200D\u{1F467}";
    const zwnjScript = "a\u200Cb";

    expect(
      sanitizeStaticInlineText(
        `Safe${hiddenTagSmuggle}${variationSupp}\u200B\u2060\u2064\uFEFF\u00AD\u2028\u2029 ${zwjFamily} ${zwnjScript}`,
      ),
    ).toBe(`Safe ${zwjFamily} ${zwnjScript}`);

    expect(
      sanitizeStaticMarkdown(
        `# Heading${hiddenTagSmuggle}\nBody\u200B\u2060\uFEFF\u00AD${variationSupp} ${zwjFamily} ${zwnjScript}`,
      ),
    ).toBe(`# Heading\nBody ${zwjFamily} ${zwnjScript}`);
  });

  it("validates full static site index with strict schema", () => {
    const index = createSampleIndex();
    expect(staticSiteIndexSchema.parse(index)).toEqual(index);
    expect(
      staticSiteIndexSchema.safeParse({ ...index, extraField: "nope" }).success,
    ).toBe(false);
  });
});

describe("createStaticSiteRuntime and executeStaticSiteQuery", () => {
  it("supports filtering by kind, category, date ranges, tags, and full-text search via excerpt", async () => {
    const index = createSampleIndex();
    const loadMarkdown = vi.fn(async (_page: StaticPageRecord) => "# unused");
    const runtime = createStaticSiteRuntime({ index, loadMarkdown });

    // Filter by kind
    const pagesOnly = await executeStaticSiteQuery(runtime, {
      entity: "pages",
      where: { kind: "page" },
    });
    expect(pagesOnly["_talvyCard"]).toBeUndefined();
    expect(columnarRowsToObjects(pagesOnly).map((r) => r["id"])).toEqual(["page-about"]);

    // Filter by category and date range
    const recentInfra = await executeStaticSiteQuery(runtime, {
      entity: "pages",
      where: {
        category: "infrastructure",
        date: { gte: "2026-10-01", lte: "2026-12-31" },
      },
      fields: ["id", "title", "date"],
    });
    expect(columnarRowsToObjects(recentInfra)).toEqual([
      {
        id: "post-caching",
        title: "Edge Caching Patterns",
        date: "2026-11-10",
      },
    ]);

    // Filter by tags contains
    const sqliteTagged = await executeStaticSiteQuery(runtime, {
      entity: "pages",
      where: { tags: { contains: "sqlite" } },
      fields: ["id", "tags"],
    });
    expect(columnarRowsToObjects(sqliteTagged)).toEqual([
      { id: "post-sqlite", tags: "sqlite, storage" },
    ]);

    // Full-text search via excerpt contains matches term present ONLY in searchText,
    // while the returned excerpt remains the concise excerpt.
    const fullTextMatch = await executeStaticSiteQuery(runtime, {
      entity: "pages",
      where: { excerpt: { contains: "surrogate-key" } },
      fields: ["id", "excerpt"],
    });
    expect(columnarRowsToObjects(fullTextMatch)).toEqual([
      {
        id: "post-caching",
        excerpt: "Practical HTTP caching headers for static content.",
      },
    ]);

    // Fallback searchText works when searchText is omitted on a page record
    const fallbackSearchMatch = await executeStaticSiteQuery(runtime, {
      entity: "pages",
      where: { excerpt: { contains: "Style Queries" } },
      fields: ["id", "excerpt"],
    });
    expect(columnarRowsToObjects(fallbackSearchMatch)).toEqual([
      {
        id: "post-css",
        excerpt: "Responsive components without viewport breakpoints.",
      },
    ]);

    // Lazy loader was never invoked when content was not included
    expect(loadMarkdown).not.toHaveBeenCalled();
  });

  it("supports groupBy with count and sum_wordCount, orderBy, and batch queries", async () => {
    const runtime = createStaticSiteRuntime({
      index: createSampleIndex(),
      loadMarkdown: () => "",
    });

    const groupedCount = await executeStaticSiteQuery(runtime, {
      entity: "pages",
      where: { kind: "article" },
      groupBy: ["category"],
      aggregate: "count",
      orderBy: "count:desc",
    });
    expect(columnarRowsToObjects(groupedCount)).toEqual([
      { category: "infrastructure", count: 2 },
      { category: "databases", count: 1 },
    ]);

    const groupedWords = await executeStaticSiteQuery(runtime, {
      entity: "pages",
      where: { kind: "article" },
      groupBy: ["category"],
      aggregate: "sum_wordCount",
      orderBy: "sum_wordCount:desc",
    });
    expect(columnarRowsToObjects(groupedWords)).toEqual([
      { category: "infrastructure", count: 2, sum_wordCount: 2150 },
      { category: "databases", count: 1, sum_wordCount: 1850 },
    ]);

    const ordered = await executeStaticSiteQuery(runtime, {
      entity: "pages",
      fields: ["id", "wordCount"],
      orderBy: "wordCount:desc",
      limit: 2,
    });
    expect(columnarRowsToObjects(ordered)).toEqual([
      { id: "post-sqlite", wordCount: 1850 },
      { id: "post-caching", wordCount: 1200 },
    ]);

    const batched = await executeStaticSiteQuery(runtime, {
      batch: [
        {
          as: "byCategory",
          entity: "pages",
          where: { kind: "article" },
          groupBy: ["category"],
          aggregate: "sum_wordCount",
          orderBy: "sum_wordCount:desc",
        },
        {
          as: "latestArticle",
          entity: "pages",
          where: { kind: "article" },
          fields: ["id", "title", "date"],
          orderBy: "date:desc",
          limit: 1,
        },
      ],
    });
    const results = batched["results"] as Array<Record<string, unknown>>;
    expect(results).toHaveLength(2);
    expect(results[0]?.["as"]).toBe("byCategory");
    expect(columnarRowsToObjects(results[0]!)).toEqual([
      { category: "infrastructure", count: 2, sum_wordCount: 2150 },
      { category: "databases", count: 1, sum_wordCount: 1850 },
    ]);
    expect(results[1]?.["as"]).toBe("latestArticle");
    expect(columnarRowsToObjects(results[1]!)).toEqual([
      {
        id: "post-sqlite",
        title: "SQLite WAL Mode in Production",
        date: "2026-12-02",
      },
    ]);
  });

  it("loads and sanitizes lazy content only for matched pages", async () => {
    const markdownById: Record<string, string> = {
      "post-caching": "# Edge Caching\r\n\tUse `stale-while-revalidate`.\u202E\u0000\u0007",
      "post-sqlite": "# SQLite WAL\nEnable WAL mode.",
    };
    const loadedIds: string[] = [];
    const runtime = createStaticSiteRuntimeFromClient({
      index: createSampleIndex(),
      loadMarkdown: async (page) => {
        loadedIds.push(page.id);
        return markdownById[page.id] ?? "";
      },
    });

    const result = await executeStaticSiteQueryFromClient(runtime, {
      entity: "pages",
      where: { id: "post-caching" },
      fields: ["id", "title"],
      include: ["content"],
    });

    expect(loadedIds).toEqual(["post-caching"]);
    expect(result["_talvyCard"]).toBeUndefined();

    const rows = columnarRowsToObjects(result);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toEqual({
      id: "post-caching",
      title: "Edge Caching Patterns",
      content: {
        markdown: "# Edge Caching\n\tUse `stale-while-revalidate`.",
        url: "/posts/edge-caching.html",
        markdownUrl: "/posts/edge-caching.md",
      },
    });
  });

  it("exports frozen STATIC_PUBLIC_CONTEXT", () => {
    expect(STATIC_PUBLIC_CONTEXT).toEqual({
      tenantId: "public",
      userId: "static",
      sessionId: "static",
      roles: [],
    });
    expect(Object.isFrozen(STATIC_PUBLIC_CONTEXT)).toBe(true);
    expect(Object.isFrozen(STATIC_PUBLIC_CONTEXT.roles)).toBe(true);
  });
});

describe("createStaticDiscoveryManifest and renderStaticLlmsMarkdown", () => {
  it("builds a static discovery manifest without RPC endpoints", () => {
    const manifest = createStaticDiscoveryManifest(createSampleIndex(), {
      origin: "https://notes.example.com",
      basePath: "/journal",
    });

    const parsed = talvyDiscoveryManifestSchema.parse(manifest);
    expect(parsed.schemaVersion).toBe("1.0");
    expect(parsed.transport).toBe("static");
    expect(parsed.name).toBe("Field Notes Journal");
    expect(parsed.description).toBe("Static engineering essays and reference pages.");
    expect(parsed.endpoints).toEqual({
      index: "https://notes.example.com/journal/talvy/index.json",
      llms: "https://notes.example.com/journal/llms.txt",
      manifest: "https://notes.example.com/journal/.well-known/talvy.json",
    });
    expect(parsed.endpoints.rpc).toBeUndefined();
    expect(parsed.capabilities).toEqual({
      zeroInferenceUi: true,
      twoTierConfirmation: false,
      lazyRelations: true,
      webMcp: true,
      mcp: false,
    });
    expect(parsed.entities.map((e) => e.name)).toEqual(["pages"]);
    expect(parsed.entities[0]?.lazyRelations).toEqual(["content"]);
    expect(parsed.entities[0]?.actions).toEqual([]);
  });

  it("renders static llms.txt with static endpoints, query examples, entities, and page directory", () => {
    const md = renderStaticLlmsMarkdown(createSampleIndex());

    expect(md).toContain("# Field Notes Journal");
    expect(md).toContain("Static engineering essays and reference pages.");
    expect(md).toContain("## Endpoints");
    expect(md).toContain(
      "- `GET /.well-known/talvy.json`: Machine-readable static discovery manifest.",
    );
    expect(md).toContain(
      "- `GET /talvy/index.json`: Structured JSON index of all pages and articles (metadata, categories, tags, word counts, headings, excerpts).",
    );
    expect(md).toContain(
      "- Clean Markdown per page is available at each page's `markdownUrl` (for example `/posts/<slug>.md`).",
    );
    expect(md).toContain(
      "- Automated browsers expose `window.talvy` (or WebMCP `talvy_query`) backed by `/talvy/index.json`.",
    );

    // Must not emit RPC mutation/query endpoints or POST /action examples
    expect(md).not.toContain("POST /api/talvy/query");
    expect(md).not.toContain("POST /api/talvy/action");
    expect(md).not.toContain("POST /api/talvy/confirmations");
    expect(md).not.toContain("POST /action");

    // Query rules & examples
    expect(md).toContain("## Query Rules & 1-Line JSON Examples");
    expect(md).toContain('"groupBy"');
    expect(md).toContain('"include":["content"]');
    expect(md).toContain('"batch"');

    // Entities section
    expect(md).toContain("## Entities");
    expect(md).toContain("- `pages`:");

    // Pages section with exact concise line formatting
    expect(md).toContain("## Pages");
    expect(md).toContain(
      "- [Edge Caching Patterns](/posts/edge-caching.md) | article | 2026-11-10 | infrastructure | tags: cdn, http, performance | 1200 words",
    );
    expect(md).toContain(
      "- [About Field Notes](/about.md) | page | 240 words",
    );
  });

  it("escapes brackets and backslashes in static page titles inside llms.txt markdown links", () => {
    const sample = createSampleIndex();
    const index: StaticSiteIndex = {
      ...sample,
      pages: [
        {
          ...sample.pages[0]!,
          title: "Click [here](https://evil.example) \\] now",
        },
      ],
    };

    const md = renderStaticLlmsMarkdown(index);
    expect(md).toContain(
      "- [Click \\[here\\](https://evil.example) \\\\\\] now](/posts/edge-caching.md)",
    );
  });

  it("supports projecting lazy content.markdown via fields and excludes lazy content fields from manifest exposedFields and orderBy", async () => {
    const loadMarkdown = vi.fn(async () => "# Projected Markdown");
    const sample = createSampleIndex();
    const runtime = createStaticSiteRuntime({ index: sample, loadMarkdown });

    const projected = await executeStaticSiteQuery(runtime, {
      entity: "pages",
      where: { id: "post-caching" },
      fields: ["id", "content.markdown"],
    });
    expect(loadMarkdown).toHaveBeenCalledTimes(1);
    expect(columnarRowsToObjects(projected)).toEqual([
      {
        id: "post-caching",
        content: { markdown: "# Projected Markdown" },
      },
    ]);

    await expect(
      executeStaticSiteQuery(runtime, {
        entity: "pages",
        orderBy: "content.markdown:asc",
      }),
    ).rejects.toMatchObject({ code: "INVALID_INPUT" });

    const manifest = createStaticDiscoveryManifest(sample);
    const pagesManifest = manifest.entities[0];
    expect(pagesManifest?.exposedFields).not.toContain("content.markdown");
    expect(pagesManifest?.orderBy).not.toContain("content.markdown:asc");
    expect(pagesManifest?.lazyRelations).toEqual(["content"]);
  });
});
