import {
  DEFAULT_HTTP_STATUS_BY_CODE,
  STANDALONE_ENTITY,
  TALVY_ROUTES,
  TalvyError,
  TalvyPostCommitError,
  talvyActionResponseSchema,
  talvyErrorEnvelopeSchema,
  talvyExpandResponseSchema,
  talvyQueryResponseSchema,
  talvyStateResponseSchema,
  talvyUiStateResponseSchema,
  type EntityId,
  type TalvyActionRequest,
  type TalvyActionResponse,
  type TalvyConfirmRequest,
  type TalvyErrorCode,
  type TalvyExpandRequest,
  type TalvyExpandResponse,
  type TalvyQueryRequest,
  type TalvyQueryResponse,
  type TalvyRoutePath,
  type TalvyStateResponse,
  type TalvyTelemetry,
  type TalvyUiStateRequest,
  type TalvyUiStateResponse,
  type UiState,
} from "@talvy/core/client";
import type { z } from "zod";
import { checkedUrl } from "./input.js";
import { createUiStateSync } from "./ui-state.js";

export interface TalvyRequestOptions {
  readonly headers?: Readonly<Record<string, string>>;
}

export interface TalvyClientTransport {
  query(req: TalvyQueryRequest, options?: TalvyRequestOptions): Promise<TalvyQueryResponse>;
  expand?(req: TalvyExpandRequest, options?: TalvyRequestOptions): Promise<TalvyExpandResponse>;
  act(req: TalvyActionRequest, options?: TalvyRequestOptions): Promise<TalvyActionResponse>;
  confirm(req: TalvyConfirmRequest, options?: TalvyRequestOptions): Promise<TalvyActionResponse>;
  getState(options?: TalvyRequestOptions): Promise<TalvyStateResponse>;
  getUiState?(): Promise<TalvyUiStateResponse>;
  setUiState?(req: TalvyUiStateRequest): Promise<TalvyUiStateResponse>;
}

export interface TalvyClientSnapshot {
  readonly telemetry: TalvyTelemetry;
  readonly liveState: Readonly<Record<string, unknown>> | null;
  /** The shared UI state, which is the stored one with local changes applied. */
  readonly uiState: UiState;
  /** Whether the server said what is stored. Until then `uiState` holds only local changes. */
  readonly uiStateLoaded: boolean;
}

export interface TalvyClientOptions {
  readonly endpoint?: string;
  readonly fetch?: typeof globalThis.fetch;
  readonly headers?: Readonly<Record<string, string>>;
  readonly transport?: TalvyClientTransport;
  readonly initialState?: Readonly<Record<string, unknown>> | null;
  readonly onTelemetry?: (telemetry: TalvyTelemetry) => void;
}

export interface TalvyActionInput {
  /** Leave it out for a standalone action, which takes only `params`. */
  readonly entity?: string;
  readonly action: string;
  readonly ids?: readonly EntityId[];
  readonly ref?: string;
  readonly where?: Readonly<Record<string, unknown>>;
  readonly expect?: "unique";
  readonly params?: Readonly<Record<string, unknown>>;
}

export interface TalvyClientInternals {
  readonly fetch: typeof globalThis.fetch | undefined;
  readonly headers: Readonly<Record<string, string>> | undefined;
  readonly transport: TalvyClientTransport | undefined;
}

const clientInternalsRegistry = new WeakMap<TalvyClient, TalvyClientInternals>();

/** Internal lookup so @talvy/client compact WebMCP mode can honor a TalvyClient's fetch/headers/transport. */
export function getTalvyClientInternals(
  client: TalvyClient,
): TalvyClientInternals | undefined {
  return clientInternalsRegistry.get(client);
}

export interface TalvyExpandInput {
  readonly entity: string;
  readonly ids?: readonly EntityId[];
  readonly ref?: string;
  readonly relations: readonly string[];
  readonly limitPerParent?: number;
}

export interface RecordLlmTurnInput {
  readonly inferences?: number;
  readonly tokens?: number;
  readonly sqlQueries?: number;
}

