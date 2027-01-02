import {
  TALVY_ROUTES,
  createTalvyClient,
  type RecordLlmTurnInput,
  type TalvyActionInput,
  type TalvyActionRequest,
  type TalvyActionResponse,
  type TalvyClient,
  type TalvyClientOptions,
  type TalvyClientSnapshot,
  type TalvyClientTransport,
  type TalvyConfirmRequest,
  type TalvyErrorEnvelope,
  type TalvyExpandInput,
  type TalvyExpandResponse,
  type TalvyQueryRequest,
  type TalvyQueryResponse,
  type TalvyRequestOptions,
  type TalvyRouteName,
  type TalvyRoutePath,
  type TalvyStateResponse,
} from "@talvy/client";
import {
  STANDALONE_ENTITY,
  TalvyError,
  TalvyPostCommitError,
  canonicalizeJson,
} from "@talvy/core/client";

export interface NextTalvyRequestOptions extends TalvyRequestOptions {
  readonly signal?: AbortSignal;
}

export interface NextTalvyClientOptions extends TalvyClientOptions {
  readonly onMutation?: () => void;
}

export interface NextTalvyClient extends TalvyClient {
  query(
    entity: string,
    params?: Readonly<Record<string, unknown>>,
    requestOptions?: NextTalvyRequestOptions,
  ): Promise<TalvyQueryResponse>;
  query(
    request: TalvyQueryRequest,
    requestOptions?: NextTalvyRequestOptions,
  ): Promise<TalvyQueryResponse>;
  expand(
    request: TalvyExpandInput,
    requestOptions?: NextTalvyRequestOptions,
  ): Promise<TalvyExpandResponse>;
  act(
    request: TalvyActionInput,
    requestOptions?: NextTalvyRequestOptions,
  ): Promise<TalvyActionResponse>;
  confirm(
    confirmationId: string,
    requestOptions?: NextTalvyRequestOptions,
  ): Promise<TalvyActionResponse>;
  confirm(
    request: TalvyConfirmRequest,
    requestOptions?: NextTalvyRequestOptions,
  ): Promise<TalvyActionResponse>;
  getState(requestOptions?: NextTalvyRequestOptions): Promise<TalvyStateResponse>;
}

interface InFlightMutation {
  readonly promise: Promise<TalvyActionResponse>;
  readonly controller: AbortController;
  waiters: number;
}

const DEFAULT_NEXT_ENDPOINT = "/api/talvy";

function toAbortError(signal: AbortSignal): unknown {
  return signal.reason ?? new DOMException("The operation was aborted.", "AbortError");
}

function stripSignal(options?: NextTalvyRequestOptions): TalvyRequestOptions | undefined {
  if (options?.headers === undefined) {
    return undefined;
  }
  return { headers: options.headers };
}

function raceWithSignal<T>(
  promise: Promise<T>,
  signal: AbortSignal | undefined,
  onAbort?: () => void,
): Promise<T> {
  if (signal === undefined) {
    return promise;
  }
  if (signal.aborted) {
    onAbort?.();
    return Promise.reject(toAbortError(signal));
  }

  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const handleAbort = (): void => {
      if (settled) {
        return;
      }
      settled = true;
      onAbort?.();
      reject(toAbortError(signal));
    };

    signal.addEventListener("abort", handleAbort, { once: true });
    promise.then(
      (value) => {
        if (settled) {
          return;
        }
        settled = true;
        signal.removeEventListener("abort", handleAbort);
        resolve(value);
      },
      (error: unknown) => {
        if (settled) {
          return;
        }
        settled = true;
        signal.removeEventListener("abort", handleAbort);
        reject(error);
      },
    );
  });
}

function buildDedupeKey(
  kind: "act" | "confirm",
  payload: unknown,
  headers: Readonly<Record<string, string>> | undefined,
): string {
  const normalizedHeaders =
    headers === undefined
      ? null
      : Object.fromEntries(
          Object.entries(headers).map(([key, value]) => [key.toLowerCase(), value]),
        );
  return `${kind}:${canonicalizeJson({ payload, headers: normalizedHeaders })}`;
}

