import { z } from "zod";
import { omitCard } from "./card.js";
import type { TalvyDiscoveryManifest } from "./discovery-schema.js";
import {
  createDiscoveryManifest,
  renderLlmsMarkdown,
  resolveDiscoveryPaths,
} from "./discovery.js";
import { TalvyError } from "./errors.js";
import { createMemorySessionStore } from "./memory-store.js";
import { createTalvyRuntime, type TalvyRuntime } from "./runtime.js";
import { createSourceEntity } from "./source-entity.js";
import type { TalvyContext } from "./types.js";

const BIDI_CONTROL_PATTERN = /\p{Bidi_Control}/gu;
const BIDI_CONTROL_TEST_PATTERN = /\p{Bidi_Control}/u;
const INVISIBLE_FORMAT_PATTERN =
  /[\u00ad\u200b\u2060-\u2064\ufeff\u{e0000}-\u{e007f}\u{e0100}-\u{e01ef}]/gu;
const INVISIBLE_FORMAT_TEST_PATTERN =
  /[\u00ad\u200b\u2060-\u2064\ufeff\u{e0000}-\u{e007f}\u{e0100}-\u{e01ef}]/u;
const INLINE_CONTROL_PATTERN = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g;
const INLINE_CONTROL_TEST_PATTERN = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/;
const MARKDOWN_CONTROL_PATTERN = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g;
const WHITESPACE_PATTERN = /\s/;
const DECODED_DISALLOWED_WHITESPACE_PATTERN = /[^\S ]/;

export const STATIC_SITE_INDEX_VERSION = "1.0" as const;

export const STATIC_PUBLIC_CONTEXT: TalvyContext = Object.freeze({
  tenantId: "public",
  userId: "static",
  sessionId: "static",
  roles: Object.freeze([]),
});

/** Strips Unicode Bidi, invisible format/tag characters, and ASCII/C1/line control characters, collapses whitespace, and trims. */
export function sanitizeStaticInlineText(value: string): string {
  return value
    .replace(BIDI_CONTROL_PATTERN, "")
    .replace(INVISIBLE_FORMAT_PATTERN, "")
    .replace(/[\r\n\t]+/g, " ")
    .replace(INLINE_CONTROL_PATTERN, "")
    .replace(/\s+/g, " ")
    .trim();
}

/** Strips Unicode Bidi, invisible format/tag characters, and ASCII/C1 control characters (preserving `\n` and `\t`) and normalizes `\r\n` to `\n`. */
export function sanitizeStaticMarkdown(value: string): string {
  return value
    .replace(/\r\n/g, "\n")
    .replace(BIDI_CONTROL_PATTERN, "")
    .replace(INVISIBLE_FORMAT_PATTERN, "")
    .replace(MARKDOWN_CONTROL_PATTERN, "");
}

/** Validates a root-relative static site path, rejecting traversal, protocol-relative, and control characters. */
export function assertSafeStaticSitePath(label: string, value: string): string {
  if (
    value === "" ||
    !value.startsWith("/") ||
    value.startsWith("//") ||
    value.includes("//") ||
    value.includes("\\") ||
    value.includes("?") ||
    value.includes("#") ||
    WHITESPACE_PATTERN.test(value) ||
    BIDI_CONTROL_TEST_PATTERN.test(value) ||
    INVISIBLE_FORMAT_TEST_PATTERN.test(value) ||
    INLINE_CONTROL_TEST_PATTERN.test(value)
  ) {
    throw new TalvyError("INVALID_INPUT", `Unsafe static site path for "${label}"`);
  }

  for (const segment of value.split("/")) {
    if (segment === "." || segment === ".." || segment.includes("/") || segment.includes("\\")) {
      throw new TalvyError("INVALID_INPUT", `Unsafe static site path for "${label}"`);
    }
    let decoded: string;
    try {
      decoded = decodeURIComponent(segment);
    } catch {
      throw new TalvyError("INVALID_INPUT", `Unsafe static site path for "${label}"`);
    }
    if (
      decoded === "." ||
      decoded === ".." ||
      decoded.includes("/") ||
      decoded.includes("\\") ||
      DECODED_DISALLOWED_WHITESPACE_PATTERN.test(decoded) ||
      BIDI_CONTROL_TEST_PATTERN.test(decoded) ||
      INVISIBLE_FORMAT_TEST_PATTERN.test(decoded) ||
      INLINE_CONTROL_TEST_PATTERN.test(decoded)
    ) {
      throw new TalvyError("INVALID_INPUT", `Unsafe static site path for "${label}"`);
    }
  }

  return value;
}