export interface TalvyClient {
  readonly endpoint: string;
  query(
    entity: string,
    params?: Readonly<Record<string, unknown>>,
    requestOptions?: TalvyRequestOptions,
  ): Promise<TalvyQueryResponse>;
  query(
    request: TalvyQueryRequest,
    requestOptions?: TalvyRequestOptions,
  ): Promise<TalvyQueryResponse>;
  expand(
    request: TalvyExpandInput,
    requestOptions?: TalvyRequestOptions,
  ): Promise<TalvyExpandResponse>;
  act(
    request: TalvyActionInput,
    requestOptions?: TalvyRequestOptions,
  ): Promise<TalvyActionResponse>;
  confirm(
    confirmationId: string,
    requestOptions?: TalvyRequestOptions,
  ): Promise<TalvyActionResponse>;
  confirm(
    request: TalvyConfirmRequest,
    requestOptions?: TalvyRequestOptions,
  ): Promise<TalvyActionResponse>;
  getState(requestOptions?: TalvyRequestOptions): Promise<TalvyStateResponse>;
  /**
   * Shares a choice made in the interface with the agent, such as the ids of the checked rows. `value` is any JSON
   * up to 4 KB, and `undefined` deletes the key. The snapshot shows it at once. The promise resolves when the server
   * stored it, or a newer value of the same key. If the write fails, the key goes back to its last stored value and
   * the promise rejects.
   */
  setUiState(key: string, value: unknown): Promise<void>;
  /** Loads the UI state of the session. Calls made while a load is running share it. */
  getUiState(): Promise<UiState>;
  /** Waits for pending writes, whatever their outcome. Await it before a chat message, so the agent reads the latest choice. */
  flushUiState(): Promise<void>;
  recordLlmTurn(input?: RecordLlmTurnInput): void;
  setLiveState(nextState: Readonly<Record<string, unknown>> | null): void;
  subscribe(listener: () => void): () => void;
  getSnapshot(): TalvyClientSnapshot;
  getServerSnapshot(): TalvyClientSnapshot;
}

const DEFAULT_ENDPOINT = "/api/talvy";

const INITIAL_TELEMETRY: TalvyTelemetry = Object.freeze({
  llmInferences: 0,
  llmTokens: 0,
  zeroInferenceActions: 0,
  sqlQueries: 0,
  lastEventAt: null,
});

function isTalvyErrorCode(value: string): value is TalvyErrorCode {
  return Object.prototype.hasOwnProperty.call(DEFAULT_HTTP_STATUS_BY_CODE, value);
}

function statusToErrorCode(status: number): TalvyErrorCode {
  switch (status) {
    case 400:
      return "INVALID_INPUT";
    case 401:
      return "UNAUTHORIZED";
    case 403:
      return "FORBIDDEN";
    case 404:
      return "NOT_FOUND";
    case 409:
      return "CONFLICT";
    case 410:
      return "CONFIRMATION_EXPIRED";
    default:
      return "INTERNAL_ERROR";
  }
}

function normalizeEndpoint(endpoint: string): string {
  const trimmed = checkedUrl(endpoint);
  if (trimmed === "" || trimmed === "/") {
    return trimmed === "/" ? "" : DEFAULT_ENDPOINT;
  }
  return trimmed.replace(/\/+$/, "");
}

function buildRouteUrl(endpoint: string, route: TalvyRoutePath): string {
  return `${endpoint}/${route}`;
}

function parseBoundary<T>(
  schema: z.ZodType<T>,
  payload: unknown,
  label: string,
): T {
  const parsed = schema.safeParse(payload);
  if (!parsed.success) {
    throw new TalvyError(
      "INTERNAL_ERROR",
      `Invalid Talvy ${label} response payload`,
      { details: parsed.error.issues },
    );
  }
  return parsed.data;
}

export async function parseErrorResponse(response: Response): Promise<TalvyError> {
  let body: unknown;
  try {
    body = await response.json();
  } catch {
    return new TalvyError(
      statusToErrorCode(response.status),
      `Talvy request failed with HTTP ${response.status}`,
      { httpStatus: response.status },
    );
  }

  const parsed = talvyErrorEnvelopeSchema.safeParse(body);
  if (parsed.success) {
    if ("committed" in parsed.data.error) {
      return new TalvyPostCommitError(parsed.data.error.receiptId);
    }
    const serverCode = parsed.data.error.code;
    const hint = parsed.data.error.hint;
    if (isTalvyErrorCode(serverCode)) {
      return new TalvyError(serverCode, parsed.data.error.message, {
        httpStatus: response.status,
        ...(hint !== undefined ? { hint } : {}),
      });
    }
    return new TalvyError(
      statusToErrorCode(response.status),
      parsed.data.error.message,
      {
        httpStatus: response.status,
        ...(hint !== undefined ? { hint } : {}),
        details: { serverCode },
      },
    );
  }

  return new TalvyError(
    statusToErrorCode(response.status),
    `Talvy request failed with HTTP ${response.status}`,
    { httpStatus: response.status, details: body },
  );
}

