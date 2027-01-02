import type { TalvyClient } from "@talvy/client";
import { isTalvyError, type UiState } from "@talvy/core/client";
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { useTalvy } from "./context.js";

export interface AgentStateOptions<T> {
  /**
   * Checks a stored value, for example with `schema.parse`. When it throws, the hook uses the initial value. Without
   * it, the hook only checks that the stored value is the same kind of JSON as the initial value.
   */
  readonly parse?: (stored: unknown) => T;
}

export interface AgentStateStatus {
  /** True until the server said what the session stored. Disable the control meanwhile, or a change replaces it. */
  readonly isLoading: boolean;
  /** Why the last load or change failed. The value of a failed change goes back to the stored one. */
  readonly error: string | null;
}

export type SetAgentState<T> = (next: T | ((previous: T) => T)) => void;

interface Failure {
  readonly client: TalvyClient;
  readonly key: string;
  readonly message: string;
}

const MAX_JSON_DEPTH = 32;

function isPlainRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isJsonValue(value: unknown, depth = 0, seen = new WeakSet<object>()): boolean {
  if (value === null || typeof value === "string" || typeof value === "boolean") {
    return true;
  }
  if (typeof value === "number") {
    return Number.isFinite(value);
  }
  if (typeof value !== "object" || depth >= MAX_JSON_DEPTH || seen.has(value)) {
    return false;
  }
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      return value.every((item) => isJsonValue(item, depth + 1, seen));
    }
    return Object.values(value).every((entry) => isJsonValue(entry, depth + 1, seen));
  } finally {
    seen.delete(value);
  }
}

function jsonKind(value: unknown): string {
  if (value === null) {
    return "null";
  }
  return Array.isArray(value) ? "array" : typeof value;
}

function isUpdater<T>(next: T | ((previous: T) => T)): next is (previous: T) => T {
  return typeof next === "function";
}

function messageOf(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}

/** Reads one key of the state. The result keeps its identity until the stored value changes. */
function createReader<T>(
  key: string,
  initialValue: T,
  parse: ((stored: unknown) => T) | undefined,
): { readonly read: (uiState: unknown) => T; readonly initialValue: T } {
  function interpret(stored: unknown): T {
    if (parse !== undefined) {
      try {
        return parse(stored);
      } catch {
        return initialValue;
      }
    }
    if (!isJsonValue(stored)) {
      return initialValue;
    }
    if (initialValue !== null && jsonKind(stored) !== jsonKind(initialValue)) {
      return initialValue;
    }
    // Without `parse` there is nothing to check the rest of the shape with, so the caller's type is trusted.
    return stored as T;
  }

  let lastStored: unknown;
  let lastValue = initialValue;
  return {
    initialValue,
    read: (uiState) => {
      const stored =
        isPlainRecord(uiState) && Object.prototype.hasOwnProperty.call(uiState, key)
          ? uiState[key]
          : undefined;
      if (!Object.is(stored, lastStored)) {
        lastStored = stored;
        lastValue = stored === undefined ? initialValue : interpret(stored);
      }
      return lastValue;
    },
  };
}

function readUiStateSnapshot(client: TalvyClient): unknown {
  const snapshot = client.getSnapshot() as { readonly uiState?: UiState } | null | undefined;
  return snapshot?.uiState;
}

function readUiStateLoaded(client: TalvyClient): boolean {
  const snapshot = client.getSnapshot() as { readonly uiStateLoaded?: unknown } | null | undefined;
  return snapshot?.uiStateLoaded === true;
}

/**
 * Like `useState`, for a choice the agent should know about: checked rows, a size, a comparison. The value belongs to
 * the session, so it survives a reload, and the model reads it with the next message. Changing it calls no model.
 * It must be JSON of up to 4 KB. Every component that uses the same `key` shares it.
 */