function safeStaticSitePathSchema(label: string) {
  return z
    .string()
    .min(1)
    .refine(
      (value) => {
        try {
          assertSafeStaticSitePath(label, value);
          return true;
        } catch {
          return false;
        }
      },
      { message: `Unsafe static site path for "${label}"` },
    );
}

export const staticPageKindSchema = z.enum(["article", "page"]);

export const staticPageRecordSchema = z.strictObject({
  id: z.string().min(1),
  url: safeStaticSitePathSchema("url"),
  markdownUrl: safeStaticSitePathSchema("markdownUrl"),
  kind: staticPageKindSchema,
  title: z.string().min(1),
  date: z.string().nullable(),
  author: z.string().nullable(),
  category: z.string().nullable(),
  tags: z.array(z.string()),
  wordCount: z.number().int().min(0),
  readingTimeMin: z.number().int().min(0),
  headings: z.array(z.string()),
  excerpt: z.string(),
  searchText: z.string().exactOptional(),
});

export const staticSiteIndexSchema = z.strictObject({
  schemaVersion: z.literal(STATIC_SITE_INDEX_VERSION),
  name: z.string().min(1),
  description: z.string().exactOptional(),
  origin: z.string().exactOptional(),
  basePath: z.string().exactOptional(),
  generatedAt: z.string().min(1),
  pages: z.array(staticPageRecordSchema),
});

export type StaticPageKind = z.infer<typeof staticPageKindSchema>;
export type StaticPageRecord = z.infer<typeof staticPageRecordSchema>;
export type StaticSiteIndex = z.infer<typeof staticSiteIndexSchema>;

export interface CreateStaticSiteRuntimeOptions {
  readonly index: StaticSiteIndex;
  readonly loadMarkdown: (page: StaticPageRecord) => Promise<string> | string;
}

export interface StaticDiscoveryOptions {
  readonly origin?: string;
  readonly basePath?: string;
  readonly indexPath?: string;
  readonly manifestPath?: string;
  readonly llmsPath?: string;
}

/** Creates an in-memory Talvy runtime backed by a validated static site index and lazy Markdown loader. */
export function createStaticSiteRuntime(
  options: CreateStaticSiteRuntimeOptions,
): TalvyRuntime<TalvyContext> {
  const parsedIndex = staticSiteIndexSchema.parse(options.index);
  const pagesById = new Map<string, StaticPageRecord>(
    parsedIndex.pages.map((page) => [page.id, page]),
  );

  const pageRows = parsedIndex.pages.map((page) => ({
    id: page.id,
    url: page.url,
    markdownUrl: page.markdownUrl,
    kind: page.kind,
    title: page.title,
    date: page.date,
    author: page.author,
    category: page.category,
    tags: page.tags.join(", "),
    wordCount: page.wordCount,
    readingTimeMin: page.readingTimeMin,
    headings: page.headings.join(" | "),
    excerpt: page.excerpt,
    searchText:
      page.searchText ??
      [page.title, page.headings.join(" "), page.tags.join(" "), page.excerpt].join(" "),
  }));

  const pagesEntity = createSourceEntity({
    name: "pages",
    access: "public",
    description:
      'Site pages and articles filtered by kind (article, page). Filter excerpt with contains for full-text search across page bodies; pass include:["content"] to read clean Markdown.',
    key: "id",
    schema: z.object({
      id: z.string(),
      kind: staticPageKindSchema,
      category: z.string().nullable(),
      title: z.string(),
      date: z.string().nullable(),
      author: z.string().nullable(),
      tags: z.string(),
      wordCount: z.number().int(),
      readingTimeMin: z.number().int(),
      headings: z.string(),
      url: z.string(),
      markdownUrl: z.string(),
      content: z.object({
        markdown: z.string(),
        url: z.string(),
        markdownUrl: z.string(),
      }),
    }),
    expose: [
      "id",
      "kind",
      "category",
      "title",
      "date",
      "author",
      "tags",
      "wordCount",
      "readingTimeMin",
      "headings",
      "url",
      "markdownUrl",
    ],
    computed: {
      excerpt: {
        schema: z.string(),
        from: ["excerpt"],
        compute: (raw) => String(raw["excerpt"] ?? ""),
        mapFilter: {
          column: "searchText",
          toSourceValue: (value) => value,
        },
      },
    },
    relations: {
      content: {
        access: "public",
        lazy: true,
        cardinality: "one",
        expose: ["markdown", "url", "markdownUrl"],
        maxItemsPerParent: 1,
      },
    },
    defaultOrderBy: { field: "date", direction: "desc" },
    defaultLimit: 20,
    maxRows: 100,
    filters: {
      id: ["eq", "in", "contains"],
      url: ["eq", "contains"],
      kind: ["eq", "in"],
      title: ["eq", "contains"],
      date: ["eq", "gt", "gte", "lt", "lte", "isNull"],
      author: ["eq", "in", "contains", "isNull"],
      category: ["eq", "in", "contains", "isNull"],
      tags: ["contains"],
      wordCount: ["eq", "gt", "gte", "lt", "lte"],
      readingTimeMin: ["eq", "gt", "gte", "lt", "lte"],
      headings: ["contains"],
      excerpt: ["contains"],
    },
    source: {
      list: async () => pageRows,
      expand: async ({ relation, parentIds }) => {
        if (relation !== "content") {
          return {};
        }
        const entries = await Promise.all(
          parentIds.map(async (parentId) => {
            const page = pagesById.get(String(parentId));
            if (page === undefined) {
              return null;
            }
            const rawMarkdown = await options.loadMarkdown(page);
            return [
              page.id,
              {
                markdown: sanitizeStaticMarkdown(rawMarkdown),
                url: page.url,
                markdownUrl: page.markdownUrl,
              },
            ] as const;
          }),
        );
        return Object.fromEntries(entries.filter((entry) => entry !== null));
      },
    },
  });

  return createTalvyRuntime({
    entities: [pagesEntity],
    store: createMemorySessionStore(),
  });
}

