import { z } from "zod";
import {
  talvyDiscoveryManifestSchema,
  type TalvyDiscoveryAction,
  type TalvyDiscoveryCapabilities,
  type TalvyDiscoveryEndpoints,
  type TalvyDiscoveryEntity,
  type TalvyDiscoveryManifest,
} from "./discovery-schema.js";
import { TalvyError, isTalvyError } from "./errors.js";
import {
  hasSession,
  inspectAuthorizationHeader,
  type AuthorizationHeaderKind,
} from "./http-security.js";
import { isPlainObject } from "./plain-object.js";
import type { AnyCompiledEntity, RuntimeAction, TalvyRuntime } from "./runtime.js";
import { STANDALONE_ENTITY, type TalvyContext } from "./types.js";

const CONTROL_CHAR_PATTERN = /[\u0000-\u001f\u007f]/;
const WHITESPACE_PATTERN = /\s/;
const DEFAULT_MANIFEST_PATH = "/.well-known/talvy.json";
const DEFAULT_LLMS_PATH = "/llms.txt";
const DEFAULT_INDEX_PATH = "/talvy/index.json";
const DEFAULT_MCP_PATH = "/api/mcp";
const DEFAULT_SERVER_CARD_PATH = "/.well-known/mcp/server-card.json";
const DEFAULT_OAUTH_PROTECTED_RESOURCE_PATH = "/.well-known/oauth-protected-resource";
const DEFAULT_RPC_PATH = "/api/talvy";
const DEFAULT_PUBLIC_CACHE_CONTROL = "public, max-age=60, stale-while-revalidate=300";

export type DiscoveryAuthScheme = "bearer" | "cookie" | "oauth2";

export interface DiscoveryPathsOptions {
  /** Optional base path prefix (for example `"/ops"`) prepended to relative discovery paths. */
  readonly basePath?: string;
  /** Optional public origin (for example `"https://app.example.com"`) prepended to relative paths. */
  readonly origin?: string;
  readonly manifestPath?: string;
  readonly llmsPath?: string;
  readonly indexPath?: string;
  /** Set to `null` to omit the MCP link when no MCP endpoint is mounted. */
  readonly mcpPath?: string | null;
  /** Set to `null` to omit the MCP server card link when no server card is mounted. */
  readonly serverCardPath?: string | null;
  readonly oauthProtectedResourcePath?: string;
  readonly rpcPath?: string;
}

export interface RenderLlmsStaticPageEntry {
  readonly title: string;
  readonly url: string;
  readonly markdownUrl: string;
  readonly kind: "article" | "page";
  readonly date: string | null;
  readonly category: string | null;
  readonly tags: readonly string[];
  readonly wordCount: number;
}

export interface RenderLlmsMarkdownOptions<TCtx extends TalvyContext = TalvyContext>
  extends DiscoveryPathsOptions {
  readonly name?: string;
  readonly description?: string;
  readonly transport?: "rpc" | "static";
  readonly staticPages?: readonly RenderLlmsStaticPageEntry[];
  readonly authSchemes?: readonly DiscoveryAuthScheme[];
  readonly includeAction?: (
    entityName: string,
    actionName: string,
    action: RuntimeAction<TCtx>,
  ) => boolean;
  /** Optional note (such as currency units) included only in authenticated capability cards. */
  readonly notes?: string;
  /** Optional pre-resolved allowlist of entity names readable by the current caller. */
  readonly allowedEntities?: ReadonlySet<string>;
  /** When true, emit only `access: "public"` entities, relations, and actions. */
  readonly publicOnly?: boolean;
}

export interface BuildMcpServerCardOptions {
  readonly name: string;
  readonly version?: string;
  readonly description?: string;
  readonly endpoint?: string;
  readonly transportType?: "streamable-http";
  readonly authRequired?: boolean;
  readonly authSchemes?: readonly DiscoveryAuthScheme[];
  readonly resourceMetadataUrl?: string;
}

export interface McpServerCard {
  readonly serverInfo: {
    readonly name: string;
    readonly version: string;
  };
  readonly description?: string;
  readonly transport: {
    readonly type: "streamable-http";
    readonly endpoint: string;
  };
  readonly authentication: {
    readonly required: boolean;
    readonly schemes: readonly DiscoveryAuthScheme[];
    readonly resourceMetadataUrl?: string;
  };
}

export interface BuildOAuthProtectedResourceOptions {
  readonly resource: string;
  readonly authorizationServers: readonly string[];
  readonly bearerMethodsSupported?: readonly ("header" | "body" | "query")[];
  readonly scopesSupported?: readonly string[];
  readonly resourceName?: string;
  readonly resourceDocumentation?: string;
}

export interface OAuthProtectedResourceMetadata {
  readonly resource: string;
  readonly authorization_servers: readonly string[];
  readonly bearer_methods_supported: readonly ("header" | "body" | "query")[];
  readonly scopes_supported?: readonly string[];
  readonly resource_name?: string;
  readonly resource_documentation?: string;
}

export interface BuildWwwAuthenticateOptions {
  readonly resourceMetadataUrl: string;
  readonly realm?: string;
  readonly scope?: readonly string[];
  readonly error?: string;
  readonly errorDescription?: string;
}

export type DiscoveryLinkHeaderOptions = DiscoveryPathsOptions;

export interface CreateDiscoveryHandlerOptions<TCtx extends TalvyContext = TalvyContext>
  extends RenderLlmsMarkdownOptions<TCtx> {
  readonly version?: string;
  /** Resolves the authenticated caller from the request. Returning `null` serves unauthenticated stubs only. */
  readonly getContext?: (request: Request) => Promise<TCtx | null> | TCtx | null;
  /**
   * Whether `GET /.well-known/talvy.json` requires an authenticated context (default `true`, fail-closed).
   * When `true` and `getContext` returns `null` (or is omitted), returns `401` with RFC 9728 `WWW-Authenticate`
   * and zero catalog leakage. Set `false` only for intentionally public catalogs.
   */
  readonly requireAuthForCatalog?: boolean;
  /** Optional discovery manifest capabilities overrides for `GET /.well-known/talvy.json`. */
  readonly capabilities?: Partial<TalvyDiscoveryCapabilities>;
  /** Optional view names by entity for `GET /.well-known/talvy.json`. */
  readonly viewsByEntity?: Readonly<Record<string, readonly string[]>>;
  /** When configured, serves `GET /.well-known/oauth-protected-resource` (RFC 9728). */
  readonly oauth?: BuildOAuthProtectedResourceOptions;
  /** Optional HTML page paths (for example `["/"]`) that negotiate `Accept: text/markdown`. */
  readonly negotiatePaths?: readonly string[];
  /** Explicit URL used in `WWW-Authenticate: Bearer resource_metadata="..."` on 401 responses. */
  readonly resourceMetadataUrl?: string;
  /** Cache-Control header for public metadata routes (server card and OAuth protected resource). */
  readonly publicCacheControl?: string;
}

export type DiscoveryFetchHandler = (request: Request) => Promise<Response | null>;

export interface CreateDiscoveryManifestOptions<
  TCtx extends TalvyContext = TalvyContext,
> {
  readonly name: string;
  readonly description?: string;
  readonly transport?: "rpc" | "static";
  readonly endpoints?: Partial<TalvyDiscoveryEndpoints>;
  readonly capabilities?: Partial<TalvyDiscoveryCapabilities>;
  readonly viewsByEntity?: Readonly<Record<string, readonly string[]>>;
  /** `entityName` is `STANDALONE_ENTITY` for a standalone action. */
  readonly includeAction?: (
    entityName: string,
    actionName: string,
    action: RuntimeAction<TCtx>,
  ) => boolean;
  /** Optional pre-resolved allowlist of entity names readable by the current caller. */
  readonly allowedEntities?: ReadonlySet<string>;
  /** When true, emit only `access: "public"` entities, relations, and actions. */
  readonly publicOnly?: boolean;
}

export function hasEntityAuthorizeRead<TCtx extends TalvyContext>(
  runtime: TalvyRuntime<TCtx>,
): boolean {
  for (const entity of runtime.entities.values()) {
    if (entity.authorizeRead !== undefined) {
      return true;
    }
    for (const rel of Object.values(entity.relationMeta)) {
      if (rel.manyToMany === true && rel.targetAuthorizeRead !== undefined) {
        return true;
      }
    }
  }
  return false;
}