function createHttpTransport(
  endpoint: string,
  fetchFn: typeof globalThis.fetch,
  headers?: Readonly<Record<string, string>>,
): TalvyClientTransport {
  async function sendJson<T>(
    route: TalvyRoutePath,
    method: "GET" | "POST",
    schema: z.ZodType<T>,
    body?: unknown,
    requestOptions?: TalvyRequestOptions,
  ): Promise<T> {
    const requestHeaders: Record<string, string> = {};
    const keyByLower = new Map<string, string>();
    const setHeader = (key: string, value: string): void => {
      const lower = key.toLowerCase();
      const previousKey = keyByLower.get(lower);
      if (previousKey !== undefined && previousKey !== key) {
        delete requestHeaders[previousKey];
      }
      keyByLower.set(lower, key);
      requestHeaders[key] = value;
    };

    setHeader("Accept", "application/json");
    if (headers !== undefined) {
      for (const [key, value] of Object.entries(headers)) {
        setHeader(key, value);
      }
    }
    if (requestOptions?.headers !== undefined) {
      for (const [key, value] of Object.entries(requestOptions.headers)) {
        setHeader(key, value);
      }
    }

    const init: RequestInit = {
      method,
      headers: requestHeaders,
    };

    if (method === "POST") {
      setHeader("Content-Type", "application/json");
      init.body = JSON.stringify(body);
    }
    if (route === TALVY_ROUTES.uiState) {
      // A choice made right before leaving the page still has to reach the server.
      init.keepalive = true;
    }

    const response = await fetchFn(buildRouteUrl(endpoint, route), init);
    if (!response.ok) {
      throw await parseErrorResponse(response);
    }

    let payload: unknown;
    try {
      payload = await response.json();
    } catch (error) {
      throw new TalvyError("INTERNAL_ERROR", `Failed to decode Talvy ${route} JSON response`, {
        httpStatus: response.status,
        cause: error,
      });
    }

    return parseBoundary(schema, payload, route);
  }

  return {
    query(req, reqOptions) {
      return sendJson(
        TALVY_ROUTES.query,
        "POST",
        talvyQueryResponseSchema,
        req,
        reqOptions,
      );
    },
    expand(req, reqOptions) {
      return sendJson(
        TALVY_ROUTES.expand,
        "POST",
        talvyExpandResponseSchema,
        req,
        reqOptions,
      );
    },
    act(req, reqOptions) {
      return sendJson(
        TALVY_ROUTES.action,
        "POST",
        talvyActionResponseSchema,
        req,
        reqOptions,
      );
    },
    confirm(req, reqOptions) {
      return sendJson(
        TALVY_ROUTES.confirm,
        "POST",
        talvyActionResponseSchema,
        req,
        reqOptions,
      );
    },
    getState(reqOptions) {
      return sendJson(
        TALVY_ROUTES.state,
        "GET",
        talvyStateResponseSchema,
        undefined,
        reqOptions,
      );
    },
    getUiState() {
      return sendJson(TALVY_ROUTES.uiState, "GET", talvyUiStateResponseSchema);
    },
    setUiState(req) {
      return sendJson(TALVY_ROUTES.uiState, "POST", talvyUiStateResponseSchema, req);
    },
  };
}

function normalizeExpandRequest(input: TalvyExpandInput): TalvyExpandRequest {
  return {
    entity: input.entity,
    ...(input.ids !== undefined ? { ids: [...input.ids] } : {}),
    ...(input.ref !== undefined ? { ref: input.ref } : {}),
    relations: [...input.relations],
    ...(input.limitPerParent !== undefined
      ? { limitPerParent: input.limitPerParent }
      : {}),
  };
}

function normalizeQueryRequest(
  entityOrRequest: string | TalvyQueryRequest,
  params?: Readonly<Record<string, unknown>>,
): TalvyQueryRequest {
  if (typeof entityOrRequest === "string") {
    return params !== undefined
      ? { entity: entityOrRequest, params: { ...params } }
      : { entity: entityOrRequest };
  }
  return entityOrRequest.params !== undefined
    ? { entity: entityOrRequest.entity, params: { ...entityOrRequest.params } }
    : { entity: entityOrRequest.entity };
}

function normalizeActionRequest(input: TalvyActionInput): TalvyActionRequest {
  return {
    entity: input.entity ?? STANDALONE_ENTITY,
    action: input.action,
    ...(input.ids !== undefined ? { ids: [...input.ids] } : {}),
    ...(input.ref !== undefined ? { ref: input.ref } : {}),
    ...(input.where !== undefined ? { where: { ...input.where } } : {}),
    ...(input.expect !== undefined ? { expect: input.expect } : {}),
    ...(input.params !== undefined ? { params: { ...input.params } } : {}),
  };
}

