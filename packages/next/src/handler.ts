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
} from "@talvy/client/protocol";
import {
  STANDALONE_ENTITY,
  TalvyError,
  type ActionExecutionResult,
  type CardDescriptor,
  type ExecuteActionInput,
  type ExecuteActionOptions,
  type ExecutionActor,
  type ExpandItem,
  type LedgerSnapshot,
  type TalvyContext,
  type TalvyRuntime,
  type TruncationInfo,
} from "@talvy/core";
import { NextResponse, type NextRequest } from "next/server.js";
import type { z } from "zod";
import {
  toErrorResponse,
  validateOrigin,
  type ValidateOriginOptions,
} from "./security.js";

export interface TalvyNextRouteContext {
  readonly params: Promise<{
    readonly talvy?: readonly string[] | undefined;
  }>;
}

export interface TalvyNextHandlerConfig<TCtx extends TalvyContext> {
  readonly runtime: TalvyRuntime<TCtx>;
  readonly getContext: (req: NextRequest) => Promise<TCtx | null> | TCtx | null;
  readonly allowedOrigins?: readonly string[];
  readonly requireOrigin?: boolean;
  readonly getLiveState?: (
    ctx: TCtx,
  ) => Promise<Readonly<Record<string, unknown>>> | Readonly<Record<string, unknown>>;
  /** Card to show after an action on an entity ran. Standalone actions have no entity, so they get none. */
  readonly afterActionCard?: (
    ctx: TCtx,
    entity: string,
  ) => Promise<CardDescriptor | undefined> | CardDescriptor | undefined;
}

export interface TalvyNextHandler {
  readonly GET: (
    req: NextRequest,
    routeCtx: TalvyNextRouteContext,
  ) => Promise<NextResponse>;
  readonly POST: (
    req: NextRequest,
    routeCtx: TalvyNextRouteContext,
  ) => Promise<NextResponse>;
}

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

function resolveRequestActor(req: NextRequest): ExecutionActor {
  const source = req.headers.get(TALVY_SOURCE_HEADER)?.trim().toLowerCase();
  // WebMCP calls are initiated by browser-hosted agents; downgrade to "agent", never elevate.
  return source === TALVY_WEBMCP_SOURCE ? "agent" : "human";
}

interface ActionResponsePayload {
  readonly result: ActionExecutionResult;
  readonly card?: CardDescriptor;
  readonly state?: Readonly<Record<string, unknown>>;
}

interface StateResponsePayload {
  readonly state: Readonly<Record<string, unknown>>;
  readonly ledger: Readonly<Record<string, unknown>>;
}

async function resolveRoute(
  routeCtx: TalvyNextRouteContext,
): Promise<TalvyRoutePath | null> {
  const { talvy } = await routeCtx.params;
  if (!Array.isArray(talvy) || talvy.length !== 1) {
    return null;
  }

  const segment = talvy[0];
  switch (segment) {
    case TALVY_ROUTES.query:
    case TALVY_ROUTES.expand:
    case TALVY_ROUTES.action:
    case TALVY_ROUTES.confirm:
    case TALVY_ROUTES.state:
    case TALVY_ROUTES.uiState:
      return segment;
    default:
      return null;
  }
}

async function requireContext<TCtx extends TalvyContext>(
  config: TalvyNextHandlerConfig<TCtx>,
  req: NextRequest,
): Promise<TCtx> {
  const ctx = await config.getContext(req);
  if (ctx === null) {
    throw new TalvyError("UNAUTHORIZED", "Authentication required", {
      hint: "Sign in or establish a valid server session before calling Talvy endpoints.",
    });
  }
  return ctx;
}

