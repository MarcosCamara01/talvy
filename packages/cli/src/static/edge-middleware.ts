import {
  TalvyError,
  assertSafeStaticSitePath,
  type StaticPageRecord,
} from "@talvy/core";

export type StaticEdgeTarget = "cloudflare" | "vercel" | "both";

export interface StaticEdgeMiddlewareInput {
  readonly pages: readonly StaticPageRecord[];
  readonly basePath?: string;
  readonly linkHeader: string;
}

const CONTROL_CHAR_PATTERN = /[\u0000-\u001f\u007f]/;
const INDEX_HTML_SUFFIX_PATTERN = /\/index\.html?$/i;
const HTML_EXTENSION_PATTERN = /\.html?$/i;
const VERCEL_EXCLUDED_EXTENSIONS =
  "css|js|mjs|cjs|json|md|txt|png|jpg|jpeg|gif|svg|webp|avif|ico|woff|woff2|ttf|eot|xml|map";

function normalizeBasePath(basePath: string | undefined): string {
  if (basePath === undefined || basePath === "" || basePath === "/") {
    return "";
  }
  const withLeading = basePath.startsWith("/") ? basePath : `/${basePath}`;
  const withoutTrailing = withLeading.replace(/\/+$/, "");
  return assertSafeStaticSitePath("basePath", withoutTrailing);
}

function assertSafeLinkHeader(linkHeader: string): string {
  if (linkHeader.trim() === "" || CONTROL_CHAR_PATTERN.test(linkHeader)) {
    throw new TalvyError("INVALID_INPUT", 'Invalid "linkHeader" for static edge middleware');
  }
  return linkHeader;
}

function isRootPage(
  page: StaticPageRecord,
  normalizedBasePath: string,
  rootUrl: string,
  rootIndexHtml: string,
  rootIndexHtm: string,
): boolean {
  const lowerUrl = page.url.toLowerCase();
  return (
    page.id === "index" ||
    page.url === rootUrl ||
    (normalizedBasePath !== "" && page.url === normalizedBasePath) ||
    lowerUrl === rootIndexHtml.toLowerCase() ||
    lowerUrl === rootIndexHtm.toLowerCase()
  );
}

/**
 * Builds a closed, deterministically sorted route allowlist mapping HTML routes and clean URL
 * aliases to their static Markdown or `llms.txt` targets.
 */