export async function resolveReadableEntities<TCtx extends TalvyContext>(
  runtime: TalvyRuntime<TCtx>,
  ctx: TCtx | null,
): Promise<ReadonlySet<string>> {
  const allowed = new Set<string>();
  const validSession = hasSession(ctx);
  const publicOnly = !validSession && runtime.hasPublicSurface;

  for (const entity of runtime.entities.values()) {
    if (publicOnly) {
      if (entity.access === "public" && entity.authorizeRead === undefined) {
        allowed.add(entity.name);
      }
      continue;
    }
    if (entity.authorizeRead === undefined) {
      allowed.add(entity.name);
      continue;
    }
    if (!validSession) {
      continue;
    }
    try {
      if ((await entity.authorizeRead(ctx)) === true) {
        allowed.add(entity.name);
      }
    } catch {
      // Fail closed when authorizeRead throws.
    }
  }
  // Evaluate unregistered many-to-many targets so relation filtering honors target.authorizeRead and public access.
  for (const entity of runtime.entities.values()) {
    for (const rel of Object.values(entity.relationMeta)) {
      if (
        rel.manyToMany !== true ||
        rel.targetEntity === undefined ||
        runtime.entities.has(rel.targetEntity) ||
        allowed.has(rel.targetEntity)
      ) {
        continue;
      }
      if (publicOnly) {
        if (rel.access === "public" && rel.targetAccess === "public" && rel.targetAuthorizeRead === undefined) {
          allowed.add(rel.targetEntity);
        }
        continue;
      }
      if (rel.targetAuthorizeRead === undefined) {
        allowed.add(rel.targetEntity);
        continue;
      }
      if (!validSession) {
        continue;
      }
      try {
        if ((await rel.targetAuthorizeRead(ctx)) === true) {
          allowed.add(rel.targetEntity);
        }
      } catch {
        // Fail closed when target authorizeRead throws.
      }
    }
  }
  return allowed;
}

function isRelationVisibleInDiscovery<TCtx extends TalvyContext>(
  rel: AnyCompiledEntity<TCtx>["relationMeta"][string] | undefined,
  ctx: TCtx | null,
  allowedEntities?: ReadonlySet<string>,
  publicOnly = false,
): boolean {
  if (rel === undefined) {
    return false;
  }
  if (
    publicOnly &&
    (rel.access !== "public" ||
      (rel.manyToMany === true &&
        (rel.targetAccess !== "public" || rel.targetAuthorizeRead !== undefined)))
  ) {
    return false;
  }
  if (rel.manyToMany !== true) {
    return true;
  }
  if (allowedEntities !== undefined) {
    return rel.targetEntity !== undefined && allowedEntities.has(rel.targetEntity);
  }
  if (rel.targetAuthorizeRead === undefined) {
    return true;
  }
  if (!hasSession(ctx)) {
    return false;
  }
  try {
    const verdict = rel.targetAuthorizeRead(ctx);
    if (verdict === true) {
      return true;
    }
    if (typeof verdict === "object" && verdict !== null && typeof verdict.then === "function") {
      // Async authorizeRead cannot be awaited synchronously; fail closed and suppress unhandled rejections.
      void verdict.then(undefined, () => {});
    }
  } catch {
    return false;
  }
  return false;
}

function getVisibleAggregateNames<TCtx extends TalvyContext>(
  entity: AnyCompiledEntity<TCtx>,
  ctx: TCtx | null,
  allowedEntities?: ReadonlySet<string>,
  publicOnly = false,
): readonly string[] {
  return entity.aggregateNames.filter((aggName) => {
    const spec = entity.aggregateSpecs[aggName];
    if (spec === undefined || spec.kind === "count") {
      return true;
    }
    const field = entity.fields[spec.field];
    if (field === undefined) {
      return false;
    }
    if (field.relationName === null) {
      return true;
    }
    return isRelationVisibleInDiscovery(
      entity.relationMeta[field.relationName],
      ctx,
      allowedEntities,
      publicOnly,
    );
  });
}

function escapeMarkdownLinkLabel(label: string): string {
  return label.replace(/[\r\n]+/g, " ").replace(/[\\[\]]/g, "\\$&");
}

function hasTraversalSegment(pathname: string): boolean {
  for (const segment of pathname.split("/")) {
    let decoded = segment;
    try {
      decoded = decodeURIComponent(segment);
    } catch {
      return true;
    }
    if (CONTROL_CHAR_PATTERN.test(decoded) || decoded === ".." || decoded === "." || decoded.includes("/") || decoded.includes("\\")) {
      return true;
    }
  }
  return false;
}

function assertSafeHeaderValue(label: string, value: string): string {
  if (CONTROL_CHAR_PATTERN.test(value)) {
    throw new TalvyError("INVALID_INPUT", `Invalid header characters in "${label}"`);
  }
  return value;
}

function assertSafeDiscoveryTarget(label: string, value: string): string {
  if (
    value === "" ||
    CONTROL_CHAR_PATTERN.test(value) ||
    WHITESPACE_PATTERN.test(value) ||
    value.includes("\\") ||
    value.includes("<") ||
    value.includes(">") ||
    value.includes('"') ||
    value.includes("?") ||
    value.includes("#")
  ) {
    throw new TalvyError("INVALID_INPUT", `Unsafe discovery target "${label}"`);
  }

  if (value.startsWith("/")) {
    if (value.startsWith("//") || hasTraversalSegment(value)) {
      throw new TalvyError("INVALID_INPUT", `Unsafe discovery target "${label}"`);
    }
    return value;
  }

  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw new TalvyError("INVALID_INPUT", `Unsafe discovery target "${label}"`);
  }

  if (
    !/^https?:\/\/[^/]/i.test(value) ||
    parsed.username !== "" ||
    parsed.password !== "" ||
    parsed.search !== "" ||
    parsed.hash !== "" ||
    hasTraversalSegment(value)
  ) {
    throw new TalvyError("INVALID_INPUT", `Unsafe discovery target "${label}"`);
  }

  return value;
}

function assertSafeAbsoluteUrl(label: string, value: string): string {
  const checked = assertSafeDiscoveryTarget(label, value);
  if (checked.startsWith("/")) {
    throw new TalvyError("INVALID_INPUT", `Expected an absolute http(s) URL for "${label}"`);
  }
  return checked;
}

function normalizeOrigin(origin: string | undefined): string {
  if (origin === undefined || origin === "") {
    return "";
  }
  const trimmed = origin.replace(/\/+$/, "");
  assertSafeAbsoluteUrl("origin", trimmed);
  const parsed = new URL(trimmed);
  if (parsed.pathname !== "/") {
    throw new TalvyError("INVALID_INPUT", 'Discovery "origin" must not include a path');
  }
  return parsed.origin;
}

function normalizeBasePath(basePath: string | undefined): string {
  if (basePath === undefined || basePath === "" || basePath === "/") {
    return "";
  }
  const normalized = basePath.startsWith("/") ? basePath : `/${basePath}`;
  const withoutTrailing = normalized.replace(/\/+$/, "");
  assertSafeDiscoveryTarget("basePath", withoutTrailing);
  return withoutTrailing;
}

function resolvePath(
  label: string,
  path: string,
  origin: string,
  basePath: string,
): string {
  const checked = assertSafeDiscoveryTarget(label, path);
  if (!checked.startsWith("/")) {
    return checked;
  }
  const prefixed = basePath === "" ? checked : `${basePath}${checked}`;
  return origin === "" ? prefixed : `${origin}${prefixed}`;
}

export interface ResolvedDiscoveryPaths {
  readonly manifest: string;
  readonly llms: string;
  readonly index: string;
  readonly mcp: string | null;
  readonly serverCard: string | null;
  readonly oauthProtectedResource: string;
  readonly rpc: string;
}