function normalizeConfirmRequest(
  idOrRequest: string | TalvyConfirmRequest,
): TalvyConfirmRequest {
  return typeof idOrRequest === "string"
    ? { confirmationId: idOrRequest }
    : { confirmationId: idOrRequest.confirmationId };
}

function toNonNegativeInt(value: number): number {
  if (!Number.isFinite(value) || value <= 0) {
    return 0;
  }
  return Math.trunc(value);
}

export function createTalvyClient(options?: TalvyClientOptions): TalvyClient {
  const endpoint = normalizeEndpoint(options?.endpoint ?? DEFAULT_ENDPOINT);
  const fetchFn = options?.fetch ?? globalThis.fetch;
  const transport =
    options?.transport ??
    createHttpTransport(
      endpoint,
      (...args) => {
        if (typeof fetchFn !== "function") {
          throw new TalvyError(
            "INTERNAL_ERROR",
            "Global fetch is unavailable; provide a custom fetch or transport",
          );
        }
        return fetchFn(...args);
      },
      options?.headers,
    );

  const listeners = new Set<() => void>();
  const initialSnapshot: TalvyClientSnapshot = Object.freeze({
    telemetry: INITIAL_TELEMETRY,
    liveState: options?.initialState ?? null,
    uiState: {},
    uiStateLoaded: false,
  });

  let snapshot: TalvyClientSnapshot = initialSnapshot;

  function notify(): void {
    for (const listener of listeners) {
      listener();
    }
  }

  function commit(patch: Partial<TalvyClientSnapshot>): void {
    snapshot = Object.freeze({ ...snapshot, ...patch });
    if (patch.telemetry !== undefined) {
      options?.onTelemetry?.(patch.telemetry);
    }
    notify();
  }

  function countZeroInferenceAction(sqlQueries: number): TalvyTelemetry {
    const prev = snapshot.telemetry;
    return Object.freeze({
      llmInferences: prev.llmInferences,
      llmTokens: prev.llmTokens,
      zeroInferenceActions: prev.zeroInferenceActions + 1,
      sqlQueries: prev.sqlQueries + toNonNegativeInt(sqlQueries),
      lastEventAt: new Date().toISOString(),
    });
  }

  let requestSequence = 0;
  let appliedStateSequence = 0;

  function recordZeroInferenceInteraction(
    sequence: number,
    sqlQueries: number,
    nextState?: Readonly<Record<string, unknown>>,
  ): void {
    const updateState = nextState !== undefined && sequence > appliedStateSequence;
    if (updateState) appliedStateSequence = sequence;
    commit({
      telemetry: countZeroInferenceAction(sqlQueries),
      ...(updateState ? { liveState: nextState } : {}),
    });
  }

  function missingUiStateMethod(method: "getUiState" | "setUiState"): TalvyError {
    return new TalvyError(
      "INTERNAL_ERROR",
      `Configured Talvy client transport does not implement ${method}()`,
    );
  }

  const { setUiState, getUiState, flushUiState } = createUiStateSync({
    async load() {
      if (transport.getUiState === undefined) {
        throw missingUiStateMethod("getUiState");
      }
      const raw = await transport.getUiState();
      return parseBoundary(talvyUiStateResponseSchema, raw, TALVY_ROUTES.uiState).uiState;
    },
    async store(key, value) {
      if (transport.setUiState === undefined) {
        throw missingUiStateMethod("setUiState");
      }
      const raw = await transport.setUiState(value === undefined ? { key } : { key, value });
      return parseBoundary(talvyUiStateResponseSchema, raw, TALVY_ROUTES.uiState).uiState;
    },
    publish(view, wasStored) {
      commit({ ...view, ...(wasStored ? { telemetry: countZeroInferenceAction(0) } : {}) });
    },
  });

  async function query(
    entityOrRequest: string | TalvyQueryRequest,
    paramsOrOptions?: Readonly<Record<string, unknown>> | TalvyRequestOptions,
    maybeOptions?: TalvyRequestOptions,
  ): Promise<TalvyQueryResponse> {
    const isStringCall = typeof entityOrRequest === "string";
    const request = isStringCall
      ? normalizeQueryRequest(
          entityOrRequest,
          paramsOrOptions as Readonly<Record<string, unknown>> | undefined,
        )
      : normalizeQueryRequest(entityOrRequest);
    const reqOptions = isStringCall
      ? maybeOptions
      : (paramsOrOptions as TalvyRequestOptions | undefined);
    const sequence = ++requestSequence;
    const raw =
      reqOptions !== undefined
        ? await transport.query(request, reqOptions)
        : await transport.query(request);
    const validated = parseBoundary(talvyQueryResponseSchema, raw, TALVY_ROUTES.query);
    recordZeroInferenceInteraction(sequence, validated.sqlQueries, validated.state);
    return validated;
  }

  async function expand(
    input: TalvyExpandInput,
    requestOptions?: TalvyRequestOptions,
  ): Promise<TalvyExpandResponse> {
    if (typeof transport.expand !== "function") {
      throw new TalvyError(
        "INTERNAL_ERROR",
        "Configured Talvy client transport does not implement expand()",
      );
    }
    const request = normalizeExpandRequest(input);
    const sequence = ++requestSequence;
    const raw =
      requestOptions !== undefined
        ? await transport.expand(request, requestOptions)
        : await transport.expand(request);
    const validated = parseBoundary(talvyExpandResponseSchema, raw, TALVY_ROUTES.expand);
    recordZeroInferenceInteraction(sequence, validated.sqlQueries, validated.state);
    return validated;
  }

  async function act(
    input: TalvyActionInput,
    requestOptions?: TalvyRequestOptions,
  ): Promise<TalvyActionResponse> {
    const request = normalizeActionRequest(input);
    const sequence = ++requestSequence;
    const raw =
      requestOptions !== undefined
        ? await transport.act(request, requestOptions)
        : await transport.act(request);
    const validated = parseBoundary(talvyActionResponseSchema, raw, TALVY_ROUTES.action);
    recordZeroInferenceInteraction(sequence, validated.sqlQueries ?? 0, validated.state);
    return validated;
  }

  async function confirm(
    idOrRequest: string | TalvyConfirmRequest,
    requestOptions?: TalvyRequestOptions,
  ): Promise<TalvyActionResponse> {
    const request = normalizeConfirmRequest(idOrRequest);
    const sequence = ++requestSequence;
    const raw =
      requestOptions !== undefined
        ? await transport.confirm(request, requestOptions)
        : await transport.confirm(request);
    const validated = parseBoundary(talvyActionResponseSchema, raw, TALVY_ROUTES.confirm);
    recordZeroInferenceInteraction(sequence, validated.sqlQueries ?? 0, validated.state);
    return validated;
  }

  async function getState(
    requestOptions?: TalvyRequestOptions,
  ): Promise<TalvyStateResponse> {
    const sequence = ++requestSequence;
    const raw =
      requestOptions !== undefined
        ? await transport.getState(requestOptions)
        : await transport.getState();
    const validated = parseBoundary(talvyStateResponseSchema, raw, TALVY_ROUTES.state);
    if (sequence > appliedStateSequence) {
      appliedStateSequence = sequence;
      commit({ liveState: validated.state });
    }
    return validated;
  }

  function recordLlmTurn(input: RecordLlmTurnInput = {}): void {
    const prev = snapshot.telemetry;
    commit({
      telemetry: Object.freeze({
        llmInferences: prev.llmInferences + toNonNegativeInt(input.inferences ?? 1),
        llmTokens: prev.llmTokens + toNonNegativeInt(input.tokens ?? 0),
        sqlQueries: prev.sqlQueries + toNonNegativeInt(input.sqlQueries ?? 0),
        zeroInferenceActions: prev.zeroInferenceActions,
        lastEventAt: new Date().toISOString(),
      }),
    });
  }

  function setLiveState(nextState: Readonly<Record<string, unknown>> | null): void {
    appliedStateSequence = ++requestSequence;
    commit({ liveState: nextState });
  }

  function subscribe(listener: () => void): () => void {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  }

  function getSnapshot(): TalvyClientSnapshot {
    return snapshot;
  }

  function getServerSnapshot(): TalvyClientSnapshot {
    return initialSnapshot;
  }

  const client: TalvyClient = {
    endpoint,
    query,
    expand,
    act,
    confirm,
    getState,
    setUiState,
    getUiState,
    flushUiState,
    recordLlmTurn,
    setLiveState,
    subscribe,
    getSnapshot,
    getServerSnapshot,
  };

  clientInternalsRegistry.set(client, {
    fetch: options?.fetch,
    headers: options?.headers,
    transport: options?.transport,
  });

  return client;
}