/** Builds a static-transport discovery manifest (`/.well-known/talvy.json`) from a static site index. */
export function createStaticDiscoveryManifest(
  index: StaticSiteIndex,
  options?: StaticDiscoveryOptions,
): TalvyDiscoveryManifest {
  const parsedIndex = staticSiteIndexSchema.parse(index);
  const runtime = createStaticSiteRuntime({
    index: parsedIndex,
    loadMarkdown: () => "",
  });
  const origin = options?.origin ?? parsedIndex.origin;
  const basePath = options?.basePath ?? parsedIndex.basePath;
  const paths = resolveDiscoveryPaths({
    ...(origin !== undefined ? { origin } : {}),
    ...(basePath !== undefined ? { basePath } : {}),
    ...(options?.indexPath !== undefined ? { indexPath: options.indexPath } : {}),
    ...(options?.manifestPath !== undefined ? { manifestPath: options.manifestPath } : {}),
    ...(options?.llmsPath !== undefined ? { llmsPath: options.llmsPath } : {}),
    mcpPath: null,
    serverCardPath: null,
  });

  return createDiscoveryManifest(runtime, {
    name: parsedIndex.name,
    ...(parsedIndex.description !== undefined ? { description: parsedIndex.description } : {}),
    transport: "static",
    endpoints: {
      index: paths.index,
      llms: paths.llms,
      manifest: paths.manifest,
    },
  });
}

/** Renders a static-transport `/llms.txt` capability card and page directory from a static site index. */
export function renderStaticLlmsMarkdown(
  index: StaticSiteIndex,
  options?: StaticDiscoveryOptions,
): string {
  const parsedIndex = staticSiteIndexSchema.parse(index);
  const runtime = createStaticSiteRuntime({
    index: parsedIndex,
    loadMarkdown: () => "",
  });
  const origin = options?.origin ?? parsedIndex.origin;
  const basePath = options?.basePath ?? parsedIndex.basePath;

  return renderLlmsMarkdown(runtime, STATIC_PUBLIC_CONTEXT, {
    name: parsedIndex.name,
    ...(parsedIndex.description !== undefined ? { description: parsedIndex.description } : {}),
    ...(origin !== undefined ? { origin } : {}),
    ...(basePath !== undefined ? { basePath } : {}),
    ...(options?.indexPath !== undefined ? { indexPath: options.indexPath } : {}),
    ...(options?.manifestPath !== undefined ? { manifestPath: options.manifestPath } : {}),
    ...(options?.llmsPath !== undefined ? { llmsPath: options.llmsPath } : {}),
    mcpPath: null,
    serverCardPath: null,
    transport: "static",
    staticPages: parsedIndex.pages,
  });
}

/** Executes a `talvy_query` request against a static site runtime and returns a plain JSON-serializable object. */
export async function executeStaticSiteQuery(
  runtime: TalvyRuntime<TalvyContext>,
  request: Readonly<Record<string, unknown>>,
): Promise<Record<string, unknown>> {
  const rawResult = await runtime.callTool(STATIC_PUBLIC_CONTEXT, "talvy_query", request);
  const withoutCard = omitCard(rawResult);
  return JSON.parse(
    JSON.stringify(withoutCard, (_key, value: unknown) =>
      typeof value === "bigint" ? value.toString() : value,
    ),
  ) as Record<string, unknown>;
}
