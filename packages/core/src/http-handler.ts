import type { z } from "zod";
import type { TruncationInfo } from "./budget.js";
import { omitCard } from "./card.js";
import {
  buildDiscoveryLinkHeader,
  buildWwwAuthenticateHeader,
  resolveUnauthorizedWwwAuthenticate,
  type DiscoveryLinkHeaderOptions,
} from "./discovery.js";
import { TalvyError } from "./errors.js";
import { readBodyText } from "./http-body.js";
import {
  hasSession,
  inspectAuthorizationHeader,
  toErrorResponse,
  validateOrigin,
} from "./http-security.js";
import { toSerializableResult } from "./json-result.js";
import {
  TALVY_ROUTES,
  TALVY_SOURCE_HEADER,
  TALVY_WEBMCP_SOURCE,
  talvyActionRequestSchema,
  talvyConfirmRequestSchema,
  talvyExpandRequestSchema,
  talvyQueryRequestSchema,
  talvyUiStateRequestSchema,
  type TalvyRoutePath,
  type TalvyUiStateResponse,
} from "./protocol.js";
import type {
  ExecuteActionInput,
  ExecuteActionOptions,
  ExpandItem,
  TalvyRuntime,
} from "./runtime.js";
import type { LedgerSnapshot } from "./store.js";
import {
  STANDALONE_ENTITY,
  type ActionExecutionResult,
  type CardDescriptor,
  type ExecutionActor,
  type TalvyContext,
} from "./types.js";

export interface TalvyFetchHandlerConfig<
  TCtx extends TalvyContext,
  TRequest extends Request = Request,
> {
  readonly runtime: TalvyRuntime<TCtx>;
  /** Who is signed in, read from the session of the request and never from its body. `null` answers with a 401. */
  readonly getContext: (req: TRequest) => Promise<TCtx | null> | TCtx | null;
  /**
   * Exclusive allowlist of origins permitted to send state-changing requests. When supplied, only listed origins are
   * accepted (blocking DNS rebinding via the `Host` header, and requiring the public origin to be listed behind a
   * TLS-terminating proxy). When omitted, the server's own origin from the URL and `Host` header is accepted.
   */
  readonly allowedOrigins?: readonly string[];
  /** Rejects a POST without an `Origin` header too. Browsers always send one. */
  readonly requireOrigin?: boolean;
  /** The largest body of a POST, 1 MiB by default. A larger one gets a 413. */
  readonly maxBodyBytes?: number;
  readonly getLiveState?: (
    ctx: TCtx,
  ) => Promise<Readonly<Record<string, unknown>>> | Readonly<Record<string, unknown>>;
  /** Card to show after an action on an entity ran. Standalone actions have no entity, so they get none. */
  readonly afterActionCard?: (
    ctx: TCtx,
    entity: string,
  ) => Promise<CardDescriptor | undefined> | CardDescriptor | undefined;
  /** Optional approval page URL builder attached to awaiting_human_confirmation action responses. */
  readonly approvalUrl?: (confirmationId: string) => string;
  /** Optional RFC 9728 OAuth protected resource metadata URL emitted in `WWW-Authenticate` on `401` responses. */
  readonly resourceMetadataUrl?: string;
  /** Optional RFC 8288 `Link` header (string or discovery path options) attached to `401` responses. */
  readonly discoveryLinkHeader?: string | DiscoveryLinkHeaderOptions;
}

export type TalvyFetchHandler<TRequest extends Request = Request> = (
  req: TRequest,
) => Promise<Response>;

interface QueryResponsePayload {
  readonly card: CardDescriptor;
  readonly sqlQueries: number;
  readonly state?: Readonly<Record<string, unknown>>;
}

interface ExpandResponsePayload {
  readonly entity: string;
  readonly relations: readonly string[];
  readonly items: readonly ExpandItem[];
  readonly sqlQueries: number;
  readonly truncated?: TruncationInfo;
  readonly card?: CardDescriptor;
  readonly state?: Readonly<Record<string, unknown>>;
}

function resolveRequestActor(req: Request): ExecutionActor {
  const sources = req.headers.get(TALVY_SOURCE_HEADER)?.toLowerCase().split(",");
  // WebMCP calls are initiated by browser-hosted agents; downgrade to "agent", never elevate.
  return sources?.some((source) => source.trim() === TALVY_WEBMCP_SOURCE) ? "agent" : "human";
}

