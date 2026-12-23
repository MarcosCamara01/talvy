import type { TalvyClient } from "@talvy/client";
import type { UiState } from "@talvy/core/client";
import { useCallback, useEffect, useMemo, useState, useSyncExternalStore } from "react";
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

const NOTHING_STORED: UiState = {};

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
): (uiState: UiState) => T {
  function interpret(stored: unknown): T {
    if (parse !== undefined) {
      try {
        return parse(stored);
      } catch {
        return initialValue;
      }
    }
    if (initialValue !== null && jsonKind(stored) !== jsonKind(initialValue)) {
      return initialValue;
    }
    // Without `parse` there is nothing to check the rest of the shape with, so the caller's type is trusted.
    return stored as T;
  }

  let lastStored: unknown;
  let lastValue = initialValue;
  return (uiState) => {
    const stored = Object.prototype.hasOwnProperty.call(uiState, key) ? uiState[key] : undefined;
    if (stored !== lastStored) {
      lastStored = stored;
      lastValue = stored === undefined ? initialValue : interpret(stored);
    }
    return lastValue;
  };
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

  // Like `useState`, only the first initial value of a key counts. An inline `[]` is a new object on every render.
  const read = useMemo(() => createReader(key, initialValue, options?.parse), [key]);
  const value = useSyncExternalStore(
    client.subscribe,
    () => read(client.getSnapshot().uiState),
    () => read(NOTHING_STORED),
  );
  const isLoaded = useSyncExternalStore(
    client.subscribe,
    () => client.getSnapshot().uiStateLoaded,
    () => false,
  );

  useEffect(() => {
    if (!client.getSnapshot().uiStateLoaded) {
      client.getUiState().catch((cause: unknown) => setLoadFailure({ client, key, message: messageOf(cause) }));
    }
  }, [client, key]);

  const setValue = useCallback<SetAgentState<T>>(
    (next) => {
      setChangeFailure(null);
      const changed = isUpdater(next) ? next(read(client.getSnapshot().uiState)) : next;
      client
        .setUiState(key, changed)
        .catch((cause: unknown) => setChangeFailure({ client, key, message: messageOf(cause) }));
    },
    [client, key, read],
  );

  const messageFor = (failure: Failure | null): string | null =>
    failure !== null && failure.client === client && failure.key === key ? failure.message : null;
  const loadError = isLoaded ? null : messageFor(loadFailure);
  return [
    value,
    setValue,
    { isLoading: !isLoaded && loadError === null, error: messageFor(changeFailure) ?? loadError },
  ];
}