export function buildStaticEdgeRouteTable(
  input: Pick<StaticEdgeMiddlewareInput, "pages" | "basePath">,
): Readonly<Record<string, string>> {
  const normalizedBasePath = normalizeBasePath(input.basePath);
  const llmsTarget = assertSafeStaticSitePath(
    "llmsTarget",
    `${normalizedBasePath}/llms.txt`,
  );
  const rootUrl = normalizedBasePath === "" ? "/" : `${normalizedBasePath}/`;
  const rootIndexHtml = assertSafeStaticSitePath(
    "rootIndexHtml",
    `${normalizedBasePath}/index.html`,
  );
  const rootIndexHtm = assertSafeStaticSitePath(
    "rootIndexHtm",
    `${normalizedBasePath}/index.htm`,
  );

  const routes = new Map<string, string>();
  const register = (route: string, target: string): void => {
    const safeRoute = assertSafeStaticSitePath("route", route);
    const safeTarget = assertSafeStaticSitePath("target", target);
    if (!routes.has(safeRoute)) {
      routes.set(safeRoute, safeTarget);
    }
  };

  if (normalizedBasePath === "") {
    register("/", llmsTarget);
  } else {
    register(normalizedBasePath, llmsTarget);
    register(`${normalizedBasePath}/`, llmsTarget);
  }

  let hasRootPage = false;
  let hasRootHtm = false;
  const nonRootPages: StaticPageRecord[] = [];

  for (const page of input.pages) {
    assertSafeStaticSitePath("page.url", page.url);
    assertSafeStaticSitePath("page.markdownUrl", page.markdownUrl);

    if (isRootPage(page, normalizedBasePath, rootUrl, rootIndexHtml, rootIndexHtm)) {
      hasRootPage = true;
      if (page.url.toLowerCase() === rootIndexHtm.toLowerCase()) {
        hasRootHtm = true;
      }
      continue;
    }

    nonRootPages.push(page);
  }

  if (hasRootPage) {
    register(rootIndexHtml, llmsTarget);
    if (hasRootHtm) {
      register(rootIndexHtm, llmsTarget);
    }
  }

  nonRootPages.sort((a, b) => a.url.localeCompare(b.url));

  for (const page of nonRootPages) {
    register(page.url, page.markdownUrl);
  }

  for (const page of nonRootPages) {
    if (INDEX_HTML_SUFFIX_PATTERN.test(page.url)) {
      const dirPath = page.url.replace(INDEX_HTML_SUFFIX_PATTERN, "");
      if (dirPath !== "") {
        register(dirPath, page.markdownUrl);
        register(`${dirPath}/`, page.markdownUrl);
      }
    } else if (HTML_EXTENSION_PATTERN.test(page.url)) {
      const cleanPath = page.url.replace(HTML_EXTENSION_PATTERN, "");
      if (cleanPath !== "" && cleanPath !== "/") {
        register(cleanPath, page.markdownUrl);
        register(`${cleanPath}/`, page.markdownUrl);
      }
    } else if (page.url.endsWith("/") && page.url.length > 1) {
      const withoutSlash = page.url.slice(0, -1);
      if (withoutSlash !== "") {
        register(withoutSlash, page.markdownUrl);
      }
    }
  }

  const sortedEntries = [...routes.entries()].sort(([a], [b]) => a.localeCompare(b));
  const table: Record<string, string> = {};
  for (const [route, target] of sortedEntries) {
    table[assertSafeStaticSitePath("route", route)] = assertSafeStaticSitePath("target", target);
  }
  return table;
}