interface ActionResponsePayload {
  readonly result: ActionExecutionResult;
  readonly approvalUrl?: string;
  readonly card?: CardDescriptor;
  readonly state?: Readonly<Record<string, unknown>>;
}

const COMPACT_QUERY_KEYS = new Set([
  "batch",
  "where",
  "fields",
  "include",
  "limitPerParent",
  "ref",
  "orderBy",
  "limit",
  "offset",
  "aggregate",
  "groupBy",
]);

function isCompactQueryPayload(raw: unknown): raw is Readonly<Record<string, unknown>> {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return false;
  }
  if ("params" in raw) {
    return false;
  }
  return Object.keys(raw).some((key) => COMPACT_QUERY_KEYS.has(key));
}

interface StateResponsePayload {
  readonly state: Readonly<Record<string, unknown>>;
  readonly ledger: Readonly<Record<string, unknown>>;
}

function toRoute(segment: string | undefined): TalvyRoutePath | null {
  return Object.values(TALVY_ROUTES).find((route) => route === segment) ?? null;
}

function assertJsonContentType(req: Request): void {
  const raw = req.headers.get("content-type");
  if (raw === null) {
    throw new TalvyError("INVALID_INPUT", "Content-Type must be application/json", {
      httpStatus: 415,
    });
  }
  const parts = raw.split(";").map((part) => part.trim());
  const mediaType = parts[0]?.toLowerCase() ?? "";
  if (mediaType !== "application/json") {
    throw new TalvyError("INVALID_INPUT", "Content-Type must be application/json", {
      httpStatus: 415,
    });
  }
  for (const param of parts.slice(1)) {
    if (param === "") {
      continue;
    }
    const eqIndex = param.indexOf("=");
    if (eqIndex === -1) {
      continue;
    }
    const key = param.slice(0, eqIndex).trim().toLowerCase();
    if (key !== "charset") {
      continue;
    }
    const rawValue = param.slice(eqIndex + 1).trim();
    const unquoted =
      rawValue.length >= 2 && rawValue.startsWith('"') && rawValue.endsWith('"')
        ? rawValue.slice(1, -1)
        : rawValue;
    const charset = unquoted.trim().toLowerCase();
    if (charset !== "utf-8" && charset !== "utf8") {
      throw new TalvyError("INVALID_INPUT", "Content-Type charset must be utf-8", {
        httpStatus: 415,
      });
    }
  }
}

async function readJsonBody(req: Request, maxBodyBytes: number | undefined): Promise<unknown> {
  assertJsonContentType(req);
  const text = await readBodyText(req, maxBodyBytes);
  try {
    return JSON.parse(text);
  } catch (error) {
    throw new TalvyError("INVALID_INPUT", "Invalid JSON request body", {
      cause: error,
    });
  }
}

function parseBody<T>(schema: z.ZodType<T>, rawBody: unknown, label: string): T {
  const parsed = schema.safeParse(rawBody);
  if (!parsed.success) {
    throw new TalvyError("INVALID_INPUT", `Invalid ${label} request payload`, {
      details: parsed.error.issues,
    });
  }
  return parsed.data;
}

function toLedgerRecord(snapshot: LedgerSnapshot): Readonly<Record<string, unknown>> {
  return {
    epoch: snapshot.epoch,
    upToTurn: snapshot.upToTurn,
    recentSelections: snapshot.recentSelections,
    recentMutations: snapshot.recentMutations,
    recentUiEvents: snapshot.recentUiEvents,
    ...(snapshot.uiState !== undefined ? { uiState: snapshot.uiState } : {}),
  };
}

/** The action has already run here, so an error must not become the answer. The page keeps what it showed. */
async function readAfterAction<T>(what: string, read: () => Promise<T> | T): Promise<T | undefined> {
  try {
    return await read();
  } catch (error) {
    console.error(`${what} failed after an action, so the answer leaves it out.`, error);
    return undefined;
  }
}