export function useAgentState<T>(
  key: string,
  initialValue: T,
  options?: AgentStateOptions<T>,
): [value: T, setValue: SetAgentState<T>, status: AgentStateStatus] {
  const { client } = useTalvy();
  const [loadFailure, setLoadFailure] = useState<Failure | null>(null);
  const [changeFailure, setChangeFailure] = useState<Failure | null>(null);
  const [unauthenticatedTarget, setUnauthenticatedTarget] = useState<{
    readonly client: TalvyClient;
    readonly key: string;
  } | null>(null);
  const [localFallback, setLocalFallback] = useState<{
    readonly client: TalvyClient;
    readonly key: string;
    readonly value: T;
  } | null>(null);
  const unauthenticatedRef = useRef(false);

  const mountedRef = useRef(true);
  const writeSeqRef = useRef(0);
  const activeTargetRef = useRef({ client, key });

  // Like `useState`, only the first initial value of a key per session counts. An inline `[]` is a new object on every render.
  const reader = useMemo(() => createReader(key, initialValue, options?.parse), [client, key]);

  const remoteValue = useSyncExternalStore(
    client.subscribe,
    () => reader.read(readUiStateSnapshot(client)),
    () => reader.initialValue,
  );
  const isLoaded = useSyncExternalStore(
    client.subscribe,
    () => readUiStateLoaded(client),
    () => false,
  );
  const isUnauthenticated =
    !isLoaded &&
    unauthenticatedTarget !== null &&
    unauthenticatedTarget.client === client &&
    unauthenticatedTarget.key === key;
  const value =
    !isLoaded && localFallback !== null && localFallback.client === client && localFallback.key === key
      ? localFallback.value
      : remoteValue;

  useEffect(() => {
    mountedRef.current = true;
    activeTargetRef.current = { client, key };
    writeSeqRef.current += 1;
    unauthenticatedRef.current = false;
    let cancelled = false;

    if (!readUiStateLoaded(client)) {
      client.getUiState().catch((cause: unknown) => {
        if (cancelled) return;
        if (isTalvyError(cause) && cause.code === "UNAUTHORIZED") {
          // On public pages without a session, degrade gracefully to local React state without a sticky error.
          unauthenticatedRef.current = true;
          setUnauthenticatedTarget({ client, key });
          return;
        }
        setLoadFailure({ client, key, message: messageOf(cause) });
      });
    }

    return () => {
      cancelled = true;
      mountedRef.current = false;
    };
  }, [client, key]);

  const setValue = useCallback<SetAgentState<T>>(
    (next) => {
      setChangeFailure(null);
      const seq = writeSeqRef.current + 1;
      writeSeqRef.current = seq;
      if (unauthenticatedRef.current && !readUiStateLoaded(client)) {
        setLocalFallback((prev) => {
          const current =
            prev !== null && prev.client === client && prev.key === key
              ? prev.value
              : reader.read(readUiStateSnapshot(client));
          const changed = isUpdater(next) ? next(current) : next;
          return { client, key, value: changed };
        });
        return;
      }
      const changed = isUpdater(next) ? next(reader.read(readUiStateSnapshot(client))) : next;
      client.setUiState(key, changed).catch((cause: unknown) => {
        if (
          mountedRef.current &&
          writeSeqRef.current === seq &&
          activeTargetRef.current.client === client &&
          activeTargetRef.current.key === key
        ) {
          if (isTalvyError(cause) && cause.code === "UNAUTHORIZED") {
            unauthenticatedRef.current = true;
            setUnauthenticatedTarget({ client, key });
            setLocalFallback({ client, key, value: changed });
            return;
          }
          setChangeFailure({ client, key, message: messageOf(cause) });
        }
      });
    },
    [client, key, reader],
  );

  const messageFor = (failure: Failure | null): string | null =>
    failure !== null && failure.client === client && failure.key === key ? failure.message : null;
  const loadError = isLoaded ? null : messageFor(loadFailure);
  return [
    value,
    setValue,
    {
      isLoading: !isLoaded && !isUnauthenticated && loadError === null,
      error: messageFor(changeFailure) ?? loadError,
    },
  ];
}