function renderSharedRuntimePreamble(
  routeTable: Readonly<Record<string, string>>,
  linkHeader: string,
): string {
  const entries = Object.entries(routeTable);
  return [
    "// Generated by @talvy/cli. Do not edit by hand.",
    `const MARKDOWN_ROUTES = new Map(${JSON.stringify(entries, null, 2)});`,
    `const LINK_HEADER = ${JSON.stringify(linkHeader)};`,
    "const CONTROL_CHAR_PATTERN = /[\\u0000-\\u001f\\u007f]/;",
    "",
    "function hasUnsafeRawPath(rawUrl) {",
    '  if (typeof rawUrl !== "string" || rawUrl.length === 0) {',
    "    return true;",
    "  }",
    '  const originMatch = /^[a-zA-Z][a-zA-Z0-9+.-]*:\\/\\/[^/?#\\\\]*/.exec(rawUrl);',
    '  const withoutOrigin = originMatch ? rawUrl.slice(originMatch[0].length) : rawUrl;',
    '  const strippedPath = withoutOrigin.replace(/[?#][\\s\\S]*$/, "");',
    '  const rawPath = strippedPath === "" && originMatch !== null ? "/" : strippedPath;',
    "  if (",
    '    rawPath === "" ||',
    '    !rawPath.startsWith("/") ||',
    '    rawPath.startsWith("//") ||',
    '    rawPath.includes("//") ||',
    '    rawPath.includes("\\\\") ||',
    "    CONTROL_CHAR_PATTERN.test(rawPath)",
    "  ) {",
    "    return true;",
    "  }",
    '  for (const segment of rawPath.split("/")) {',
    '    if (segment === "." || segment === "..") {',
    "      return true;",
    "    }",
    "    let decoded;",
    "    try {",
    "      decoded = decodeURIComponent(segment);",
    "    } catch {",
    "      return true;",
    "    }",
    "    if (",
    '      decoded === "." ||',
    '      decoded === ".." ||',
    '      decoded.includes("/") ||',
    '      decoded.includes("\\\\") ||',
    "      CONTROL_CHAR_PATTERN.test(decoded)",
    "    ) {",
    "      return true;",
    "    }",
    "  }",
    "  return false;",
    "}",
    "",
    "function prefersMarkdown(acceptHeader) {",
    '  if (typeof acceptHeader !== "string" || acceptHeader.length > 4096 || acceptHeader.trim().length === 0) {',
    "    return false;",
    "  }",
    '  const unquoted = acceptHeader.replace(/"(?:[^"\\\\]|\\\\.)*(?:"|$)/g, \'""\');',
    "  let markdownQ = -1;",
    "  let htmlQ = -1;",
    "  let textQ = -1;",
    "  let anyQ = 0;",
    "  let count = 0;",
    "",
    '  for (const part of unquoted.split(",")) {',
    "    if (++count > 64) break;",
    "    const segments = part",
    '      .split(";")',
    "      .map((segment) => segment.trim())",
    "      .filter((segment) => segment.length > 0);",
    "    const mediaType = segments[0]?.toLowerCase();",
    "    if (!mediaType) {",
    "      continue;",
    "    }",
    "",
    "    let q;",
    "    let validQ = true;",
    "    for (const param of segments.slice(1)) {",
    '      const eqIdx = param.indexOf("=");',
    "      const key = (eqIdx === -1 ? param : param.slice(0, eqIdx)).trim().toLowerCase();",
    '      if (key !== "q") {',
    "        continue;",
    "      }",
    '      const rawValue = eqIdx === -1 ? "" : param.slice(eqIdx + 1).trim();',
    "      if (q !== undefined || !/^(?:0(?:\\.\\d{0,3})?|1(?:\\.0{0,3})?)$/.test(rawValue)) {",
    "        validQ = false;",
    "        break;",
    "      }",
    "      q = Number(rawValue);",
    "    }",
    "",
    "    if (!validQ) {",
    "      continue;",
    "    }",
    "    const quality = q ?? 1;",
    '    if (mediaType === "text/markdown") {',
    "      markdownQ = Math.max(markdownQ, quality);",
    '    } else if (mediaType === "text/html") {',
    "      htmlQ = Math.max(htmlQ, quality);",
    '    } else if (mediaType === "text/*") {',
    "      textQ = Math.max(textQ, quality);",
    '    } else if (mediaType === "*/*") {',
    "      anyQ = Math.max(anyQ, quality);",
    "    }",
    "  }",
    "",
    "  const htmlPreference = htmlQ >= 0 ? htmlQ : textQ >= 0 ? textQ : anyQ;",
    "  return markdownQ > 0 && markdownQ >= htmlPreference;",
    "}",
    "",
    "function badRequestResponse(method) {",
    '  return new Response(method === "HEAD" ? null : "Bad Request", {',
    "    status: 400,",
    "    headers: {",
    '      "content-type": "text/plain; charset=utf-8",',
    '      "x-content-type-options": "nosniff",',
    "    },",
    "  });",
    "}",
  ].join("\n");
}

function escapeVercelMatcherPrefix(prefix: string): string {
  return prefix.replace(/([\\:*+?().[\]{}^$|])/g, "\\$1");
}

function buildVercelMatcher(normalizedBasePath: string): readonly string[] {
  const negativeLookahead = `(?!_vercel/|talvy/|\\.well-known/|.*\\.(?:${VERCEL_EXCLUDED_EXTENSIONS})$).*`;
  if (normalizedBasePath === "") {
    return [`/(${negativeLookahead})`];
  }
  const escaped = escapeVercelMatcherPrefix(normalizedBasePath);
  return [escaped, `${escaped}/(${negativeLookahead})`];
}

/**
 * Renders a zero-dependency Cloudflare Pages `functions/_middleware.js` module that negotiates
 * `Accept: text/markdown` against the closed build-time route allowlist.
 */