async function readJsonBody(req: NextRequest): Promise<unknown> {
  try {
    return await req.json();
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

async function buildActionResponse<TCtx extends TalvyContext>(
  config: TalvyNextHandlerConfig<TCtx>,
  ctx: TCtx,
  result: ActionExecutionResult,
): Promise<ActionResponsePayload> {
  const card =
    result.status === "executed" &&
    result.entity !== STANDALONE_ENTITY &&
    config.afterActionCard !== undefined
      ? await config.afterActionCard(ctx, result.entity)
      : undefined;

  const liveState =
    config.getLiveState !== undefined ? await config.getLiveState(ctx) : undefined;

  return {
    result,
    ...(card !== undefined ? { card } : {}),
    ...(liveState !== undefined ? { state: { ...liveState } } : {}),
  };
}

export function createTalvyHandler<TCtx extends TalvyContext>(
  config: TalvyNextHandlerConfig<TCtx>,
): TalvyNextHandler {
  const originOptions: ValidateOriginOptions | undefined =
    config.requireOrigin !== undefined
      ? { requireOrigin: config.requireOrigin }
      : undefined;

  async function GET(
    req: NextRequest,
    routeCtx: TalvyNextRouteContext,
  ): Promise<NextResponse> {
    try {
      const ctx = await requireContext(config, req);
      const route = await resolveRoute(routeCtx);
      if (route === TALVY_ROUTES.uiState) {
        const payload: TalvyUiStateResponse = {
          uiState: await config.runtime.store.getUiState(ctx),
        };
        return NextResponse.json(payload);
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
      return NextResponse.json(payload);
    } catch (error) {
      return toErrorResponse(error);
    }
  }

  async function POST(
    req: NextRequest,
    routeCtx: TalvyNextRouteContext,
  ): Promise<NextResponse> {
    try {
      const ctx = await requireContext(config, req);

      if (!validateOrigin(req, config.allowedOrigins, originOptions)) {
        throw new TalvyError("FORBIDDEN", "Cross-origin request rejected", {
          hint: "Send requests from a same-origin page or add the origin to allowedOrigins in createTalvyHandler.",
        });
      }

      const route = await resolveRoute(routeCtx);
      if (route === null) {
        throw new TalvyError("NOT_FOUND", "Unknown Talvy route");
      }

      const actor = resolveRequestActor(req);

      switch (route) {
        case TALVY_ROUTES.query: {
          const rawBody = await readJsonBody(req);
          const body = parseBody(talvyQueryRequestSchema, rawBody, "query");
          const queryResult = await config.runtime.query(
            ctx,
            body.entity,
            body.params,
            { actor },
          );
          const liveState =
            config.getLiveState !== undefined
              ? await config.getLiveState(ctx)
              : undefined;

          const payload: QueryResponsePayload = {
            card: queryResult.card,
            sqlQueries: queryResult.sqlQueries,
            ...(liveState !== undefined ? { state: { ...liveState } } : {}),
          };
          return NextResponse.json(payload);
        }

        case TALVY_ROUTES.expand: {
          const rawBody = await readJsonBody(req);
          const body = parseBody(talvyExpandRequestSchema, rawBody, "expand");
          const expandResult = await config.runtime.expand(ctx, body.entity, {
            ...(body.ids !== undefined ? { ids: body.ids } : {}),
            ...(body.ref !== undefined ? { ref: body.ref } : {}),
            relations: body.relations,
            ...(body.limitPerParent !== undefined
              ? { limitPerParent: body.limitPerParent }
              : {}),
          });

          if (actor === "human") {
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
            config.getLiveState !== undefined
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
          return NextResponse.json(payload);
        }

        case TALVY_ROUTES.action: {
          const rawBody = await readJsonBody(req);
          const body = parseBody(talvyActionRequestSchema, rawBody, "action");
          const actionInput: ExecuteActionInput = {
            ...(body.ids !== undefined ? { ids: body.ids } : {}),
            ...(body.ref !== undefined ? { ref: body.ref } : {}),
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
          const payload = await buildActionResponse(config, ctx, result);
          return NextResponse.json(payload);
        }

        case TALVY_ROUTES.confirm: {
          const rawBody = await readJsonBody(req);
          const body = parseBody(talvyConfirmRequestSchema, rawBody, "confirm");
          const result = await config.runtime.confirmAction(ctx, body.confirmationId);
          const payload = await buildActionResponse(config, ctx, result);
          return NextResponse.json(payload);
        }

        case TALVY_ROUTES.uiState: {
          const rawBody = await readJsonBody(req);
          const { key, value } = parseBody(talvyUiStateRequestSchema, rawBody, "ui-state");
          const { store } = config.runtime;
          const payload: TalvyUiStateResponse = {
            uiState:
              value === undefined
                ? await store.deleteUiState(ctx, key)
                : await store.setUiState(ctx, key, value),
          };
          return NextResponse.json(payload);
        }

        case TALVY_ROUTES.state:
          throw new TalvyError("NOT_FOUND", "Unknown Talvy route");

        default: {
          const _exhaustive: never = route;
          return _exhaustive;
        }
      }
    } catch (error) {
      return toErrorResponse(error);
    }
  }

  return { GET, POST };
}