export function createNextTalvyClient(
  options?: NextTalvyClientOptions,
): NextTalvyClient {
  const { onMutation, ...clientOptions } = options ?? {};

  // Passed synchronously into `fetch` before the transport's first `await`, avoiding header leakage.
  let pendingFetchSignal: AbortSignal | undefined;
  const underlyingFetch = clientOptions.fetch ?? globalThis.fetch;

  const baseClient = createTalvyClient({
    ...clientOptions,
    endpoint: clientOptions.endpoint ?? DEFAULT_NEXT_ENDPOINT,
    ...(clientOptions.transport === undefined
      ? {
          fetch: (input, init) => {
            if (typeof underlyingFetch !== "function") {
              throw new TalvyError(
                "INTERNAL_ERROR",
                "Global fetch is unavailable; provide a custom fetch or transport",
              );
            }
            const signal = pendingFetchSignal ?? init?.signal;
            const nextInit = signal !== undefined ? { ...init, signal } : init;
            return underlyingFetch(input, nextInit);
          },
        }
      : {}),
  });

  const inFlightMutations = new Map<string, InFlightMutation>();

  function withFetchSignal<T>(signal: AbortSignal | undefined, start: () => Promise<T>): Promise<T> {
    if (signal?.aborted) {
      return Promise.reject(toAbortError(signal));
    }
    pendingFetchSignal = signal;
    let promise: Promise<T>;
    try {
      promise = start();
    } finally {
      pendingFetchSignal = undefined;
    }
    return raceWithSignal(promise, signal);
  }

  function notifyMutation({ result }: TalvyActionResponse): void {
    if (result.status === "executed" || result.status === "outcome_unknown") {
      onMutation?.();
    }
  }

  function runDeduplicatedMutation(
    key: string,
    signal: AbortSignal | undefined,
    start: () => Promise<TalvyActionResponse>,
  ): Promise<TalvyActionResponse> {
    if (signal?.aborted) {
      return Promise.reject(toAbortError(signal));
    }

    let entry = inFlightMutations.get(key);
    if (entry === undefined) {
      const controller = new AbortController();
      pendingFetchSignal = controller.signal;
      let basePromise: Promise<TalvyActionResponse>;
      try {
        basePromise = start();
      } finally {
        pendingFetchSignal = undefined;
      }

      const sharedPromise = basePromise
        .then(
          (response) => {
            notifyMutation(response);
            return response;
          },
          (error: unknown) => {
            if (error instanceof TalvyPostCommitError) {
              onMutation?.();
            }
            throw error;
          },
        )
        .finally(() => {
          if (inFlightMutations.get(key) === entry) {
            inFlightMutations.delete(key);
          }
        });

      // Prevent unhandled rejection if every caller aborts before the underlying request settles.
      sharedPromise.catch(() => undefined);

      entry = { promise: sharedPromise, controller, waiters: 0 };
      inFlightMutations.set(key, entry);
    }

    const activeEntry = entry;
    activeEntry.waiters += 1;

    return raceWithSignal(activeEntry.promise, signal, () => {
      activeEntry.waiters = Math.max(0, activeEntry.waiters - 1);
      if (activeEntry.waiters === 0) {
        if (inFlightMutations.get(key) === activeEntry) {
          inFlightMutations.delete(key);
        }
        activeEntry.controller.abort(signal !== undefined ? toAbortError(signal) : undefined);
      }
    });
  }

  function query(
    entityOrRequest: string | TalvyQueryRequest,
    paramsOrOptions?: Readonly<Record<string, unknown>> | NextTalvyRequestOptions,
    maybeOptions?: NextTalvyRequestOptions,
  ): Promise<TalvyQueryResponse> {
    if (typeof entityOrRequest === "string") {
      const reqOptions = maybeOptions;
      return withFetchSignal(reqOptions?.signal, () =>
        baseClient.query(
          entityOrRequest,
          paramsOrOptions as Readonly<Record<string, unknown>> | undefined,
          stripSignal(reqOptions),
        ),
      );
    }
    const reqOptions = paramsOrOptions as NextTalvyRequestOptions | undefined;
    return withFetchSignal(reqOptions?.signal, () =>
      baseClient.query(entityOrRequest, stripSignal(reqOptions)),
    );
  }

  function expand(
    request: TalvyExpandInput,
    requestOptions?: NextTalvyRequestOptions,
  ): Promise<TalvyExpandResponse> {
    return withFetchSignal(requestOptions?.signal, () =>
      baseClient.expand(request, stripSignal(requestOptions)),
    );
  }

  function act(
    request: TalvyActionInput,
    requestOptions?: NextTalvyRequestOptions,
  ): Promise<TalvyActionResponse> {
    const normalizedRequest: TalvyActionRequest = {
      entity: request.entity ?? STANDALONE_ENTITY,
      action: request.action,
      ...(request.ids !== undefined ? { ids: [...request.ids] } : {}),
      ...(request.ref !== undefined ? { ref: request.ref } : {}),
      ...(request.where !== undefined ? { where: { ...request.where } } : {}),
      ...(request.expect !== undefined ? { expect: request.expect } : {}),
      ...(request.params !== undefined ? { params: { ...request.params } } : {}),
    };
    const key = buildDedupeKey("act", normalizedRequest, requestOptions?.headers);
    return runDeduplicatedMutation(key, requestOptions?.signal, () =>
      baseClient.act(request, stripSignal(requestOptions)),
    );
  }

  function confirm(
    idOrRequest: string | TalvyConfirmRequest,
    requestOptions?: NextTalvyRequestOptions,
  ): Promise<TalvyActionResponse> {
    const request =
      typeof idOrRequest === "string" ? { confirmationId: idOrRequest } : idOrRequest;
    const key = buildDedupeKey("confirm", request.confirmationId, requestOptions?.headers);
    return runDeduplicatedMutation(key, requestOptions?.signal, () =>
      baseClient.confirm(request, stripSignal(requestOptions)),
    );
  }

  function getState(requestOptions?: NextTalvyRequestOptions): Promise<TalvyStateResponse> {
    return withFetchSignal(requestOptions?.signal, () =>
      baseClient.getState(stripSignal(requestOptions)),
    );
  }

  return {
    ...baseClient,
    query,
    expand,
    act,
    confirm,
    getState,
  };
}

export { TALVY_ROUTES, createTalvyClient };
export type {
  RecordLlmTurnInput,
  TalvyActionInput,
  TalvyActionRequest,
  TalvyActionResponse,
  TalvyClient,
  TalvyClientOptions,
  TalvyClientSnapshot,
  TalvyClientTransport,
  TalvyConfirmRequest,
  TalvyErrorEnvelope,
  TalvyExpandInput,
  TalvyExpandResponse,
  TalvyQueryRequest,
  TalvyQueryResponse,
  TalvyRequestOptions,
  TalvyRouteName,
  TalvyRoutePath,
  TalvyStateResponse,
};