export function renderCloudflareEdgeMiddleware(input: StaticEdgeMiddlewareInput): string {
  const linkHeader = assertSafeLinkHeader(input.linkHeader);
  const routeTable = buildStaticEdgeRouteTable({
    pages: input.pages,
    ...(input.basePath !== undefined ? { basePath: input.basePath } : {}),
  });

  const preamble = renderSharedRuntimePreamble(routeTable, linkHeader);
  return [
    preamble,
    "",
    "function sanitizeHeaderValue(value) {",
    '  return String(value).replace(/[\\r\\n\\u0000-\\u001f\\u007f]/g, "");',
    "}",
    "",
    "function appendVaryAccept(headers) {",
    '  const existing = headers.get("vary");',
    "  if (!existing) {",
    '    headers.set("vary", "Accept");',
    "    return;",
    "  }",
    "  const sanitized = sanitizeHeaderValue(existing);",
    "  const tokens = sanitized",
    '    .split(",")',
    "    .map((token) => token.trim())",
    "    .filter((token) => token.length > 0);",
    '  if (tokens.includes("*")) {',
    '    headers.set("vary", "*");',
    "    return;",
    "  }",
    "  const seen = new Set();",
    "  const deduped = [];",
    "  for (const token of tokens) {",
    "    const lower = token.toLowerCase();",
    "    if (!seen.has(lower)) {",
    "      seen.add(lower);",
    "      deduped.push(token);",
    "    }",
    "  }",
    '  if (!seen.has("accept")) {',
    '    deduped.push("Accept");',
    "  }",
    '  headers.set("vary", deduped.join(", "));',
    "}",
    "",
    "function notFoundResponse(method) {",
    '  return new Response(method === "HEAD" ? null : "Not Found", {',
    "    status: 404,",
    "    headers: {",
    '      "content-type": "text/plain; charset=utf-8",',
    '      "x-content-type-options": "nosniff",',
    "    },",
    "  });",
    "}",
    "",
    "function isNullBodyStatus(status) {",
    "  return status === 204 || status === 205 || status === 304;",
    "}",
    "",
    "function appendLinkHeader(headers) {",
    '  const existing = headers.get("link");',
    "  if (!existing) {",
    '    headers.set("link", LINK_HEADER);',
    "    return;",
    "  }",
    "  const sanitized = sanitizeHeaderValue(existing);",
    "  if (sanitized.includes(LINK_HEADER)) {",
    "    return;",
    "  }",
    '  headers.set("link", `${sanitized}, ${LINK_HEADER}`);',
    "}",
    "",
    "function withDiscoveryHeaders(response, method) {",
    "  const headers = new Headers(response.headers);",
    "  appendLinkHeader(headers);",
    "  appendVaryAccept(headers);",
    '  const omitBody = method === "HEAD" || isNullBodyStatus(response.status);',
    "  if (omitBody) {",
    "    response.body?.cancel?.().catch(() => {});",
    "  }",
    "  return new Response(omitBody ? null : response.body, {",
    "    status: response.status,",
    "    statusText: response.statusText,",
    "    headers,",
    "  });",
    "}",
    "",
    "export async function onRequest(context) {",
    "  const { request } = context;",
    '  const method = (request.method || "GET").toUpperCase();',
    '  if (method !== "GET" && method !== "HEAD") {',
    "    return context.next();",
    "  }",
    "  if (hasUnsafeRawPath(request.url)) {",
    "    return badRequestResponse(method);",
    "  }",
    "  let url;",
    "  try {",
    "    url = new URL(request.url);",
    "  } catch {",
    "    return badRequestResponse(method);",
    "  }",
    '  if (url.protocol !== "http:" && url.protocol !== "https:") {',
    "    return badRequestResponse(method);",
    "  }",
    "",
    "  const markdownPath = MARKDOWN_ROUTES.get(url.pathname);",
    "  if (markdownPath === undefined) {",
    "    return context.next();",
    "  }",
    "",
    '  if (prefersMarkdown(request.headers.get("accept"))) {',
    "    const assetUrl = new URL(markdownPath, url.origin);",
    "    const assetRequest = new Request(assetUrl.toString(), {",
    "      method,",
    '      headers: { accept: "text/markdown" },',
    "    });",
    "    try {",
    '      const assetResponse = typeof context.env?.ASSETS?.fetch === "function"',
    "        ? await context.env.ASSETS.fetch(assetRequest)",
    "        : await context.next(assetRequest);",
    '      const assetContentType = (assetResponse.headers.get("content-type") || "").toLowerCase();',
    '      if (assetResponse.ok && !assetContentType.includes("text/html")) {',
    "        const headers = new Headers(assetResponse.headers);",
    '        headers.set("content-type", "text/markdown; charset=utf-8");',
    "        appendLinkHeader(headers);",
    '        headers.set("x-content-type-options", "nosniff");',
    "        appendVaryAccept(headers);",
    '        const omitBody = method === "HEAD" || isNullBodyStatus(assetResponse.status);',
    "        if (omitBody) {",
    "          assetResponse.body?.cancel?.().catch(() => {});",
    "        }",
    "        return new Response(omitBody ? null : assetResponse.body, {",
    "          status: assetResponse.status,",
    "          statusText: assetResponse.statusText,",
    "          headers,",
    "        });",
    "      }",
    "      assetResponse.body?.cancel?.().catch(() => {});",
    "    } catch {",
    "      // Fall through to origin response when asset fetch fails.",
    "    }",
    "    try {",
    "      const fallbackResponse = await context.next();",
    "      return withDiscoveryHeaders(fallbackResponse, method);",
    "    } catch {",
    "      return notFoundResponse(method);",
    "    }",
    "  }",
    "",
    "  const response = await context.next();",
    "  return withDiscoveryHeaders(response, method);",
    "}",
    "",
  ].join("\n");
}

