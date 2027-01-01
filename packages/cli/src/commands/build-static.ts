import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  STATIC_SITE_INDEX_VERSION,
  TalvyError,
  buildDiscoveryLinkHeader,
  createStaticDiscoveryManifest,
  renderStaticLlmsMarkdown,
  renderTalvyHeadLinks,
  resolveDiscoveryPaths,
  sanitizeStaticInlineText,
  staticSiteIndexSchema,
  type StaticPageRecord,
  type StaticSiteIndex,
  type TalvyDiscoveryManifest,
} from "@talvy/core";
import {
  renderCloudflareEdgeMiddleware,
  renderNetlifyEdgeMiddleware,
  renderVercelEdgeMiddleware,
  type StaticEdgeTarget,
} from "../static/edge-middleware.js";
import { extractStaticPageFromHtml } from "../static/html-to-markdown.js";
import {
  isPathInsideRoot,
  normalizeBasePath,
  resolveContainedPath,
} from "../static/path-safety.js";

const IGNORED_DIRECTORIES = new Set([
  "node_modules",
  ".git",
  ".next",
  ".vercel",
  ".astro",
  ".svelte-kit",
  "coverage",
  "playwright-report",
  "talvy",
  ".well-known",
]);
const EXCLUDED_ERROR_HTML_PATTERN = /(?:^|\/)(?:404\.html?|_not-found\.html?|_not-found\/index\.html?)$/i;
const SPA_MOUNT_PATTERN = /<div\b[^>]*\bid\s*=\s*["'](?:root|app|__next|__nuxt)["'][^>]*>/i;
const SCRIPT_TAG_PATTERN = /<script\b/i;
const HEAD_START_MARKER = "<!-- talvy:static:start -->";
const HEAD_END_MARKER = "<!-- talvy:static:end -->";
const EXISTING_HEAD_BLOCK_PATTERN =
  /<!-- talvy:static:start -->[\s\S]*?<!-- talvy:static:end -->/g;

export type StaticHeadersTarget = "cloudflare" | "vercel" | "netlify" | "both" | "all";

export interface BuildStaticOptions {
  readonly dir: string;
  readonly outDir?: string;
  readonly origin?: string;
  readonly basePath?: string;
  readonly name?: string;
  readonly description?: string;
  readonly headers?: StaticHeadersTarget;
  readonly edge?: StaticEdgeTarget;
  readonly dryRun?: boolean;
}

export interface BuildStaticResult {
  readonly sourceDir: string;
  readonly outDir: string;
  readonly index: StaticSiteIndex;
  readonly manifest: TalvyDiscoveryManifest;
  readonly llmsTxt: string;
  readonly pagesCount: number;
  readonly articlesCount: number;
  readonly written: boolean;
  readonly files: readonly string[];
  readonly warnings?: readonly string[];
}

function escapeHtmlAttribute(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

function loadStaticAssetBundle(fileName: "browser.js" | "runtime.js"): string {
  const candidates = [
    fileURLToPath(new URL(`./static/${fileName}`, import.meta.url)),
    fileURLToPath(new URL(`../../dist/static/${fileName}`, import.meta.url)),
  ];
  for (const candidate of candidates) {
    if (existsSync(candidate)) {
      return readFileSync(candidate, "utf8");
    }
  }
  throw new TalvyError(
    "INTERNAL_ERROR",
    `Missing built static browser bundle "dist/static/${fileName}". Run "pnpm --filter @talvy/cli build".`,
  );
}

interface WalkedStaticSite {
  readonly htmlFiles: readonly string[];
  readonly assetFiles: readonly string[];
}

function walkStaticSourceDir(
  sourceRoot: string,
  skipAbsoluteDir: string | null,
): WalkedStaticSite {
  const htmlFiles: string[] = [];
  const assetFiles: string[] = [];
  const visitedDirs = new Set<string>([sourceRoot]);

  const walk = (currentDir: string, relPrefix: string): void => {
    const entries = readdirSync(currentDir).sort((a, b) => a.localeCompare(b));
    for (const entry of entries) {
      const fullPath = join(currentDir, entry);
      const relPath = relPrefix === "" ? entry : `${relPrefix}/${entry}`;
      const stat = lstatSync(fullPath);

      let realPath: string;
      if (stat.isSymbolicLink()) {
        try {
          realPath = realpathSync(fullPath);
        } catch {
          throw new TalvyError(
            "INVALID_INPUT",
            `Broken symlink inside static site directory: "${relPath}"`,
          );
        }
        if (!isPathInsideRoot(sourceRoot, realPath)) {
          throw new TalvyError(
            "INVALID_INPUT",
            `Symlink escapes static site directory: "${relPath}"`,
          );
        }
      } else {
        realPath = fullPath;
      }

      const targetStat = stat.isSymbolicLink() ? statSync(realPath) : stat;
      if (targetStat.isDirectory()) {
        if (IGNORED_DIRECTORIES.has(entry)) {
          continue;
        }
        if (skipAbsoluteDir !== null && realPath === skipAbsoluteDir) {
          continue;
        }
        if (visitedDirs.has(realPath)) {
          continue;
        }
        visitedDirs.add(realPath);
        walk(realPath, relPath);
        continue;
      }

      if (!targetStat.isFile()) {
        continue;
      }

      if (/\.html?$/i.test(entry)) {
        htmlFiles.push(relPath);
      } else {
        assetFiles.push(relPath);
      }
    }
  };

  walk(sourceRoot, "");
  return { htmlFiles, assetFiles };
}

/** Finds the first regex match in HTML outside `<script>` and `<style>` raw-text elements. */
function findOutsideRawText(html: string, pattern: RegExp): number {
  const tokenPattern = /<script\b[^>]*>[\s\S]*?<\/script\s*>|<style\b[^>]*>[\s\S]*?<\/style\s*>/gi;
  let cursor = 0;
  for (;;) {
    tokenPattern.lastIndex = cursor;
    const rawMatch = tokenPattern.exec(html);
    const sliceEnd = rawMatch !== null ? rawMatch.index : html.length;
    const segment = html.slice(cursor, sliceEnd);
    const hit = pattern.exec(segment);
    if (hit !== null) {
      return cursor + hit.index;
    }
    if (rawMatch === null) {
      return -1;
    }
    cursor = rawMatch.index + rawMatch[0].length;
  }
}

function injectTalvyHeadBlock(html: string, block: string): string {
  if (EXISTING_HEAD_BLOCK_PATTERN.test(html)) {
    EXISTING_HEAD_BLOCK_PATTERN.lastIndex = 0;
    let replaced = false;
    return html.replace(EXISTING_HEAD_BLOCK_PATTERN, () => {
      if (replaced) {
        return "";
      }
      replaced = true;
      return block;
    });
  }

  const headCloseIdx = findOutsideRawText(html, /<\/head\s*>/i);
  if (headCloseIdx !== -1) {
    const prefix = html.slice(0, headCloseIdx);
    const suffix = html.slice(headCloseIdx);
    const separator = prefix.endsWith("\n") ? "" : "\n";
    return `${prefix}${separator}${block}\n${suffix}`;
  }

  const bodyOpenIdx = findOutsideRawText(html, /<body\b[^>]*>/i);
  if (bodyOpenIdx !== -1) {
    return `${html.slice(0, bodyOpenIdx)}<head>\n${block}\n</head>\n${html.slice(bodyOpenIdx)}`;
  }

  return `${block}\n${html}`;
}

function renderCloudflareHeaders(linkHeader: string, basePath: string): string {
  const prefix = basePath;
  const rootRules =
    prefix !== "" ? [prefix, `  Link: ${linkHeader}`] : [];
  return [
    ...rootRules,
    `${prefix}/*`,
    `  Link: ${linkHeader}`,
    `${prefix}/*.md`,
    "  Content-Type: text/markdown; charset=utf-8",
    `${prefix}/llms.txt`,
    "  Content-Type: text/markdown; charset=utf-8",
    `${prefix}/.well-known/talvy.json`,
    "  Content-Type: application/json; charset=utf-8",
    `${prefix}/talvy/index.json`,
    "  Content-Type: application/json; charset=utf-8",
    "",
  ].join("\n");
}

function renderVercelHeadersJson(linkHeader: string, basePath: string): string {
  const prefix = basePath;
  const rootHeaders =
    prefix !== ""
      ? [
          {
            source: prefix,
            headers: [{ key: "Link", value: linkHeader }],
          },
        ]
      : [];
  const config = {
    headers: [
      ...rootHeaders,
      {
        source: `${prefix}/(.*)`,
        headers: [{ key: "Link", value: linkHeader }],
      },
      {
        source: `${prefix}/(.*)\\.md`,
        headers: [{ key: "Content-Type", value: "text/markdown; charset=utf-8" }],
      },
      {
        source: `${prefix}/llms.txt`,
        headers: [{ key: "Content-Type", value: "text/markdown; charset=utf-8" }],
      },
      {
        source: `${prefix}/.well-known/talvy.json`,
        headers: [{ key: "Content-Type", value: "application/json; charset=utf-8" }],
      },
      {
        source: `${prefix}/talvy/index.json`,
        headers: [{ key: "Content-Type", value: "application/json; charset=utf-8" }],
      },
    ],
  };
  return `${JSON.stringify(config, null, 2)}\n`;
}

function writeContainedTextFile(
  rootReal: string,
  relativePath: string,
  content: string,
): void {
  const destPath = resolveContainedPath(rootReal, relativePath, true);
  mkdirSync(dirname(destPath), { recursive: true });
  writeFileSync(destPath, content, "utf8");
}

/**
 * Builds static Talvy artifacts (`*.md`, `/talvy/index.json`, `/.well-known/talvy.json`,
 * `/llms.txt`, `/talvy/browser.js`, and idempotent `<head>` links) for a static HTML site.
 */
export async function runBuildStaticCommand(
  options: BuildStaticOptions,
): Promise<BuildStaticResult> {
  const resolvedSource = resolve(options.dir);
  if (!existsSync(resolvedSource) || !statSync(resolvedSource).isDirectory()) {
    throw new TalvyError(
      "INVALID_INPUT",
      `Static site directory does not exist: "${options.dir}"`,
    );
  }
  const sourceRoot = realpathSync(resolvedSource);

  const dryRun = options.dryRun === true;
  const targetOutPath = options.outDir !== undefined ? resolve(options.outDir) : sourceRoot;
  let outRoot: string;
  if (existsSync(targetOutPath)) {
    if (!statSync(targetOutPath).isDirectory()) {
      throw new TalvyError(
        "INVALID_INPUT",
        `Static output path is not a directory: "${options.outDir ?? options.dir}"`,
      );
    }
    outRoot = realpathSync(targetOutPath);
  } else if (dryRun) {
    outRoot = targetOutPath;
  } else {
    mkdirSync(targetOutPath, { recursive: true });
    outRoot = realpathSync(targetOutPath);
  }

  const inPlace = outRoot === sourceRoot;
  const skipOutDuringWalk = !inPlace && isPathInsideRoot(sourceRoot, outRoot) ? outRoot : null;

  // Validate discovery options (origin, basePath) early via @talvy/core
  const normalizedBasePath = normalizeBasePath(options.basePath);
  const discoveryPaths = resolveDiscoveryPaths({
    ...(options.origin !== undefined ? { origin: options.origin } : {}),
    ...(normalizedBasePath !== "" ? { basePath: normalizedBasePath } : {}),
    mcpPath: null,
    serverCardPath: null,
  });

  const normalizedOrigin =
    options.origin !== undefined && options.origin !== ""
      ? new URL(options.origin).origin
      : undefined;

  const { htmlFiles: allHtmlFiles, assetFiles } = walkStaticSourceDir(sourceRoot, skipOutDuringWalk);
  const errorHtmlFiles = allHtmlFiles.filter((rel) => EXCLUDED_ERROR_HTML_PATTERN.test(rel));
  const htmlFiles = allHtmlFiles.filter((rel) => !EXCLUDED_ERROR_HTML_PATTERN.test(rel));
  if (htmlFiles.length === 0) {
    throw new TalvyError(
      "INVALID_INPUT",
      `No HTML files found in static site directory: "${options.dir}"`,
    );
  }

  // Read root index.html first to infer site name and description when not explicitly passed
  const htmlContents = new Map<string, string>();
  for (const relPath of htmlFiles) {
    const fullPath = resolveContainedPath(sourceRoot, relPath, false);
    htmlContents.set(relPath, readFileSync(fullPath, "utf8"));
  }

  const rootIndexRelPath = htmlFiles.find(
    (rel) => rel.toLowerCase() === "index.html" || rel.toLowerCase() === "index.htm",
  );
  const rootIndexProbe =
    rootIndexRelPath !== undefined
      ? extractStaticPageFromHtml({
          html: htmlContents.get(rootIndexRelPath) ?? "",
          relativeHtmlPath: rootIndexRelPath,
          ...(normalizedBasePath !== "" ? { basePath: normalizedBasePath } : {}),
        })
      : null;

  const siteName =
    sanitizeStaticInlineText(options.name ?? "") ||
    rootIndexProbe?.rawTitle ||
    sanitizeStaticInlineText(basename(sourceRoot)) ||
    "Static Site";

  const siteDescription =
    sanitizeStaticInlineText(options.description ?? "") ||
    rootIndexProbe?.description ||
    undefined;

  const extractedPages: {
    readonly relHtmlPath: string;
    readonly relMdPath: string;
    readonly page: StaticPageRecord;
    readonly markdown: string;
  }[] = [];
  const warnings: string[] = [];
  const seenPageIds = new Map<string, string>();
  const seenMdPaths = new Map<string, string>();

  for (const relHtmlPath of htmlFiles) {
    const rawHtml = htmlContents.get(relHtmlPath) ?? "";
    const extracted = extractStaticPageFromHtml({
      html: rawHtml,
      relativeHtmlPath: relHtmlPath,
      ...(normalizedBasePath !== "" ? { basePath: normalizedBasePath } : {}),
      siteName,
    });
    const relMdPath = `${relHtmlPath.replace(/\.html?$/i, "")}.md`;
    const previousIdSource = seenPageIds.get(extracted.page.id);
    if (previousIdSource !== undefined) {
      throw new TalvyError(
        "INVALID_INPUT",
        `Duplicate static page id "${extracted.page.id}" produced by "${previousIdSource}" and "${relHtmlPath}"`,
      );
    }
    const previousMdSource = seenMdPaths.get(relMdPath.toLowerCase());
    if (previousMdSource !== undefined) {
      throw new TalvyError(
        "INVALID_INPUT",
        `Duplicate static Markdown output "${relMdPath}" produced by "${previousMdSource}" and "${relHtmlPath}"`,
      );
    }
    seenPageIds.set(extracted.page.id, relHtmlPath);
    seenMdPaths.set(relMdPath.toLowerCase(), relHtmlPath);
    if (
      extracted.page.wordCount === 0 &&
      SPA_MOUNT_PATTERN.test(rawHtml) &&
      SCRIPT_TAG_PATTERN.test(rawHtml)
    ) {
      warnings.push(
        `"${relHtmlPath}" looks like an empty client-rendered SPA shell (0 words). Prerender HTML or wire registerClientActions from "@talvy/client".`,
      );
    }
    extractedPages.push({
      relHtmlPath,
      relMdPath,
      page: extracted.page,
      markdown: extracted.markdown,
    });
  }

  // Sort deterministically: articles (newest date first), then pages, tie-breaking by id asc
  const sortedPages = extractedPages
    .map((entry) => entry.page)
    .sort((a, b) => {
      if (a.date !== b.date) {
        if (a.date === null) return 1;
        if (b.date === null) return -1;
        return b.date.localeCompare(a.date);
      }
      return a.id.localeCompare(b.id);
    });

  const index = staticSiteIndexSchema.parse({
    schemaVersion: STATIC_SITE_INDEX_VERSION,
    name: siteName,
    ...(siteDescription !== undefined ? { description: siteDescription } : {}),
    ...(normalizedOrigin !== undefined ? { origin: normalizedOrigin } : {}),
    ...(normalizedBasePath !== "" ? { basePath: normalizedBasePath } : {}),
    generatedAt: new Date().toISOString(),
    pages: sortedPages,
  });

  const manifest = createStaticDiscoveryManifest(index, {
    ...(normalizedOrigin !== undefined ? { origin: normalizedOrigin } : {}),
    ...(normalizedBasePath !== "" ? { basePath: normalizedBasePath } : {}),
  });

  const llmsTxt = renderStaticLlmsMarkdown(index, {
    ...(normalizedOrigin !== undefined ? { origin: normalizedOrigin } : {}),
    ...(normalizedBasePath !== "" ? { basePath: normalizedBasePath } : {}),
  });

  const browserBundle = loadStaticAssetBundle("browser.js");
  const runtimeBundle = loadStaticAssetBundle("runtime.js");
  const sharedHeadLinks = renderTalvyHeadLinks({
    ...(normalizedOrigin !== undefined ? { origin: normalizedOrigin } : {}),
    ...(normalizedBasePath !== "" ? { basePath: normalizedBasePath } : {}),
    mcpPath: null,
    serverCardPath: null,
  });

  const browserScriptPath = `${normalizedBasePath}/talvy/browser.js`;
  const browserScriptHref =
    normalizedOrigin !== undefined
      ? `${normalizedOrigin}${browserScriptPath}`
      : browserScriptPath;
  const runtimeScriptPath = `${normalizedBasePath}/talvy/runtime.js`;
  const runtimeScriptHref =
    normalizedOrigin !== undefined
      ? `${normalizedOrigin}${runtimeScriptPath}`
      : runtimeScriptPath;

  const generatedMdSet = new Set(extractedPages.map((entry) => entry.relMdPath));
  const plannedFiles: string[] = [];

  // Copy non-HTML static assets (and non-indexed error HTML pages) when building into a separate output directory
  if (!inPlace) {
    const skipHeadersFile =
      options.headers === "cloudflare" ||
      options.headers === "netlify" ||
      options.headers === "both" ||
      options.headers === "all";
    const skipVercelHeaders =
      options.headers === "vercel" || options.headers === "both" || options.headers === "all";
    const skipCloudflareEdge =
      options.edge === "cloudflare" || options.edge === "both" || options.edge === "all";
    const skipVercelEdge =
      options.edge === "vercel" || options.edge === "both" || options.edge === "all";
    const skipNetlifyEdge = options.edge === "netlify" || options.edge === "all";
    for (const relAssetPath of [...assetFiles, ...errorHtmlFiles]) {
      if (
        generatedMdSet.has(relAssetPath) ||
        relAssetPath === "llms.txt" ||
        (skipHeadersFile && relAssetPath === "_headers") ||
        (skipVercelHeaders && relAssetPath === "vercel.json") ||
        (skipCloudflareEdge && relAssetPath === "functions/_middleware.js") ||
        (skipVercelEdge && relAssetPath === "middleware.js") ||
        (skipNetlifyEdge && relAssetPath === "netlify/edge-functions/talvy-markdown.js")
      ) {
        continue;
      }
      plannedFiles.push(relAssetPath);
      if (!dryRun) {
        const srcPath = resolveContainedPath(sourceRoot, relAssetPath, false);
        const destPath = resolveContainedPath(outRoot, relAssetPath, true);
        mkdirSync(dirname(destPath), { recursive: true });
        copyFileSync(srcPath, destPath);
      }
    }
  }

  // Write per-page Markdown and updated HTML files
  for (const entry of extractedPages) {
    const pageMarkdownHref =
      normalizedOrigin !== undefined
        ? `${normalizedOrigin}${entry.page.markdownUrl}`
        : entry.page.markdownUrl;

    const headBlock = [
      HEAD_START_MARKER,
      sharedHeadLinks,
      `<link rel="alternate" href="${escapeHtmlAttribute(pageMarkdownHref)}" type="text/markdown">`,
      `<script defer src="${escapeHtmlAttribute(browserScriptHref)}" data-talvy-runtime="${escapeHtmlAttribute(runtimeScriptHref)}" data-talvy-manifest="${escapeHtmlAttribute(discoveryPaths.manifest)}" data-talvy-index="${escapeHtmlAttribute(discoveryPaths.index)}"></script>`,
      HEAD_END_MARKER,
    ].join("\n");

    const rawHtml = htmlContents.get(entry.relHtmlPath) ?? "";
    const updatedHtml = injectTalvyHeadBlock(rawHtml, headBlock);

    plannedFiles.push(entry.relMdPath);
    plannedFiles.push(entry.relHtmlPath);
    if (!dryRun) {
      writeContainedTextFile(outRoot, entry.relMdPath, entry.markdown);
      writeContainedTextFile(outRoot, entry.relHtmlPath, updatedHtml);
    }
  }

  // Write discovery, index, llms.txt, and browser bundle
  const coreOutputs: readonly (readonly [string, string])[] = [
    ["talvy/index.json", `${JSON.stringify(index, null, 2)}\n`],
    [".well-known/talvy.json", `${JSON.stringify(manifest, null, 2)}\n`],
    ["llms.txt", llmsTxt.endsWith("\n") ? llmsTxt : `${llmsTxt}\n`],
    ["talvy/browser.js", browserBundle],
    ["talvy/runtime.js", runtimeBundle],
  ];

  for (const [relPath, content] of coreOutputs) {
    plannedFiles.push(relPath);
    if (!dryRun) {
      writeContainedTextFile(outRoot, relPath, content);
    }
  }

  const linkHeader =
    options.headers !== undefined || options.edge !== undefined
      ? buildDiscoveryLinkHeader({
          ...(normalizedOrigin !== undefined ? { origin: normalizedOrigin } : {}),
          ...(normalizedBasePath !== "" ? { basePath: normalizedBasePath } : {}),
          mcpPath: null,
          serverCardPath: null,
        })
      : undefined;

  // Optional edge/hosting header files
  if (options.headers !== undefined && linkHeader !== undefined) {
    if (
      options.headers === "cloudflare" ||
      options.headers === "netlify" ||
      options.headers === "both" ||
      options.headers === "all"
    ) {
      plannedFiles.push("_headers");
      if (!dryRun) {
        writeContainedTextFile(
          outRoot,
          "_headers",
          renderCloudflareHeaders(linkHeader, normalizedBasePath),
        );
      }
    }

    if (options.headers === "vercel" || options.headers === "both" || options.headers === "all") {
      plannedFiles.push("vercel.json");
      if (!dryRun) {
        writeContainedTextFile(
          outRoot,
          "vercel.json",
          renderVercelHeadersJson(linkHeader, normalizedBasePath),
        );
      }
    }
  }

  // Optional edge middleware for Accept: text/markdown negotiation
  if (options.edge !== undefined && linkHeader !== undefined) {
    const edgeInput = {
      pages: sortedPages,
      ...(normalizedBasePath !== "" ? { basePath: normalizedBasePath } : {}),
      linkHeader,
    };

    if (options.edge === "cloudflare" || options.edge === "both" || options.edge === "all") {
      plannedFiles.push("functions/_middleware.js");
      if (!dryRun) {
        writeContainedTextFile(
          outRoot,
          "functions/_middleware.js",
          renderCloudflareEdgeMiddleware(edgeInput),
        );
      }
    }

    if (options.edge === "vercel" || options.edge === "both" || options.edge === "all") {
      plannedFiles.push("middleware.js");
      if (!dryRun) {
        writeContainedTextFile(
          outRoot,
          "middleware.js",
          renderVercelEdgeMiddleware(edgeInput),
        );
      }
    }

    if (options.edge === "netlify" || options.edge === "all") {
      plannedFiles.push("netlify/edge-functions/talvy-markdown.js");
      if (!dryRun) {
        writeContainedTextFile(
          outRoot,
          "netlify/edge-functions/talvy-markdown.js",
          renderNetlifyEdgeMiddleware(edgeInput),
        );
      }
    }
  }

  const articlesCount = sortedPages.filter((page) => page.kind === "article").length;

  return {
    sourceDir: sourceRoot,
    outDir: outRoot,
    index,
    manifest,
    llmsTxt,
    pagesCount: sortedPages.length,
    articlesCount,
    written: !dryRun,
    files: plannedFiles.sort((a, b) => a.localeCompare(b)),
    ...(warnings.length > 0 ? { warnings } : {}),
  };
}