async function buildActionResponse<TCtx extends TalvyContext, TRequest extends Request>(
  { afterActionCard, approvalUrl, getLiveState }: TalvyFetchHandlerConfig<TCtx, TRequest>,
  ctx: TCtx | null,
  result: ActionExecutionResult,
): Promise<ActionResponsePayload> {
  // The rows can also have changed when nobody knows, and a fresh card lets the person see it.
  const card =
    ctx !== null &&
    (result.status === "executed" || result.status === "outcome_unknown") &&
    result.entity !== STANDALONE_ENTITY &&
    afterActionCard !== undefined
      ? await readAfterAction("afterActionCard", () => afterActionCard(ctx, result.entity))
      : undefined;

  const liveState =
    ctx !== null && getLiveState !== undefined
      ? await readAfterAction("getLiveState", () => getLiveState(ctx))
      : undefined;

  const resolvedApprovalUrl =
    result.status === "awaiting_human_confirmation" && approvalUrl !== undefined
      ? approvalUrl(result.confirmation.confirmationId)
      : undefined;

  return {
    result: toSerializableResult(result),
    ...(resolvedApprovalUrl !== undefined ? { approvalUrl: resolvedApprovalUrl } : {}),
    ...(card !== undefined ? { card } : {}),
    ...(liveState !== undefined ? { state: { ...liveState } } : {}),
  };
}

async function answerRead<TCtx extends TalvyContext, TRequest extends Request>(
  config: TalvyFetchHandlerConfig<TCtx, TRequest>,
  ctx: TCtx,
  route: TalvyRoutePath | null,
  isHead: boolean,
): Promise<Response> {
  if (route === TALVY_ROUTES.uiState) {
    const payload: TalvyUiStateResponse = {
      uiState: await config.runtime.store.getUiState(ctx),
    };
    const res = Response.json(payload);
    return isHead ? new Response(null, { status: res.status, headers: res.headers }) : res;
  }
  if (route !== TALVY_ROUTES.state) {
    throw new TalvyError("NOT_FOUND", "Unknown Talvy route");
  }

  const state =
    config.getLiveState !== undefined ? await config.getLiveState(ctx) : {};
  const ledgerSnapshot = await config.runtime.ledger.getSnapshot(ctx);

  const payload: StateResponsePayload = {
    state: { ...state },
    ledger: toLedgerRecord(ledgerSnapshot),
  };
  const res = Response.json(payload);
  return isHead ? new Response(null, { status: res.status, headers: res.headers }) : res;
}