/**
 * Renders a zero-dependency Vercel Routing Middleware `middleware.js` module that negotiates
 * `Accept: text/markdown` against the closed build-time route allowlist.
 */
export function renderVercelEdgeMiddleware(input: StaticEdgeMiddlewareInput): string {
  const linkHeader = assertSafeLinkHeader(input.linkHeader);
  const normalizedBasePath = normalizeBasePath(input.basePath);
  const routeTable = buildStaticEdgeRouteTable({
    pages: input.pages,
    ...(normalizedBasePath !== "" ? { basePath: normalizedBasePath } : {}),
  });
  const matcher = buildVercelMatcher(normalizedBasePath);

  const preamble = renderSharedRuntimePreamble(routeTable, linkHeader);
  return [
    preamble,
    "",
    `export const config = {`,
    `  matcher: ${JSON.stringify(matcher)},`,
    "};",
    "",
    "export default function middleware(request) {",
    '  const method = (request.method || "GET").toUpperCase();',
    '  if (method !== "GET" && method !== "HEAD") {',
    '    return new Response(null, { headers: { "x-middleware-next": "1" } });',
    "  }",
    "  if (hasUnsafeRawPath(request.url)) {",
    "    return badRequestResponse(method);",
    "  }",
    "  let url;",
    "  try {",
    "    url = new URL(request.url);",
    "  } catch {",
    "    return badRequestResponse(method);",
    "  }",
    '  if (url.protocol !== "http:" && url.protocol !== "https:") {',
    "    return badRequestResponse(method);",
    "  }",
    "",
    "  const markdownPath = MARKDOWN_ROUTES.get(url.pathname);",
    "  if (markdownPath === undefined) {",
    '    return new Response(null, { headers: { "x-middleware-next": "1" } });',
    "  }",
    "",
    '  if (prefersMarkdown(request.headers.get("accept"))) {',
    "    const rewriteUrl = new URL(markdownPath, url.origin);",
    "    return new Response(null, {",
    "      headers: {",
    '        "x-middleware-rewrite": rewriteUrl.toString(),',
    '        "content-type": "text/markdown; charset=utf-8",',
    '        vary: "Accept",',
    "        link: LINK_HEADER,",
    '        "x-content-type-options": "nosniff",',
    "      },",
    "    });",
    "  }",
    "",
    "  return new Response(null, {",
    "    headers: {",
    '      "x-middleware-next": "1",',
    '      vary: "Accept",',
    "      link: LINK_HEADER,",
    "    },",
    "  });",
    "}",
    "",
  ].join("\n");
}