export function resolveDiscoveryPaths(options: DiscoveryPathsOptions = {}): ResolvedDiscoveryPaths {
  const origin = normalizeOrigin(options.origin);
  const basePath = normalizeBasePath(options.basePath);

  const manifest = resolvePath(
    "manifestPath",
    options.manifestPath ?? DEFAULT_MANIFEST_PATH,
    origin,
    basePath,
  );
  const llms = resolvePath("llmsPath", options.llmsPath ?? DEFAULT_LLMS_PATH, origin, basePath);
  const index = resolvePath("indexPath", options.indexPath ?? DEFAULT_INDEX_PATH, origin, basePath);
  const mcp =
    options.mcpPath === null
      ? null
      : resolvePath("mcpPath", options.mcpPath ?? DEFAULT_MCP_PATH, origin, basePath);
  const serverCard =
    mcp === null || options.serverCardPath === null
      ? null
      : resolvePath(
          "serverCardPath",
          options.serverCardPath ?? DEFAULT_SERVER_CARD_PATH,
          origin,
          basePath,
        );
  const oauthProtectedResource = resolvePath(
    "oauthProtectedResourcePath",
    options.oauthProtectedResourcePath ?? DEFAULT_OAUTH_PROTECTED_RESOURCE_PATH,
    origin,
    basePath,
  );
  const rpc = resolvePath("rpcPath", options.rpcPath ?? DEFAULT_RPC_PATH, origin, basePath).replace(
    /\/+$/,
    "",
  );

  return { manifest, llms, index, mcp, serverCard, oauthProtectedResource, rpc };
}