function withHybridCacheHeaders(response: Response, isHybrid: boolean): Response {
  if (!isHybrid) {
    return response;
  }
  const headers = new Headers(response.headers);
  headers.set("cache-control", "private, no-store");
  headers.set("vary", "Cookie, Authorization");
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

async function answerPost<TCtx extends TalvyContext, TRequest extends Request>(
  config: TalvyFetchHandlerConfig<TCtx, TRequest>,
  ctx: TCtx | null,
  route: TalvyRoutePath,
  req: TRequest,
): Promise<Response> {
  const actor = resolveRequestActor(req);
  const authenticated = hasSession(ctx);

  switch (route) {
    case TALVY_ROUTES.query: {
      const rawBody = await readJsonBody(req, config.maxBodyBytes);
      if (isCompactQueryPayload(rawBody)) {
        const output = await config.runtime.callTool(ctx, "talvy_query", rawBody);
        return withHybridCacheHeaders(Response.json(omitCard(output)), config.runtime.hasPublicSurface);
      }
      const body = parseBody(talvyQueryRequestSchema, rawBody, "query");
      const queryResult = await config.runtime.query(
        ctx,
        body.entity,
        body.params,
        { actor },
      );
      const liveState =
        authenticated && config.getLiveState !== undefined
          ? await config.getLiveState(ctx)
          : undefined;

      const payload: QueryResponsePayload = {
        card: queryResult.card,
        sqlQueries: queryResult.sqlQueries,
        ...(liveState !== undefined ? { state: { ...liveState } } : {}),
      };
      return withHybridCacheHeaders(Response.json(payload), config.runtime.hasPublicSurface);
    }

    case TALVY_ROUTES.expand: {
      const rawBody = await readJsonBody(req, config.maxBodyBytes);
      const body = parseBody(talvyExpandRequestSchema, rawBody, "expand");
      const expandResult = await config.runtime.expand(ctx, body.entity, {
        ...(body.ids !== undefined ? { ids: body.ids } : {}),
        ...(body.ref !== undefined ? { ref: body.ref } : {}),
        relations: body.relations,
        ...(body.limitPerParent !== undefined
          ? { limitPerParent: body.limitPerParent }
          : {}),
      });

      if (authenticated && actor === "human") {
        await config.runtime.store.appendUiEvent(
          {
            tenantId: ctx.tenantId,
            userId: ctx.userId,
            sessionId: ctx.sessionId,
          },
          {
            entity: body.entity,
            eventType: "expand",
            summary: {
              relations: [...body.relations],
              ...(body.ids !== undefined ? { ids: [...body.ids] } : {}),
              ...(body.ref !== undefined ? { ref: body.ref } : {}),
              itemCount: expandResult.items.length,
            },
          },
        );
      }

      const liveState =
        authenticated && config.getLiveState !== undefined
          ? await config.getLiveState(ctx)
          : undefined;

      const payload: ExpandResponsePayload = {
        entity: expandResult.entity,
        relations: expandResult.relations,
        items: expandResult.items,
        sqlQueries: expandResult.sqlQueries,
        ...(expandResult.truncated !== undefined
          ? { truncated: expandResult.truncated }
          : {}),
        ...(expandResult._talvyCard !== undefined
          ? { card: expandResult._talvyCard }
          : {}),
        ...(liveState !== undefined ? { state: { ...liveState } } : {}),
      };
      return withHybridCacheHeaders(Response.json(payload), config.runtime.hasPublicSurface);
    }

    case TALVY_ROUTES.action: {
      const rawBody = await readJsonBody(req, config.maxBodyBytes);
      const body = parseBody(talvyActionRequestSchema, rawBody, "action");
      const actionInput: ExecuteActionInput = {
        ...(body.ids !== undefined ? { ids: body.ids } : {}),
        ...(body.ref !== undefined ? { ref: body.ref } : {}),
        ...(body.where !== undefined ? { where: body.where } : {}),
        ...(body.expect !== undefined ? { expect: body.expect } : {}),
        ...(body.params !== undefined ? { params: body.params } : {}),
      };
      const actionOptions: ExecuteActionOptions = {
        actor,
      };

      const result = await config.runtime.executeAction(
        ctx,
        body.entity,
        body.action,
        actionInput,
        actionOptions,
      );
      const payload = await buildActionResponse(config, authenticated ? ctx : null, result);
      return withHybridCacheHeaders(Response.json(payload), config.runtime.hasPublicSurface);
    }

    case TALVY_ROUTES.confirm:
      if (!authenticated) {
        throw new TalvyError("UNAUTHORIZED", "Authentication required", {
          hint: "Sign in or establish a valid server session before calling Talvy endpoints.",
        });
      }
      throw new TalvyError("FORBIDDEN", "Only the server approval flow can confirm actions");

    case TALVY_ROUTES.confirmations: {
      if (!authenticated) {
        throw new TalvyError("UNAUTHORIZED", "Authentication required", {
          hint: "Sign in or establish a valid server session before calling Talvy endpoints.",
        });
      }
      const rawBody = await readJsonBody(req, config.maxBodyBytes);
      const body = parseBody(talvyConfirmRequestSchema, rawBody, "confirmations");
      const report = await config.runtime.checkApproval(ctx, body.confirmationId);
      return Response.json(report);
    }

    case TALVY_ROUTES.uiState: {
      if (!authenticated) {
        throw new TalvyError("UNAUTHORIZED", "Authentication required", {
          hint: "Sign in or establish a valid server session before calling Talvy endpoints.",
        });
      }
      const rawBody = await readJsonBody(req, config.maxBodyBytes);
      const { key, value } = parseBody(talvyUiStateRequestSchema, rawBody, "ui-state");
      const { store } = config.runtime;
      const payload: TalvyUiStateResponse = {
        uiState:
          value === undefined
            ? await store.deleteUiState(ctx, key)
            : await store.setUiState(ctx, key, value),
      };
      return Response.json(payload);
    }

    case TALVY_ROUTES.state:
      throw new TalvyError("NOT_FOUND", "Unknown Talvy route");

    default: {
      const _exhaustive: never = route;
      return _exhaustive;
    }
  }
}

const CONTROL_CHAR_PATTERN = /[\u0000-\u001f\u007f]/;

function resolveAuthChallengeHeaders(
  resourceMetadataUrl: string | undefined,
  discoveryLinkHeader: string | DiscoveryLinkHeaderOptions | undefined,
): Readonly<Record<string, string>> {
  const headers: Record<string, string> = {};
  if (resourceMetadataUrl !== undefined) {
    headers["www-authenticate"] = buildWwwAuthenticateHeader({ resourceMetadataUrl });
  }
  if (discoveryLinkHeader !== undefined) {
    if (typeof discoveryLinkHeader === "string") {
      if (CONTROL_CHAR_PATTERN.test(discoveryLinkHeader)) {
        throw new TalvyError("INVALID_INPUT", "Invalid discoveryLinkHeader value");
      }
      headers["link"] = discoveryLinkHeader;
    } else {
      headers["link"] = buildDiscoveryLinkHeader(discoveryLinkHeader);
    }
  }
  return headers;
}

/**
 * Answers a request whose route the framework already matched. `segment` is what follows the path the handler is mounted
 * on, such as `query`. `createTalvyFetchHandler` reads it from the URL.
 */
export async function answerTalvyRequest<TCtx extends TalvyContext, TRequest extends Request>(
  config: TalvyFetchHandlerConfig<TCtx, TRequest>,
  req: TRequest,
  segment: string | undefined,
): Promise<Response> {
  const challengeHeaders = resolveAuthChallengeHeaders(
    config.resourceMetadataUrl,
    config.discoveryLinkHeader,
  );
  const authKind = inspectAuthorizationHeader(req);
  const isHead = req.method.toUpperCase() === "HEAD";
  try {
    const method = req.method.toUpperCase();
    const route = toRoute(segment);
    const rawCtx = await config.getContext(req);
    const ctx = hasSession(rawCtx) ? rawCtx : null;

    if (method === "GET" || method === "HEAD") {
      if (ctx === null) {
        throw new TalvyError("UNAUTHORIZED", "Authentication required", {
          hint: "Sign in or establish a valid server session before calling Talvy endpoints.",
        });
      }
      return await answerRead(config, ctx, route, isHead);
    }

    const canServeAnonymous =
      ctx === null &&
      authKind === "none" &&
      config.runtime.hasPublicSurface &&
      (route === TALVY_ROUTES.query ||
        route === TALVY_ROUTES.expand ||
        route === TALVY_ROUTES.action);

    if (ctx === null && !canServeAnonymous) {
      throw new TalvyError("UNAUTHORIZED", "Authentication required", {
        hint: "Sign in or establish a valid server session before calling Talvy endpoints.",
      });
    }

    if (!validateOrigin(req, config.allowedOrigins, config)) {
      throw new TalvyError("FORBIDDEN", "Cross-origin request rejected", {
        hint:
          config.allowedOrigins !== undefined
            ? "Add the request origin to allowedOrigins in the handler config."
            : "Send requests from a same-origin page or configure allowedOrigins in the handler config.",
      });
    }
    if (method !== "POST" || route === null) {
      throw new TalvyError("NOT_FOUND", "Unknown Talvy route");
    }
    return await answerPost(config, ctx, route, req);
  } catch (error) {
    const response = toErrorResponse(error);
    if (response.status === 401) {
      const headers = new Headers(response.headers);
      headers.set("cache-control", "no-store");
      const wwwAuthenticate = resolveUnauthorizedWwwAuthenticate(authKind, {
        ...(config.resourceMetadataUrl !== undefined
          ? { resourceMetadataUrl: config.resourceMetadataUrl }
          : {}),
      });
      if (wwwAuthenticate !== undefined) {
        headers.set("www-authenticate", wwwAuthenticate);
      }
      if (challengeHeaders["link"] !== undefined) {
        headers.set("link", challengeHeaders["link"]);
      }
      return new Response(isHead ? null : response.body, {
        status: response.status,
        statusText: response.statusText,
        headers,
      });
    }
    if (isHead) {
      return new Response(null, {
        status: response.status,
        statusText: response.statusText,
        headers: response.headers,
      });
    }
    return response;
  }
}

/**
 * Serves the Talvy client API as one `(req: Request) => Promise<Response>`, for Hono, Astro, SvelteKit, Bun, Workers and
 * any other server that speaks the Fetch API. Mount it on a path that takes GET and POST, such as `/api/talvy/*`. The
 * last segment of the URL is the route, so the path it is mounted on does not matter.
 */
export function createTalvyFetchHandler<TCtx extends TalvyContext, TRequest extends Request = Request>(
  config: TalvyFetchHandlerConfig<TCtx, TRequest>,
): TalvyFetchHandler<TRequest> {
  resolveAuthChallengeHeaders(config.resourceMetadataUrl, config.discoveryLinkHeader);
  return (req) =>
    answerTalvyRequest(
      config,
      req,
      new URL(req.url).pathname.split("/").findLast((part) => part !== ""),
    );
}
