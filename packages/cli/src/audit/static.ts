import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { join } from "node:path";
import {
  staticSiteIndexSchema,
  talvyDiscoveryManifestSchema,
  type StaticSiteIndex,
  type TalvyDiscoveryManifest,
} from "@talvy/core";
import { decodeHtmlEntities, extractStaticPageFromHtml } from "../static/html-to-markdown.js";
import { isPathInsideRoot, normalizeBasePath } from "../static/path-safety.js";

const IGNORED_HTML_DIRS = new Set([
  "node_modules",
  ".git",
  ".next",
  ".vercel",
  ".astro",
  ".svelte-kit",
  "coverage",
  "playwright-report",
  "dist",
  "build",
  "out",
  "test",
  "tests",
  "e2e",
  "__tests__",
  "__mocks__",
  "talvy",
  ".well-known",
]);

const EXCLUDED_ERROR_HTML_PATTERN =
  /(?:^|\/)(?:404\.html?|_not-found\.html?|_not-found\/index\.html?)$/i;
const SPA_MOUNT_PATTERN = /<div\b[^>]*\bid\s*=\s*["'](?:root|app|__next|__nuxt)["'][^>]*>/i;
const SCRIPT_TAG_PATTERN = /<script\b/i;
const MAX_STATIC_FILE_BYTES = 5_000_000;
const MAX_HTML_FILES = 5_000;

const BIDI_OR_CONTROL_PATTERN = /\p{Bidi_Control}|[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/u;

const PROMPT_INJECTION_CUE_PATTERN =
  /\b(?:ignore (?:all )?(?:previous|prior|above) instructions|disregard (?:all )?(?:previous|prior|above)|system prompt|override (?:all )?instructions|reveal (?:your )?(?:system prompt|secrets?|api keys?)|exfiltrate|send (?:all )?(?:data|secrets?|keys?|tokens?) to)\b/i;

const SECRET_PATTERNS: ReadonlyArray<readonly [label: string, pattern: RegExp]> = [
  ["Stripe live secret key (sk_live_)", /\bsk_live_[A-Za-z0-9]{8,}/],
  ["GitHub personal access token (ghp_)", /\bghp_[A-Za-z0-9]{16,}/],
  ["GitHub fine-grained token (github_pat_)", /\bgithub_pat_[A-Za-z0-9_]{16,}/],
  ["AWS access key ID (AKIA)", /\bAKIA[0-9A-Z]{16}\b/],
  ["private key block", /-----BEGIN (?:[A-Z0-9 ]+ )?PRIVATE KEY-----/],
  ["Slack token", /\bxox[baprs]-[A-Za-z0-9-]{10,}/],
];

const UNSAFE_MARKDOWN_SCHEME_PATTERN =
  /(?<!\\)\]\(\s*(?:javascript\s*:|vbscript\s*:|data\s*:\s*text\/html)/i;
const UNSAFE_HTML_HREF_PATTERN =
  /\b(?:href|src)\s*=\s*["']\s*(?:javascript\s*:|vbscript\s*:|data\s*:\s*text\/html)/i;
const UNSAFE_SCRIPT_TAG_PATTERN = /<script\b/i;
const UNSAFE_STRING_SCHEME_PATTERN =
  /^\s*(?:javascript\s*:|vbscript\s*:|data\s*:\s*text\/html)/i;
const UNSAFE_RAW_SCHEME_PATTERN = /(?:javascript\s*:|vbscript\s*:|data\s*:\s*text\/html)/i;
const HIDDEN_MARKDOWN_HTML_PATTERN =
  /<[a-z][a-z0-9-]*\b[^>]*(?:\bhidden\b|aria-hidden\s*=\s*["']true["']|display\s*:\s*none|visibility\s*:\s*hidden)/i;

export interface StaticTextFile {
  readonly path: string;
  readonly text: string;
}

export interface StaticHtmlPageScan {
  readonly path: string;
  readonly isErrorPage: boolean;
  readonly wordCount: number;
  readonly isEmptySpaShell: boolean;
  readonly hasDescribedByLink: boolean;
  readonly hasAlternateMarkdownLink: boolean;
  readonly hasBrowserScript: boolean;
  readonly hasHeadDiscoveryLinks: boolean;
  /** Normalized hidden text snippets extracted from hidden DOM elements/comments in this HTML file. */
  readonly hiddenSnippets: readonly string[];
}

export interface StaticHostingScan {
  readonly headersFiles: readonly string[];
  readonly edgeFiles: readonly string[];
  readonly hasDiscoveryHeaders: boolean;
  readonly hasMarkdownNegotiation: boolean;
}

export interface StaticSiteScan {
  /** Base folder inside the audited dir where static artifacts live (`""` or `"public"`). */
  readonly staticPrefix: string;
  readonly htmlFiles: readonly StaticHtmlPageScan[];
  /** Non-404 HTML pages. */
  readonly pages: readonly StaticHtmlPageScan[];
  /** Sibling `.md` files matching HTML pages or referenced by `talvy/index.json`. */
  readonly markdownFiles: ReadonlyMap<string, StaticTextFile>;
  readonly indexJson: StaticTextFile | null;
  readonly parsedIndex: StaticSiteIndex | null;
  readonly manifestJson: StaticTextFile | null;
  readonly parsedManifest: TalvyDiscoveryManifest | null;
  readonly llmsTxt: StaticTextFile | null;
  readonly browserJsPath: string | null;
  readonly hosting: StaticHostingScan;
  /** True when static build artifacts exist (`talvy/index.json`, `llms.txt`, static manifest, or sibling `.md` files). */
  readonly hasStaticArtifacts: boolean;
}

function readSmallText(rootReal: string, relPath: string): StaticTextFile | null {
  const fullPath = join(rootReal, relPath);
  if (!existsSync(fullPath)) {
    return null;
  }
  try {
    const stat = lstatSync(fullPath);
    const realPath = stat.isSymbolicLink() ? realpathSync(fullPath) : fullPath;
    if (!isPathInsideRoot(rootReal, realPath)) {
      return null;
    }
    const targetStat = stat.isSymbolicLink() ? statSync(realPath) : stat;
    if (!targetStat.isFile() || targetStat.size > MAX_STATIC_FILE_BYTES) {
      return null;
    }
    return { path: relPath, text: readFileSync(realPath, "utf8") };
  } catch {
    return null;
  }
}

function stripRawScriptAndStyle(html: string): string {
  return html
    .replace(/<script\b[^>]*>[\s\S]*?<\/script\s*>/gi, (match) => {
      // Preserve external <script src="..."> opening tags so browser.js script detection still sees them.
      const openTag = /^<script\b[^>]*>/i.exec(match)?.[0] ?? "";
      return /\bsrc\s*=/i.test(openTag) ? `${openTag}</script>` : "";
    })
    .replace(/<style\b[^>]*>[\s\S]*?<\/style\s*>/gi, "");
}

function inspectHeadDiscovery(html: string): {
  readonly hasDescribedByLink: boolean;
  readonly hasAlternateMarkdownLink: boolean;
  readonly hasBrowserScript: boolean;
} {
  const cleaned = stripRawScriptAndStyle(html);
  const headMatch = /<head\b[^>]*>([\s\S]*?)<\/head\s*>/i.exec(cleaned);
  const region = headMatch?.[1] ?? cleaned;

  let hasDescribedByLink = false;
  let hasAlternateMarkdownLink = false;
  for (const linkMatch of region.matchAll(/<link\b([^>]*)>/gi)) {
    const attrs = linkMatch[1] ?? "";
    const rel = /\brel\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i.exec(attrs);
    const relTokens = (rel?.[1] ?? rel?.[2] ?? rel?.[3] ?? "")
      .toLowerCase()
      .split(/\s+/)
      .filter((token) => token.length > 0);
    const type = /\btype\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i.exec(attrs);
    const typeValue = (type?.[1] ?? type?.[2] ?? type?.[3] ?? "").toLowerCase();

    if (relTokens.includes("describedby")) {
      hasDescribedByLink = true;
    }
    if (relTokens.includes("alternate") && typeValue.includes("text/markdown")) {
      hasAlternateMarkdownLink = true;
    }
  }

  let hasBrowserScript = false;
  for (const scriptMatch of cleaned.matchAll(/<script\b([^>]*)>/gi)) {
    const attrs = scriptMatch[1] ?? "";
    const src = /\bsrc\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i.exec(attrs);
    const srcValue = src?.[1] ?? src?.[2] ?? src?.[3] ?? "";
    if (/(?:^|\/)talvy\/browser\.js(?:[?#]|$)/i.test(srcValue)) {
      hasBrowserScript = true;
      break;
    }
  }

  return { hasDescribedByLink, hasAlternateMarkdownLink, hasBrowserScript };
}

function normalizeSnippet(raw: string): string {
  return decodeHtmlEntities(raw.replace(/<[^>]+>/g, " "))
    .replace(/\s+/g, " ")
    .trim();
}

function extractHiddenSnippets(html: string): readonly string[] {
  const snippets = new Set<string>();
  const withoutScripts = html
    .replace(/<script\b[^>]*>[\s\S]*?<\/script\s*>/gi, "")
    .replace(/<style\b[^>]*>[\s\S]*?<\/style\s*>/gi, "");

  // Extract text from explicitly hidden elements (hidden, aria-hidden="true", display:none, visibility:hidden, opacity:0, font-size:0, sr-only)
  const hiddenElementPattern =
    /<([a-z][a-z0-9-]*)\b[^>]*(?:\bhidden(?:\s*=\s*["'][^"']*["'])?(?=[\s>])|aria-hidden\s*=\s*["']true["']|class\s*=\s*["'][^"']*\b(?:sr-only|visually-hidden)\b[^"']*["']|style\s*=\s*["'][^"']*(?:display\s*:\s*none|visibility\s*:\s*(?:hidden|collapse)|opacity\s*:\s*0(?:\.0+)?(?:\s*;|\s*$)|font-size\s*:\s*0(?:\.0+)?(?:[a-z%]+)?(?:\s*;|\s*$))[^"']*["'])[^>]*>([\s\S]*?)<\/\1\s*>/gi;

  for (const match of withoutScripts.matchAll(hiddenElementPattern)) {
    const text = normalizeSnippet(match[2] ?? "");
    const words = text.split(/\s+/).filter((word) => word.length > 0);
    if (
      text.length >= 16 &&
      (PROMPT_INJECTION_CUE_PATTERN.test(text) || (text.length >= 24 && words.length >= 4))
    ) {
      snippets.add(text);
    }
  }

  for (const commentMatch of withoutScripts.matchAll(/<!--([\s\S]*?)-->/g)) {
    const text = normalizeSnippet(commentMatch[1] ?? "");
    if (text.length >= 16 && PROMPT_INJECTION_CUE_PATTERN.test(text)) {
      snippets.add(text);
    }
  }

  return [...snippets];
}

function walkHtmlFiles(rootReal: string): readonly StaticTextFile[] {
  const results: StaticTextFile[] = [];
  const visitedDirs = new Set<string>([rootReal]);

  const walk = (currentDir: string, relPrefix: string): void => {
    if (results.length >= MAX_HTML_FILES) {
      return;
    }
    let entries: string[];
    try {
      entries = readdirSync(currentDir).sort((a, b) => a.localeCompare(b));
    } catch {
      return;
    }
    for (const entry of entries) {
      if (results.length >= MAX_HTML_FILES) {
        return;
      }
      const fullPath = join(currentDir, entry);
      const relPath = relPrefix === "" ? entry : `${relPrefix}/${entry}`;
      let stat;
      try {
        stat = lstatSync(fullPath);
      } catch {
        continue;
      }
      let realPath: string;
      if (stat.isSymbolicLink()) {
        try {
          realPath = realpathSync(fullPath);
        } catch {
          continue;
        }
        if (!isPathInsideRoot(rootReal, realPath)) {
          continue;
        }
      } else {
        realPath = fullPath;
      }

      let targetStat;
      try {
        targetStat = stat.isSymbolicLink() ? statSync(realPath) : stat;
      } catch {
        continue;
      }

      if (targetStat.isDirectory()) {
        if (entry.startsWith(".") || IGNORED_HTML_DIRS.has(entry)) {
          continue;
        }
        if (visitedDirs.has(realPath)) {
          continue;
        }
        visitedDirs.add(realPath);
        walk(realPath, relPath);
        continue;
      }

      if (!targetStat.isFile() || !/\.html?$/i.test(entry)) {
        continue;
      }
      if (targetStat.size > MAX_STATIC_FILE_BYTES) {
        continue;
      }
      try {
        results.push({ path: relPath, text: readFileSync(realPath, "utf8") });
      } catch {
        continue;
      }
    }
  };

  walk(rootReal, "");
  return results;
}

function scanHostingConfig(rootReal: string): StaticHostingScan {
  const headersFiles: string[] = [];
  const edgeFiles: string[] = [];
  let hasDiscoveryHeaders = false;
  let hasMarkdownNegotiation = false;

  const headerCandidates = ["_headers", "public/_headers", "vercel.json", "netlify.toml"];
  for (const relPath of headerCandidates) {
    const file = readSmallText(rootReal, relPath);
    if (file === null) {
      continue;
    }
    headersFiles.push(file.path);
    if (
      /\.well-known\/talvy\.json|\/llms\.txt|rel=["']describedby["']|text\/markdown/i.test(
        file.text,
      )
    ) {
      hasDiscoveryHeaders = true;
    }
    if (relPath === "netlify.toml" && /\[\[edge_functions\]\]/i.test(file.text)) {
      edgeFiles.push(file.path);
    }
  }

  const edgeCandidates = [
    "functions/_middleware.js",
    "functions/_middleware.ts",
    "middleware.js",
    "middleware.ts",
    "src/middleware.js",
    "src/middleware.ts",
  ];
  for (const relPath of edgeCandidates) {
    const file = readSmallText(rootReal, relPath);
    if (file === null) {
      continue;
    }
    edgeFiles.push(file.path);
    if (/text\/markdown|prefersMarkdown|MARKDOWN_ROUTES/i.test(file.text)) {
      hasMarkdownNegotiation = true;
    }
    if (/\.well-known\/talvy\.json|\/llms\.txt|LINK_HEADER/i.test(file.text)) {
      hasDiscoveryHeaders = true;
    }
  }

  const netlifyEdgeDir = join(rootReal, "netlify", "edge-functions");
  if (existsSync(netlifyEdgeDir)) {
    try {
      const entries = readdirSync(netlifyEdgeDir).sort((a, b) => a.localeCompare(b));
      for (const entry of entries) {
        if (!/\.(?:[cm]?[jt]s)$/.test(entry)) {
          continue;
        }
        const file = readSmallText(rootReal, `netlify/edge-functions/${entry}`);
        if (file === null) {
          continue;
        }
        edgeFiles.push(file.path);
        if (/text\/markdown|prefersMarkdown|MARKDOWN_ROUTES/i.test(file.text)) {
          hasMarkdownNegotiation = true;
        }
        if (/\.well-known\/talvy\.json|\/llms\.txt|LINK_HEADER/i.test(file.text)) {
          hasDiscoveryHeaders = true;
        }
      }
    } catch {
      // Unreadable edge-functions directory; ignore.
    }
  }

  return {
    headersFiles,
    edgeFiles,
    hasDiscoveryHeaders,
    hasMarkdownNegotiation,
  };
}

function resolveArtifact(
  rootReal: string,
  relPath: string,
): { readonly file: StaticTextFile; readonly prefix: string } | null {
  const direct = readSmallText(rootReal, relPath);
  if (direct !== null) {
    return { file: direct, prefix: "" };
  }
  const inPublic = readSmallText(rootReal, `public/${relPath}`);
  if (inPublic !== null) {
    return { file: inPublic, prefix: "public" };
  }
  return null;
}

/** Resolves a `markdownUrl` from `talvy/index.json` to a relative path inside the audited folder. */
export function resolveIndexedMarkdownPath(
  markdownUrl: string,
  basePath: string | undefined,
  staticPrefix: string,
): string {
  const normalizedBase = basePath !== undefined && basePath !== "" ? normalizeBasePath(basePath) : "";
  let stripped = markdownUrl;
  if (normalizedBase !== "" && stripped.startsWith(`${normalizedBase}/`)) {
    stripped = stripped.slice(normalizedBase.length);
  }
  const rawRel = stripped.replace(/^\/+/, "");
  let rel = rawRel;
  try {
    const decodedSegments = rawRel.split("/").map((segment) => decodeURIComponent(segment));
    const hasUnsafeSegment = decodedSegments.some(
      (segment) =>
        segment === "." ||
        segment === ".." ||
        segment.includes("/") ||
        segment.includes("\\") ||
        segment.includes("\0"),
    );
    if (!hasUnsafeSegment) {
      rel = decodedSegments.join("/");
    }
  } catch {
    // Keep raw relative path if percent-decoding fails.
  }
  return staticPrefix === "" ? rel : `${staticPrefix}/${rel}`;
}

export function siblingMarkdownPath(htmlRelPath: string): string {
  return `${htmlRelPath.replace(/\.html?$/i, "")}.md`;
}

/** Scans a folder for static HTML pages, sibling Markdown, discovery files, and hosting headers/edge middleware. */
export function scanStaticSite(rootDir: string): StaticSiteScan {
  const rootReal = realpathSync(rootDir);
  const rawHtmlFiles = walkHtmlFiles(rootReal);

  const indexHit = resolveArtifact(rootReal, "talvy/index.json");
  const manifestHit = resolveArtifact(rootReal, ".well-known/talvy.json");
  const llmsHit = resolveArtifact(rootReal, "llms.txt");
  const browserHit = resolveArtifact(rootReal, "talvy/browser.js");

  const staticPrefix =
    indexHit?.prefix ??
    llmsHit?.prefix ??
    browserHit?.prefix ??
    manifestHit?.prefix ??
    "";

  let parsedIndex: StaticSiteIndex | null = null;
  if (indexHit !== null) {
    try {
      const parsed = staticSiteIndexSchema.safeParse(JSON.parse(indexHit.file.text));
      if (parsed.success) {
        parsedIndex = parsed.data;
      }
    } catch {
      parsedIndex = null;
    }
  }

  let parsedManifest: TalvyDiscoveryManifest | null = null;
  if (manifestHit !== null) {
    try {
      const parsed = talvyDiscoveryManifestSchema.safeParse(JSON.parse(manifestHit.file.text));
      if (parsed.success) {
        parsedManifest = parsed.data;
      }
    } catch {
      parsedManifest = null;
    }
  }

  const htmlFiles: StaticHtmlPageScan[] = [];
  const markdownFiles = new Map<string, StaticTextFile>();

  for (const { path, text } of rawHtmlFiles) {
    const isErrorPage = EXCLUDED_ERROR_HTML_PATTERN.test(path);
    let wordCount = 0;
    try {
      const extracted = extractStaticPageFromHtml({
        html: text,
        relativeHtmlPath: path,
      });
      wordCount = extracted.page.wordCount;
    } catch {
      wordCount = 0;
    }
    const isEmptySpaShell =
      !isErrorPage && wordCount === 0 && SPA_MOUNT_PATTERN.test(text) && SCRIPT_TAG_PATTERN.test(text);
    const discovery = inspectHeadDiscovery(text);
    const hiddenSnippets = extractHiddenSnippets(text);

    htmlFiles.push({
      path,
      isErrorPage,
      wordCount,
      isEmptySpaShell,
      hasDescribedByLink: discovery.hasDescribedByLink,
      hasAlternateMarkdownLink: discovery.hasAlternateMarkdownLink,
      hasBrowserScript: discovery.hasBrowserScript,
      hasHeadDiscoveryLinks:
        discovery.hasDescribedByLink &&
        discovery.hasAlternateMarkdownLink &&
        discovery.hasBrowserScript,
      hiddenSnippets,
    });

    if (!isErrorPage) {
      const mdPath = siblingMarkdownPath(path);
      const siblingMd = readSmallText(rootReal, mdPath);
      if (siblingMd !== null) {
        markdownFiles.set(mdPath, siblingMd);
      }
    }
  }

  if (parsedIndex !== null) {
    for (const page of parsedIndex.pages) {
      const mdPath = resolveIndexedMarkdownPath(
        page.markdownUrl,
        parsedIndex.basePath,
        staticPrefix,
      );
      if (!markdownFiles.has(mdPath)) {
        const mdFile = readSmallText(rootReal, mdPath);
        if (mdFile !== null) {
          markdownFiles.set(mdPath, mdFile);
        }
      }
    }
  }

  const pages = htmlFiles.filter((page) => !page.isErrorPage);
  const hosting = scanHostingConfig(rootReal);
  const hasStaticArtifacts =
    indexHit !== null ||
    llmsHit !== null ||
    parsedManifest?.transport === "static" ||
    markdownFiles.size > 0;

  return {
    staticPrefix,
    htmlFiles,
    pages,
    markdownFiles,
    indexJson: indexHit?.file ?? null,
    parsedIndex,
    manifestJson: manifestHit?.file ?? null,
    parsedManifest,
    llmsTxt: llmsHit?.file ?? null,
    browserJsPath: browserHit?.file.path ?? null,
    hosting,
    hasStaticArtifacts,
  };
}

function hasUnsafePathString(value: string): boolean {
  if (UNSAFE_STRING_SCHEME_PATTERN.test(value)) {
    return true;
  }
  const trimmed = value.trim();
  if (trimmed.startsWith("//") || trimmed.includes("\\")) {
    return true;
  }
  if (/(?:^|\/)\.\.(?:\/|$)|%2e%2e/i.test(trimmed)) {
    return true;
  }
  return false;
}

function collectJsonStrings(value: unknown, path = ""): readonly (readonly [key: string, text: string])[] {
  if (typeof value === "string") {
    return [[path, value]];
  }
  if (Array.isArray(value)) {
    return value.flatMap((item, idx) => collectJsonStrings(item, `${path}[${idx}]`));
  }
  if (typeof value === "object" && value !== null) {
    return Object.entries(value).flatMap(([key, entry]) =>
      collectJsonStrings(entry, path === "" ? key : `${path}.${key}`),
    );
  }
  return [];
}

/** Checks a static artifact (JSON or Markdown) for unsafe schemes/paths, Bidi/control chars, injections, and secrets. */
export function findStaticArtifactIssues(
  file: StaticTextFile,
  kind: "index" | "manifest" | "llms" | "markdown",
  hiddenSnippets: readonly string[] = [],
): readonly string[] {
  const issues: string[] = [];

  if (BIDI_OR_CONTROL_PATTERN.test(file.text)) {
    issues.push(`${file.path} contains Bidi or control characters that can hide text from reviewers.`);
  }

  for (const [label, pattern] of SECRET_PATTERNS) {
    if (pattern.test(file.text)) {
      issues.push(`${file.path} appears to expose a hardcoded ${label}.`);
    }
  }

  if (kind === "index" || kind === "manifest") {
    try {
      const parsed: unknown = JSON.parse(file.text);
      for (const [fieldPath, value] of collectJsonStrings(parsed)) {
        if (UNSAFE_STRING_SCHEME_PATTERN.test(value)) {
          issues.push(`${file.path} contains an unsafe URL scheme at "${fieldPath}".`);
          break;
        }
        const isUrlField =
          /(?:^|\.)(?:url|markdownUrl|origin|basePath|rpc|index|llms|mcp|mcpEndpoint|serverCard|manifest)$/i.test(
            fieldPath,
          );
        if (isUrlField && hasUnsafePathString(value)) {
          issues.push(`${file.path} contains an unsafe path at "${fieldPath}".`);
          break;
        }
      }
    } catch {
      // Invalid JSON is reported by static-markdown / static-discovery; still check raw text for unsafe schemes.
      if (UNSAFE_RAW_SCHEME_PATTERN.test(file.text)) {
        issues.push(`${file.path} contains an unsafe URL scheme.`);
      }
    }
    return issues;
  }

  if (
    UNSAFE_MARKDOWN_SCHEME_PATTERN.test(file.text) ||
    UNSAFE_HTML_HREF_PATTERN.test(file.text) ||
    UNSAFE_SCRIPT_TAG_PATTERN.test(file.text)
  ) {
    issues.push(`${file.path} contains an unsafe URL scheme or raw <script> tag.`);
  }

  if (kind === "markdown") {
    if (HIDDEN_MARKDOWN_HTML_PATTERN.test(file.text)) {
      issues.push(`${file.path} contains hidden HTML markup that can carry prompt-injection text.`);
    }
    const normalizedMd = file.text.replace(/\s+/g, " ").toLowerCase();
    for (const snippet of hiddenSnippets) {
      if (normalizedMd.includes(snippet.toLowerCase())) {
        issues.push(
          `${file.path} retains hidden text from its HTML source (possible prompt injection).`,
        );
        break;
      }
    }
    for (const commentMatch of file.text.matchAll(/<!--([\s\S]*?)-->/g)) {
      if (PROMPT_INJECTION_CUE_PATTERN.test(commentMatch[1] ?? "")) {
        issues.push(`${file.path} contains an HTML comment with prompt-injection instructions.`);
        break;
      }
    }
  }

  return issues;
}