function escapeHtmlAttribute(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

function escapeQuotedHeaderParam(value: string): string {
  return value.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
}

function normalizePathname(raw: string): string {
  if (raw === "" || raw === "/") {
    return "/";
  }
  const withLeading = raw.startsWith("/") ? raw : `/${raw}`;
  return withLeading.length > 1 ? withLeading.replace(/\/+$/, "") : withLeading;
}

function extractRoutePathname(target: string): string {
  if (target.startsWith("/")) {
    return normalizePathname(target);
  }
  return normalizePathname(new URL(target).pathname);
}

/** Builds an RFC 8288 `Link` header advertising Talvy discovery endpoints. */
export function buildDiscoveryLinkHeader(options?: DiscoveryPathsOptions): string {
  const paths = resolveDiscoveryPaths(options);
  const entries = [
    `<${paths.manifest}>; rel="describedby"; type="application/json"`,
    `<${paths.llms}>; rel="alternate"; type="text/markdown"`,
  ];
  if (paths.mcp !== null) {
    entries.push(`<${paths.mcp}>; rel="mcp"`);
  }
  if (paths.serverCard !== null) {
    entries.push(`<${paths.serverCard}>; rel="describedby"; type="application/json"`);
  }
  return entries.join(", ");
}

/** Renders HTML-escaped `<link>` elements for placement in an HTML `<head>`. */
export function renderTalvyHeadLinks(options?: DiscoveryPathsOptions): string {
  const paths = resolveDiscoveryPaths(options);
  const tags = [
    `<link rel="describedby" href="${escapeHtmlAttribute(paths.manifest)}" type="application/json">`,
    `<link rel="alternate" href="${escapeHtmlAttribute(paths.llms)}" type="text/markdown">`,
  ];
  if (paths.mcp !== null) {
    tags.push(`<link rel="mcp" href="${escapeHtmlAttribute(paths.mcp)}">`);
  }
  if (paths.serverCard !== null) {
    tags.push(
      `<link rel="describedby" href="${escapeHtmlAttribute(paths.serverCard)}" type="application/json">`,
    );
  }
  return tags.join("\n");
}

interface ParsedMediaRange {
  readonly type: string;
  readonly q: number;
}

function stripQuotedStrings(input: string): string {
  if (!input.includes('"')) {
    return input;
  }
  const parts: string[] = [];
  let cursor = 0;
  let i = 0;
  while (i < input.length) {
    if (input.charCodeAt(i) !== 34) {
      i += 1;
      continue;
    }
    if (i > cursor) {
      parts.push(input.slice(cursor, i));
    }
    parts.push('""');
    i += 1;
    while (i < input.length) {
      const code = input.charCodeAt(i);
      if (code === 92) {
        i += 2;
        continue;
      }
      if (code === 34) {
        i += 1;
        break;
      }
      i += 1;
    }
    cursor = i;
  }
  if (cursor < input.length) {
    parts.push(input.slice(cursor));
  }
  return parts.join("");
}

function parseAcceptMediaRanges(acceptHeader: string): readonly ParsedMediaRange[] {
  const ranges: ParsedMediaRange[] = [];
  // Quoted parameter values can contain commas, semicolons and escaped quotes.
  const unquoted = stripQuotedStrings(acceptHeader);
  for (const part of unquoted.split(",")) {
    const segments = part
      .split(";")
      .map((segment) => segment.trim())
      .filter((segment) => segment.length > 0);
    const mediaType = segments[0]?.toLowerCase();
    if (mediaType === undefined || mediaType.length === 0) {
      continue;
    }

    let q: number | undefined;
    let validQ = true;
    for (const param of segments.slice(1)) {
      const eqIdx = param.indexOf("=");
      const key = (eqIdx === -1 ? param : param.slice(0, eqIdx)).trim().toLowerCase();
      if (key !== "q") {
        continue;
      }
      const rawValue = param.slice(eqIdx + 1).trim();
      if (q !== undefined || !/^(?:0(?:\.\d{0,3})?|1(?:\.0{0,3})?)$/.test(rawValue)) {
        validQ = false;
        break;
      }
      q = Number(rawValue);
    }

    if (validQ) {
      ranges.push({ type: mediaType, q: q ?? 1 });
    }
  }
  return ranges;
}

function readAcceptHeader(
  acceptHeaderOrRequest: string | Request | Headers | null | undefined,
): string | null {
  if (acceptHeaderOrRequest === null || acceptHeaderOrRequest === undefined) {
    return null;
  }
  if (typeof acceptHeaderOrRequest === "string") {
    return acceptHeaderOrRequest;
  }
  if (acceptHeaderOrRequest instanceof Headers) {
    return acceptHeaderOrRequest.get("accept");
  }
  return acceptHeaderOrRequest.headers.get("accept");
}

/**
 * Returns true when an HTTP `Accept` header explicitly requests `text/markdown` with quality value
 * greater than zero and at least as high as `text/html`. Wildcards never trigger Markdown.
 */
export function prefersMarkdown(
  acceptHeaderOrRequest: string | Request | Headers | null | undefined,
): boolean {
  const raw = readAcceptHeader(acceptHeaderOrRequest);
  if (raw === null || raw.trim().length === 0) {
    return false;
  }
  const ranges = parseAcceptMediaRanges(raw);
  let markdownQ = -1;
  let htmlQ = -1;
  let textQ = -1;
  let anyQ = 0;

  for (const range of ranges) {
    if (range.type === "text/markdown") {
      markdownQ = Math.max(markdownQ, range.q);
    } else if (range.type === "text/html") {
      htmlQ = Math.max(htmlQ, range.q);
    } else if (range.type === "text/*") {
      textQ = Math.max(textQ, range.q);
    } else if (range.type === "*/*") {
      anyQ = Math.max(anyQ, range.q);
    }
  }

  const htmlPreference = htmlQ >= 0 ? htmlQ : textQ >= 0 ? textQ : anyQ;
  return markdownQ > 0 && markdownQ >= htmlPreference;
}

/** Builds a Talvy MCP server card with public transport and auth metadata only. */
export function buildMcpServerCard(options: BuildMcpServerCardOptions): McpServerCard {
  const name = options.name.trim();
  if (name === "") {
    throw new TalvyError("INVALID_INPUT", 'MCP server card "name" must not be empty');
  }
  const version = (options.version ?? "1.0.0").trim();
  if (version === "") {
    throw new TalvyError("INVALID_INPUT", 'MCP server card "version" must not be empty');
  }
  const endpoint = assertSafeDiscoveryTarget("endpoint", options.endpoint ?? DEFAULT_MCP_PATH);
  const resourceMetadataUrl =
    options.resourceMetadataUrl !== undefined
      ? assertSafeDiscoveryTarget("resourceMetadataUrl", options.resourceMetadataUrl)
      : undefined;
  const schemes: readonly DiscoveryAuthScheme[] =
    options.authSchemes !== undefined && options.authSchemes.length > 0
      ? [...options.authSchemes]
      : ["bearer", "cookie"];

  return {
    serverInfo: { name, version },
    ...(options.description !== undefined ? { description: options.description } : {}),
    transport: {
      type: options.transportType ?? "streamable-http",
      endpoint,
    },
    authentication: {
      required: options.authRequired ?? true,
      schemes,
      ...(resourceMetadataUrl !== undefined ? { resourceMetadataUrl } : {}),
    },
  };
}

/** Builds an RFC 9728 `/.well-known/oauth-protected-resource` metadata document. */
export function buildOAuthProtectedResource(
  options: BuildOAuthProtectedResourceOptions,
): OAuthProtectedResourceMetadata {
  const resource = assertSafeAbsoluteUrl("resource", options.resource);
  if (options.authorizationServers.length === 0) {
    throw new TalvyError(
      "INVALID_INPUT",
      "OAuth protected resource metadata requires at least one authorization server",
    );
  }
  const authorizationServers = options.authorizationServers.map((server, idx) =>
    assertSafeAbsoluteUrl(`authorizationServers[${idx}]`, server),
  );
  const resourceDocumentation =
    options.resourceDocumentation !== undefined
      ? assertSafeAbsoluteUrl("resourceDocumentation", options.resourceDocumentation)
      : undefined;

  return {
    resource,
    authorization_servers: authorizationServers,
    bearer_methods_supported:
      options.bearerMethodsSupported !== undefined && options.bearerMethodsSupported.length > 0
        ? [...options.bearerMethodsSupported]
        : ["header"],
    ...(options.scopesSupported !== undefined && options.scopesSupported.length > 0
      ? { scopes_supported: [...options.scopesSupported] }
      : {}),
    ...(options.resourceName !== undefined ? { resource_name: options.resourceName } : {}),
    ...(resourceDocumentation !== undefined
      ? { resource_documentation: resourceDocumentation }
      : {}),
  };
}

/** Builds an RFC 9728 `WWW-Authenticate` challenge header for `401` responses. */
export function buildWwwAuthenticateHeader(options: BuildWwwAuthenticateOptions): string {
  const resourceMetadataUrl = assertSafeDiscoveryTarget(
    "resourceMetadataUrl",
    options.resourceMetadataUrl,
  );
  const parts: string[] = [];

  if (options.realm !== undefined) {
    const realm = assertSafeHeaderValue("realm", options.realm);
    parts.push(`realm="${escapeQuotedHeaderParam(realm)}"`);
  }

  parts.push(`resource_metadata="${escapeQuotedHeaderParam(resourceMetadataUrl)}"`);

  if (options.scope !== undefined && options.scope.length > 0) {
    const scope = assertSafeHeaderValue("scope", options.scope.join(" "));
    parts.push(`scope="${escapeQuotedHeaderParam(scope)}"`);
  }
  if (options.error !== undefined) {
    const error = assertSafeHeaderValue("error", options.error);
    parts.push(`error="${escapeQuotedHeaderParam(error)}"`);
  }
  if (options.errorDescription !== undefined) {
    const description = assertSafeHeaderValue("errorDescription", options.errorDescription);
    parts.push(`error_description="${escapeQuotedHeaderParam(description)}"`);
  }

  return `Bearer ${parts.join(", ")}`;
}

export interface ResolveAuthChallengeOptions {
  readonly resourceMetadataUrl?: string;
  readonly bearerChallenge?: boolean;
}

/**
 * Resolves the `WWW-Authenticate` header value for a `401` response based on the caller's
 * incoming `Authorization` header classification (`"bearer"`, `"other"`, or `"none"`).
 */
export function resolveUnauthorizedWwwAuthenticate(
  authKind: AuthorizationHeaderKind,
  options?: ResolveAuthChallengeOptions,
): string | undefined {
  const resourceMetadataUrl = options?.resourceMetadataUrl;
  if (authKind === "bearer") {
    return resourceMetadataUrl !== undefined
      ? buildWwwAuthenticateHeader({ resourceMetadataUrl, error: "invalid_token" })
      : 'Bearer error="invalid_token"';
  }
  if (authKind === "other") {
    return resourceMetadataUrl !== undefined
      ? buildWwwAuthenticateHeader({ resourceMetadataUrl })
      : "Bearer";
  }
  if (resourceMetadataUrl !== undefined) {
    return buildWwwAuthenticateHeader({ resourceMetadataUrl });
  }
  return options?.bearerChallenge === true ? "Bearer" : undefined;
}

function formatAuthRequirementLine(schemes: readonly DiscoveryAuthScheme[]): string {
  const methods: string[] = [];
  if (schemes.includes("bearer") || schemes.includes("oauth2")) {
    methods.push("an `Authorization: Bearer <token>` header");
  }
  if (schemes.includes("cookie")) {
    methods.push("a valid session cookie");
  }
  if (methods.length === 0) {
    return "Authentication is required before resource schemas or operations are exposed.";
  }
  return `Authentication is required. Provide ${methods.join(" or ")}.`;
}

function readActionParamsSummary(
  paramSchema: z.ZodObject<z.ZodRawShape>,
): {
  readonly signature: string;
  readonly sampleParams: Record<string, unknown>;
} {
  const raw = z.toJSONSchema(paramSchema, { io: "input", unrepresentable: "any" });
  const props = isPlainObject(raw["properties"]) ? raw["properties"] : {};
  const required = new Set(
    Array.isArray(raw["required"])
      ? raw["required"].filter((entry): entry is string => typeof entry === "string")
      : [],
  );
  const entries = Object.entries(props);
  if (entries.length === 0) {
    return { signature: "", sampleParams: {} };
  }

  const parts: string[] = [];
  const sampleParams: Record<string, unknown> = {};

  for (const [key, propSchema] of entries) {
    const schemaObj = isPlainObject(propSchema) ? propSchema : {};
    const type = typeof schemaObj["type"] === "string" ? schemaObj["type"] : "unknown";
    parts.push(`${key}${required.has(key) ? "" : "?"}: ${type}`);

    if (Array.isArray(schemaObj["enum"]) && schemaObj["enum"].length > 0) {
      sampleParams[key] = schemaObj["enum"][0];
    } else if (type === "integer" || type === "number") {
      sampleParams[key] = typeof schemaObj["minimum"] === "number" ? schemaObj["minimum"] : 1;
    } else if (type === "boolean") {
      sampleParams[key] = true;
    } else {
      sampleParams[key] = `<${key}>`;
    }
  }

  return { signature: `{ ${parts.join(", ")} }`, sampleParams };
}

function isKeyLikeField(field: string, entityKey: string): boolean {
  return (
    field === entityKey ||
    field === "id" ||
    field.endsWith(".id") ||
    field.endsWith("_id") ||
    /Id$/.test(field)
  );
}

function isMeaningfulSumAggregate(agg: string, entityKey: string): boolean {
  if (!agg.startsWith("sum_")) {
    return false;
  }
  return !isKeyLikeField(agg.slice(4), entityKey);
}

function buildDynamicExamples<TCtx extends TalvyContext>(
  entities: readonly AnyCompiledEntity<TCtx>[],
  actions: readonly {
    readonly entity: string;
    readonly name: string;
    readonly sampleParams: Record<string, unknown>;
  }[],
  rpcPath: string,
  ctx: TCtx | null,
  allowedEntities?: ReadonlySet<string>,
  publicOnly = false,
): readonly string[] {
  const visibleAggregatesOf = (entity: AnyCompiledEntity<TCtx>): readonly string[] =>
    getVisibleAggregateNames(entity, ctx, allowedEntities, publicOnly);
  const primary =
    entities.find((entity) =>
      visibleAggregatesOf(entity).some((agg) => isMeaningfulSumAggregate(agg, entity.key)),
    ) ?? entities[0];
  const secondary = entities.find((entity) => entity.name !== primary?.name) ?? primary;
  const visibleLazyOf = (entity: AnyCompiledEntity<TCtx>): readonly string[] =>
    entity.lazyRelationNames.filter((relName) =>
      isRelationVisibleInDiscovery(entity.relationMeta[relName], ctx, allowedEntities, publicOnly),
    );
  const lazyEntity = entities.find((entity) => visibleLazyOf(entity).length > 0);
  const firstAction = actions[0];

  const examples: string[] = [];

  if (primary !== undefined) {
    const sumAgg = visibleAggregatesOf(primary).find((agg) =>
      isMeaningfulSumAggregate(agg, primary.key),
    );
    const aggName = sumAgg ?? "count";
    const aggField = sumAgg !== undefined ? sumAgg.slice(4) : undefined;
    const enumField = primary.fieldList.find(
      (field) =>
        field.relationName === null &&
        field.enumValues !== undefined &&
        field.enumValues.length > 0 &&
        primary.filterOperators[field.path]?.includes("eq") && !field.computed,
    );
    const groupField =
      enumField?.path ??
      primary.fieldList.find(
        (field) =>
          !field.computed &&
          field.relationName === null &&
          !isKeyLikeField(field.column, primary.key) &&
          field.column !== aggField,
      )?.path ??
      primary.fieldList.find(
        (field) =>
          !field.computed &&
          field.relationName === null &&
          field.column !== primary.key &&
          field.column !== aggField,
      )?.path ??
      primary.fieldList.find(
        (field) =>
          !field.computed &&
          field.relationName === null &&
          field.column !== primary.key,
      )?.path ??
      primary.key;

    const sampleWhere =
      enumField !== undefined && enumField.enumValues?.[0] !== undefined
        ? { [enumField.path]: enumField.enumValues[0] }
        : undefined;

    const groupedPayload: Record<string, unknown> = {
      entity: primary.name,
      ...(sampleWhere !== undefined ? { where: sampleWhere } : {}),
      groupBy: [groupField],
      aggregate: aggName,
      orderBy: `${aggName}:desc`,
    };
    examples.push(`- Grouped aggregate: \`${JSON.stringify(groupedPayload)}\``);

    if (lazyEntity !== undefined) {
      const lazyRel = visibleLazyOf(lazyEntity)[0];
      if (lazyRel !== undefined) {
        const includePayload = {
          entity: lazyEntity.name,
          include: [lazyRel],
          limit: 10,
        };
        examples.push(`- Lazy relation include: \`${JSON.stringify(includePayload)}\``);
      }
    }

    const batchItemA: Record<string, unknown> = {
      entity: primary.name,
      ...(sampleWhere !== undefined ? { where: sampleWhere } : {}),
      aggregate: "count",
    };
    const batchItemB: Record<string, unknown> = {
      entity: secondary !== undefined ? secondary.name : primary.name,
      limit: 10,
    };
    examples.push(`- Batch read: \`${JSON.stringify({ batch: [batchItemA, batchItemB] })}\``);
  }

  if (firstAction !== undefined) {
    const actionPayload: Record<string, unknown> =
      firstAction.entity === STANDALONE_ENTITY
        ? {
            action: firstAction.name,
            ...(Object.keys(firstAction.sampleParams).length > 0
              ? { params: firstAction.sampleParams }
              : {}),
          }
        : {
            entity: firstAction.entity,
            action: firstAction.name,
            ids: ["<id>"],
            ...(Object.keys(firstAction.sampleParams).length > 0
              ? { params: firstAction.sampleParams }
              : {}),
          };
    examples.push(
      `- Stage or execute action (\`POST ${rpcPath}/action\`): \`${JSON.stringify(actionPayload)}\``,
    );
  }

  return examples;
}

function renderUnauthorizedMarkdown<TCtx extends TalvyContext>(
  options: RenderLlmsMarkdownOptions<TCtx>,
  paths: ResolvedDiscoveryPaths,
): string {
  const name = options.name ?? "Talvy API";
  const schemes: readonly DiscoveryAuthScheme[] =
    options.authSchemes !== undefined && options.authSchemes.length > 0
      ? options.authSchemes
      : ["bearer", "cookie"];
  const lines = [
    `# ${name}`,
    "",
    ...(options.description !== undefined ? [options.description, ""] : []),
    formatAuthRequirementLine(schemes),
    ...(schemes.includes("oauth2") ? [`OAuth Protected Resource Metadata (RFC 9728): ${paths.oauthProtectedResource}`] : []),
    ...(paths.serverCard !== null ? [`MCP Server Card: ${paths.serverCard}`] : []),
    "",
  ];
  return lines.join("\n");
}

/**
 * Renders the Markdown v2 capability card for `/llms.txt` and `Accept: text/markdown` responses.
 * When `ctx` is `null`, authenticated-only runtimes return only public auth and discovery metadata,
 * whereas hybrid runtimes with `runtime.hasPublicSurface` render only `access: "public"` entities,
 * public relations, and public reversible actions.
 */
export function renderLlmsMarkdown<TCtx extends TalvyContext>(
  runtime: TalvyRuntime<TCtx>,
  ctx: TCtx | null,
  options: RenderLlmsMarkdownOptions<TCtx> = {},
): string {
  const paths = resolveDiscoveryPaths(options);
  const name = options.name ?? "Talvy API";
  const schemes: readonly DiscoveryAuthScheme[] =
    options.authSchemes !== undefined && options.authSchemes.length > 0
      ? options.authSchemes
      : ["bearer", "cookie"];

  const authenticated = hasSession(ctx);
  const publicOnly = options.publicOnly === true || (!authenticated && runtime.hasPublicSurface);

  if (!authenticated && !publicOnly) {
    return renderUnauthorizedMarkdown(options, paths);
  }

  const descriptors = runtime.getToolDescriptors(publicOnly ? { publicOnly: true } : undefined);
  const entitiesWithTools = new Set(descriptors.map((descriptor) => descriptor.entity));
  const hasGlobalTools = entitiesWithTools.has("*");

  const visibleEntities: AnyCompiledEntity<TCtx>[] = [];
  const entityLines: string[] = [];
  const actionLines: string[] = [];
  const exampleActions: Array<{
    readonly entity: string;
    readonly name: string;
    readonly sampleParams: Record<string, unknown>;
  }> = [];

  for (const entity of runtime.entities.values()) {
    if (publicOnly && (entity.access !== "public" || entity.authorizeRead !== undefined)) {
      continue;
    }
    if (!hasGlobalTools && !entitiesWithTools.has(entity.name)) {
      continue;
    }
    if (options.allowedEntities !== undefined) {
      if (!options.allowedEntities.has(entity.name)) {
        continue;
      }
    } else if (authenticated && entity.authorizeRead !== undefined) {
      let readable = false;
      try {
        const verdict = entity.authorizeRead(ctx);
        if (verdict === true) {
          readable = true;
        } else if (
          typeof verdict === "object" &&
          verdict !== null &&
          typeof verdict.then === "function"
        ) {
          // Async authorizeRead cannot be awaited synchronously; fail closed and suppress unhandled rejections.
          void verdict.then(undefined, () => {});
        }
      } catch {
        readable = false;
      }
      if (!readable) {
        continue;
      }
    }
    visibleEntities.push(entity);

    const fields = entity.fieldList
      .filter((field) => field.relationName === null)
      .map((field) =>
        field.enumValues !== undefined && field.enumValues.length > 0
          ? `${field.column}[${field.enumValues.join("|")}]`
          : field.column,
      );
    const visibleRelations = Object.entries(entity.relationMeta).filter(([, meta]) =>
      isRelationVisibleInDiscovery(meta, ctx, options.allowedEntities, publicOnly),
    );
    const visibleRelationSet = new Set(visibleRelations.map(([relName]) => relName));
    const relations = visibleRelations.map(([relName, meta]) =>
      meta.lazy
        ? `include:["${relName}"]{${meta.expose.join(",")}}`
        : `${relName}.{${meta.expose.join(",")}}`,
    );
    const relSuffix = relations.length > 0 ? `; rel: ${relations.join(", ")}` : "";
    const filters = entity.filterablePaths
      .filter((path) => {
        const dot = path.indexOf(".");
        if (dot <= 0) {
          return true;
        }
        const relName = path.slice(0, dot);
        const meta = entity.relationMeta[relName];
        if (publicOnly && meta !== undefined && !visibleRelationSet.has(relName)) {
          return false;
        }
        return meta?.manyToMany !== true || visibleRelationSet.has(relName);
      })
      .map((path) => `${path}(${entity.filterOperators[path]?.join("|")})`);
    const filterSuffix = filters.length > 0 ? `; filters: ${filters.join(", ")}` : "";
    const visibleAggregates = getVisibleAggregateNames(
      entity,
      ctx,
      options.allowedEntities,
      publicOnly,
    );
    const aggSuffix =
      visibleAggregates.length > 0 ? `; aggregates: ${visibleAggregates.join("|")}` : "";
    entityLines.push(`- \`${entity.name}\`: ${fields.join(", ")}${relSuffix}${filterSuffix}${aggSuffix}`);

    for (const actionName of entity.actionNames) {
      const action = entity.actions[actionName];
      if (
        action === undefined ||
        !action.discoverable ||
        (publicOnly && action.access !== "public") ||
        options.includeAction?.(entity.name, actionName, action) === false
      ) {
        continue;
      }
      const approvalNote =
        action.risk === "irreversible" ? "irreversible, stages human approval" : "reversible";
      const { signature, sampleParams } = readActionParamsSummary(action.paramSchema);
      const paramSuffix = signature !== "" ? ` params: ${signature}.` : "";
      const description = action.description ?? `Execute ${actionName}`;
      actionLines.push(`- \`${entity.name}.${actionName}\` (${approvalNote}):${paramSuffix} ${description}`);
      exampleActions.push({ entity: entity.name, name: actionName, sampleParams });
    }
  }

  for (const [actionName, action] of runtime.actions) {
    if (
      !action.discoverable ||
      (publicOnly && action.access !== "public") ||
      options.includeAction?.(STANDALONE_ENTITY, actionName, action) === false
    ) {
      continue;
    }
    const approvalNote =
      action.risk === "irreversible" ? "irreversible, stages human approval" : "reversible";
    const { signature, sampleParams } = readActionParamsSummary(action.paramSchema);
    const paramSuffix = signature !== "" ? ` params: ${signature}.` : "";
    const description = action.description ?? `Execute ${actionName}`;
    actionLines.push(`- \`${actionName}\` (${approvalNote}):${paramSuffix} ${description}`);
    exampleActions.push({ entity: STANDALONE_ENTITY, name: actionName, sampleParams });
  }

  const isStatic = options.transport === "static";
  const exampleLines = buildDynamicExamples(
    visibleEntities,
    isStatic ? [] : exampleActions,
    paths.rpc,
    ctx,
    options.allowedEntities,
    publicOnly,
  );
  const hasHiddenPrivateSurface =
    publicOnly &&
    (visibleEntities.length < runtime.entities.size ||
      [...runtime.entities.values()].some((entity) =>
        Object.values(entity.actions).some((action) => action.access !== "public"),
      ) ||
      [...runtime.actions.values()].some((action) => action.access !== "public"));

  const endpointLines = isStatic
    ? [
        `- \`GET ${paths.manifest}\`: Machine-readable static discovery manifest.`,
        `- \`GET ${paths.index}\`: Structured JSON index of all pages and articles (metadata, categories, tags, word counts, headings, excerpts).`,
        "- Clean Markdown per page is available at each page's `markdownUrl` (for example `/posts/<slug>.md`).",
        `- Automated browsers expose \`window.talvy\` (or WebMCP \`talvy_query\`) backed by \`${paths.index}\`.`,
      ]
    : [
        `- \`POST ${paths.rpc}/query\`: Query one page or a batch. Use \`groupBy\` to aggregate all matches.`,
        `- \`POST ${paths.rpc}/action\`: Execute or stage an action. Irreversible actions return \`status: "awaiting_human_confirmation"\` and optional \`approvalUrl\`.`,
        `- \`POST ${paths.rpc}/confirmations\`: Read-only approval status check \`{"confirmationId":"<id>"}\`.`,
        ...(paths.mcp !== null
          ? [`- \`POST ${paths.mcp}\`: Streamable HTTP MCP endpoint. Use \`tools/list\` for available tools.`]
          : []),
        `- \`GET ${paths.manifest}\`: Machine-readable discovery manifest.`,
      ];

  const staticPageLines =
    isStatic && options.staticPages !== undefined && options.staticPages.length > 0
      ? options.staticPages.map(
          (page) =>
            `- [${escapeMarkdownLinkLabel(page.title)}](${page.markdownUrl}) | ${page.kind}${page.date ? ` | ${page.date}` : ""}${page.category ? ` | ${page.category}` : ""}${page.tags.length ? ` | tags: ${page.tags.join(", ")}` : ""} | ${page.wordCount} words`,
        )
      : [];

  const lines = [
    `# ${name}`,
    "",
    ...(options.description !== undefined ? [options.description] : []),
    ...(options.notes !== undefined ? [options.notes] : []),
    ...(options.description !== undefined || options.notes !== undefined ? [""] : []),
    "## Endpoints",
    ...endpointLines,
    "",
    "## Query Rules & 1-Line JSON Examples",
    '- `aggregate` MUST be a single string (`"sum_<field>"` or `"count"`), NEVER an array.',
    '- Use the listed `where` operators for each field. With `eq`, shorthand `{"field":"value"}` equals `{"field":{"eq":"value"}}`.',
    "- `include` is ONLY for lazy relations; eager relation fields (`rel.field`) go directly in `fields`, `where`, or `groupBy`.",
    ...exampleLines,
    ...(entityLines.length > 0 ? ["", "## Entities", ...entityLines] : []),
    ...(!isStatic && actionLines.length > 0 ? ["", "## Actions", ...actionLines] : []),
    ...(staticPageLines.length > 0 ? ["", "## Pages", ...staticPageLines] : []),
    ...(hasHiddenPrivateSurface
      ? [
          "",
          "## Authentication",
          formatAuthRequirementLine(schemes),
          ...(schemes.includes("oauth2")
            ? [`OAuth Protected Resource Metadata (RFC 9728): ${paths.oauthProtectedResource}`]
            : []),
        ]
      : []),
    "",
  ];

  return lines.join("\n");
}

const UNAUTHORIZED_CATALOG_BODY = JSON.stringify({
  error: {
    code: "UNAUTHORIZED",
    message: "Authentication required",
  },
});

export interface ManifestResponderOptions<TCtx extends TalvyContext> {
  readonly requireAuthForCatalog: boolean;
  readonly getContext: ((request: Request) => Promise<TCtx | null> | TCtx | null) | undefined;
  readonly defaultBody: string;
  readonly buildFilteredBody: ((ctx: TCtx | null) => Promise<string>) | null;
  readonly publicCacheControl: string;
  readonly wwwAuthenticateHeader: string;
  readonly resolveWwwAuthenticate?: (authKind: AuthorizationHeaderKind) => string;
  readonly publicLinkHeader: string | undefined;
  readonly authLinkHeader: string;
  readonly varyHeader: string;
}

/** Shared `/.well-known/talvy.json` response builder used by discovery and standalone well-known handlers. */
export function createManifestResponder<TCtx extends TalvyContext>(
  options: ManifestResponderOptions<TCtx>,
): (request?: Request) => Promise<Response> {
  const {
    requireAuthForCatalog,
    getContext,
    defaultBody,
    buildFilteredBody,
    publicCacheControl,
    wwwAuthenticateHeader,
    resolveWwwAuthenticate,
    publicLinkHeader,
    authLinkHeader,
    varyHeader,
  } = options;

  const buildUnauthorized = (isHead: boolean, authKind: AuthorizationHeaderKind): Response =>
    new Response(isHead ? null : UNAUTHORIZED_CATALOG_BODY, {
      status: 401,
      headers: {
        "content-type": "application/json; charset=utf-8",
        "www-authenticate": resolveWwwAuthenticate?.(authKind) ?? wwwAuthenticateHeader,
        link: authLinkHeader,
        vary: varyHeader,
        "cache-control": "no-store",
        "x-content-type-options": "nosniff",
      },
    });

  return async (request) => {
    const isHead = request?.method.toUpperCase() === "HEAD";
    const authKind = inspectAuthorizationHeader(request);
    let ctx: TCtx | null = null;
    if (request !== undefined && getContext !== undefined) {
      try {
        ctx = await getContext(request);
      } catch (error) {
        if (isTalvyError(error) && error.code === "UNAUTHORIZED") {
          return buildUnauthorized(isHead, authKind);
        }
        throw error;
      }
    }

    if (!hasSession(ctx) && (requireAuthForCatalog || authKind !== "none")) {
      return buildUnauthorized(isHead, authKind);
    }

    if (!requireAuthForCatalog) {
      const body = buildFilteredBody !== null ? await buildFilteredBody(ctx) : defaultBody;
      return new Response(isHead ? null : body, {
        status: 200,
        headers: {
          "content-type": "application/json; charset=utf-8",
          ...(publicLinkHeader !== undefined ? { link: publicLinkHeader } : {}),
          ...(getContext !== undefined
            ? {
                vary: varyHeader,
                "cache-control": "private, no-store",
              }
            : { "cache-control": publicCacheControl }),
          "x-content-type-options": "nosniff",
        },
      });
    }

    const body = buildFilteredBody !== null ? await buildFilteredBody(ctx) : defaultBody;
    return new Response(isHead ? null : body, {
      status: 200,
      headers: {
        "content-type": "application/json; charset=utf-8",
        link: authLinkHeader,
        vary: varyHeader,
        "cache-control": "private, no-store",
        "x-content-type-options": "nosniff",
      },
    });
  };
}

/**
 * Framework-agnostic Fetch API discovery handler serving `/llms.txt`,
 * `/.well-known/mcp/server-card.json`, optional `/.well-known/oauth-protected-resource`,
 * and optional `Accept: text/markdown` negotiation on configured page paths.
 * Returns `null` when the request does not match a discovery route or negotiation rule.
 */
export function createDiscoveryHandler<TCtx extends TalvyContext>(
  runtime: TalvyRuntime<TCtx>,
  options: CreateDiscoveryHandlerOptions<TCtx> = {},
): DiscoveryFetchHandler {
  const paths = resolveDiscoveryPaths(options);
  const linkHeader = buildDiscoveryLinkHeader(options);
  const publicCacheControl = assertSafeHeaderValue(
    "publicCacheControl",
    options.publicCacheControl ?? DEFAULT_PUBLIC_CACHE_CONTROL,
  );

  const llmsRoutePath = extractRoutePathname(paths.llms);
  const manifestRoutePath = extractRoutePathname(paths.manifest);
  const serverCardRoutePath =
    paths.serverCard !== null ? extractRoutePathname(paths.serverCard) : null;
  const oauthRoutePath = extractRoutePathname(paths.oauthProtectedResource);
  const hasPublicSurface = runtime.hasPublicSurface;
  const requireAuthForCatalog = options.requireAuthForCatalog ?? !hasPublicSurface;
  const negotiatePathSet = new Set(
    (options.negotiatePaths ?? []).map((pathname) => {
      const checked = assertSafeDiscoveryTarget("negotiatePaths", pathname);
      return extractRoutePathname(checked);
    }),
  );

  const resourceMetadataUrl =
    options.resourceMetadataUrl !== undefined
      ? assertSafeDiscoveryTarget("resourceMetadataUrl", options.resourceMetadataUrl)
      : options.oauth ? paths.oauthProtectedResource : undefined;

  const needsPerCallerAuthz = hasEntityAuthorizeRead(runtime) || hasPublicSurface;
  const buildManifestBody = (
    allowedEntities?: ReadonlySet<string>,
    publicOnly = false,
  ): string =>
    JSON.stringify(
      createDiscoveryManifest(runtime, {
        name: options.name ?? "Talvy API",
        ...(options.description !== undefined ? { description: options.description } : {}),
        endpoints: {
          rpc: paths.rpc,
          ...(paths.mcp !== null ? { mcp: paths.mcp } : {}),
          manifest: paths.manifest,
          llms: paths.llms,
        },
        ...(options.capabilities !== undefined ? { capabilities: options.capabilities } : {}),
        ...(options.viewsByEntity !== undefined ? { viewsByEntity: options.viewsByEntity } : {}),
        ...(options.includeAction !== undefined ? { includeAction: options.includeAction } : {}),
        ...(allowedEntities !== undefined ? { allowedEntities } : {}),
        ...(publicOnly ? { publicOnly: true } : {}),
      }),
    );

  const manifestBody = buildManifestBody();

  const serverCardBody =
    serverCardRoutePath !== null
      ? JSON.stringify(
          buildMcpServerCard({
            name: options.name ?? "talvy",
            ...(options.version !== undefined ? { version: options.version } : {}),
            ...(options.description !== undefined ? { description: options.description } : {}),
            ...(paths.mcp !== null ? { endpoint: paths.mcp } : {}),
            ...(options.authSchemes !== undefined ? { authSchemes: options.authSchemes } : {}),
            ...(resourceMetadataUrl ? { resourceMetadataUrl } : {}),
            authRequired: !hasPublicSurface,
          }),
        )
      : null;

  const oauthBody =
    options.oauth !== undefined
      ? JSON.stringify(buildOAuthProtectedResource(options.oauth))
      : null;

  const wwwAuthenticateHeader = resourceMetadataUrl ? buildWwwAuthenticateHeader({ resourceMetadataUrl }) : "Bearer";
  const resolveWwwAuthenticate = (authKind: AuthorizationHeaderKind): string =>
    resolveUnauthorizedWwwAuthenticate(authKind, {
      ...(resourceMetadataUrl !== undefined ? { resourceMetadataUrl } : {}),
      bearerChallenge: true,
    }) ?? wwwAuthenticateHeader;

  const resolveDiscoveryContext = async (
    request: Request,
  ): Promise<
    | { readonly ok: true; readonly ctx: TCtx | null; readonly authKind: AuthorizationHeaderKind }
    | { readonly ok: false; readonly authKind: AuthorizationHeaderKind }
  > => {
    const authKind = inspectAuthorizationHeader(request);
    if (options.getContext === undefined) {
      if (authKind !== "none") {
        return { ok: false, authKind };
      }
      return { ok: true, ctx: null, authKind };
    }
    let ctx: TCtx | null;
    try {
      ctx = await options.getContext(request);
    } catch (error) {
      if (isTalvyError(error) && error.code === "UNAUTHORIZED") {
        return { ok: false, authKind };
      }
      throw error;
    }
    if (!hasSession(ctx)) {
      if (authKind !== "none") {
        return { ok: false, authKind };
      }
      return { ok: true, ctx: null, authKind };
    }
    return { ok: true, ctx, authKind };
  };

  const respondManifest = createManifestResponder({
    requireAuthForCatalog,
    getContext: options.getContext,
    defaultBody: manifestBody,
    buildFilteredBody: needsPerCallerAuthz
      ? async (ctx) =>
          buildManifestBody(
            await resolveReadableEntities(runtime, ctx),
            hasPublicSurface && !hasSession(ctx),
          )
      : null,
    publicCacheControl,
    wwwAuthenticateHeader,
    resolveWwwAuthenticate,
    publicLinkHeader: linkHeader,
    authLinkHeader: linkHeader,
    varyHeader: "Accept, Cookie, Authorization",
  });

  return async function handleDiscoveryRequest(request: Request): Promise<Response | null> {
    const method = request.method.toUpperCase();
    if (method !== "GET" && method !== "HEAD") {
      return null;
    }

    const pathname = normalizePathname(new URL(request.url).pathname);
    const isHead = method === "HEAD";

    if (pathname === manifestRoutePath) {
      return respondManifest(request);
    }

    if (pathname === llmsRoutePath) {
      const resolved = await resolveDiscoveryContext(request);
      if (!resolved.ok) {
        const body = renderUnauthorizedMarkdown(options, paths);
        return new Response(isHead ? null : body, {
          status: 401,
          headers: {
            "content-type": "text/markdown; charset=utf-8",
            "www-authenticate": resolveWwwAuthenticate(resolved.authKind),
            link: linkHeader,
            vary: "Accept, Cookie, Authorization",
            "cache-control": "no-store",
            "x-content-type-options": "nosniff",
          },
        });
      }
      const { ctx } = resolved;
      const allowedEntities =
        needsPerCallerAuthz
          ? await resolveReadableEntities(runtime, ctx)
          : undefined;
      const body = renderLlmsMarkdown(
        runtime,
        ctx,
        allowedEntities !== undefined ? { ...options, allowedEntities } : options,
      );
      return new Response(isHead ? null : body, {
        status: 200,
        headers: {
          "content-type": "text/markdown; charset=utf-8",
          vary: "Accept, Cookie, Authorization",
          link: linkHeader,
          "cache-control": "private, no-store",
          "x-content-type-options": "nosniff",
        },
      });
    }

    if (serverCardRoutePath !== null && pathname === serverCardRoutePath && serverCardBody !== null) {
      return new Response(isHead ? null : serverCardBody, {
        status: 200,
        headers: {
          "content-type": "application/json; charset=utf-8",
          link: linkHeader,
          "cache-control": publicCacheControl,
          "x-content-type-options": "nosniff",
        },
      });
    }

    if (oauthBody !== null && pathname === oauthRoutePath) {
      return new Response(isHead ? null : oauthBody, {
        status: 200,
        headers: {
          "content-type": "application/json; charset=utf-8",
          "cache-control": publicCacheControl,
          "x-content-type-options": "nosniff",
        },
      });
    }

    if (negotiatePathSet.has(pathname) && prefersMarkdown(request)) {
      const resolved = await resolveDiscoveryContext(request);
      if (!resolved.ok || (!hasSession(resolved.ctx) && !hasPublicSurface)) {
        const body = renderUnauthorizedMarkdown(options, paths);
        return new Response(isHead ? null : body, {
          status: 401,
          headers: {
            "content-type": "text/markdown; charset=utf-8",
            "www-authenticate": resolveWwwAuthenticate(resolved.authKind),
            link: linkHeader,
            vary: "Accept, Cookie, Authorization",
            "cache-control": "no-store",
            "x-content-type-options": "nosniff",
          },
        });
      }

      const allowedEntities = needsPerCallerAuthz
        ? await resolveReadableEntities(runtime, resolved.ctx)
        : undefined;
      const body = renderLlmsMarkdown(
        runtime,
        resolved.ctx,
        allowedEntities !== undefined ? { ...options, allowedEntities } : options,
      );
      return new Response(isHead ? null : body, {
        status: 200,
        headers: {
          "content-type": "text/markdown; charset=utf-8",
          link: linkHeader,
          vary: "Accept, Cookie, Authorization",
          "cache-control": "private, no-store",
          "x-content-type-options": "nosniff",
        },
      });
    }

    return null;
  };
}

export function createDiscoveryManifest<TCtx extends TalvyContext>(
  runtime: TalvyRuntime<TCtx>,
  options: CreateDiscoveryManifestOptions<TCtx>,
): TalvyDiscoveryManifest {
  const publicOnly = options.publicOnly === true;
  const entities: TalvyDiscoveryEntity[] = [];
  let hasLazyRelations = false;
  let hasIrreversibleAction = false;

  const describeActions = (
    entityName: string,
    candidates: Iterable<readonly [string, RuntimeAction<TCtx>]>,
  ): TalvyDiscoveryAction[] =>
    [...candidates].flatMap(([actionName, action]) => {
      if (
        !action.discoverable ||
        (publicOnly && action.access !== "public") ||
        options.includeAction?.(entityName, actionName, action) === false
      ) {
        return [];
      }
      hasIrreversibleAction ||= action.risk === "irreversible";
      return [
        {
          name: actionName,
          ...(action.description !== undefined ? { description: action.description } : {}),
          risk: action.risk,
          paramsSchema: z.toJSONSchema(action.paramSchema, { io: "input", unrepresentable: "any" }),
        },
      ];
    });

  // Resolve tool descriptors to ensure manifest entities align with public runtime contracts.
  const descriptors = runtime.getToolDescriptors(publicOnly ? { publicOnly: true } : undefined);
  const entitiesWithTools = new Set(descriptors.map((descriptor) => descriptor.entity));
  const hasGlobalTools = entitiesWithTools.has("*");

  for (const entity of runtime.entities.values()) {
    if (publicOnly && (entity.access !== "public" || entity.authorizeRead !== undefined)) {
      continue;
    }
    if (!hasGlobalTools && !entitiesWithTools.has(entity.name)) {
      continue;
    }
    if (options.allowedEntities !== undefined && !options.allowedEntities.has(entity.name)) {
      continue;
    }

    const lazyRelations = entity.lazyRelationNames.filter((relName) =>
      isRelationVisibleInDiscovery(entity.relationMeta[relName], null, options.allowedEntities, publicOnly),
    );
    if (lazyRelations.length > 0) {
      hasLazyRelations = true;
    }

    const actions = describeActions(entity.name, Object.entries(entity.actions));

    const views =
      options.viewsByEntity !== undefined &&
      Object.prototype.hasOwnProperty.call(options.viewsByEntity, entity.name)
        ? options.viewsByEntity[entity.name]
        : undefined;

    const visibleFields = entity.fieldList.filter(
      (field) =>
        field.relationName === null ||
        (entity.relationMeta[field.relationName]?.lazy !== true &&
          isRelationVisibleInDiscovery(
            entity.relationMeta[field.relationName],
            null,
            options.allowedEntities,
            publicOnly,
          )),
    );
    const sortableFields = visibleFields.filter(
      (field) =>
        field.computed !== true || entity.computedFields[field.path]?.mapFilter !== undefined,
    );
    const visibleFilters = Object.entries(entity.filterRules)
      .filter(([, rule]) =>
        rule.relationName === null
          ? true
          : isRelationVisibleInDiscovery(
              entity.relationMeta[rule.relationName],
              null,
              options.allowedEntities,
              publicOnly,
            ),
      )
      .map(([paramName]) => paramName);

    entities.push({
      name: entity.name,
      ...(entity.description !== undefined ? { description: entity.description } : {}),
      key: entity.key,
      exposedFields: visibleFields.map((field) => field.path),
      filters: visibleFilters,
      orderBy: sortableFields.flatMap((field) => [
        `${field.path}:asc`,
        `${field.path}:desc`,
      ]),
      aggregates: [...getVisibleAggregateNames(entity, null, options.allowedEntities, publicOnly)],
      lazyRelations,
      actions,
      ...(views !== undefined && views.length > 0 ? { views: [...views] } : {}),
    });
  }

  const standaloneActions = describeActions(STANDALONE_ENTITY, runtime.actions);

  const isStatic = options.transport === "static";
  const rpcEndpoint = isStatic ? options.endpoints?.rpc : (options.endpoints?.rpc ?? DEFAULT_RPC_PATH);
  const indexEndpoint = isStatic ? (options.endpoints?.index ?? DEFAULT_INDEX_PATH) : options.endpoints?.index;
  const llmsEndpoint = options.endpoints?.llms;
  const mcpEndpoint = options.endpoints?.mcp;
  const manifestEndpoint = options.endpoints?.manifest ?? DEFAULT_MANIFEST_PATH;

  const candidate: TalvyDiscoveryManifest = {
    schemaVersion: "1.0",
    ...(options.transport !== undefined ? { transport: options.transport } : {}),
    name: options.name,
    ...(options.description !== undefined ? { description: options.description } : {}),
    endpoints: {
      ...(rpcEndpoint !== undefined ? { rpc: rpcEndpoint } : {}),
      ...(indexEndpoint !== undefined ? { index: indexEndpoint } : {}),
      ...(llmsEndpoint !== undefined ? { llms: llmsEndpoint } : {}),
      ...(mcpEndpoint !== undefined ? { mcp: mcpEndpoint } : {}),
      manifest: manifestEndpoint,
    },
    capabilities: {
      zeroInferenceUi: options.capabilities?.zeroInferenceUi ?? true,
      twoTierConfirmation:
        options.capabilities?.twoTierConfirmation ?? hasIrreversibleAction,
      lazyRelations: options.capabilities?.lazyRelations ?? hasLazyRelations,
      webMcp: options.capabilities?.webMcp ?? true,
      mcp: options.capabilities?.mcp ?? mcpEndpoint !== undefined,
    },
    entities,
    ...(standaloneActions.length > 0 ? { actions: standaloneActions } : {}),
  };

  return talvyDiscoveryManifestSchema.parse(candidate);
}
