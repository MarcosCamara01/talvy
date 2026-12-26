import {
  createTalvyClient,
  type RecordLlmTurnInput,
  type TalvyActionInput,
  type TalvyActionResponse,
  type TalvyClient,
  type TalvyQueryResponse,
} from "@talvy/client";
import type { TalvyTelemetry } from "@talvy/core/client";
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useSyncExternalStore,
  type ComponentType,
  type ReactElement,
  type ReactNode,
} from "react";
import type { AnyEntityViewRegistration, EntityViewProps } from "./view.js";

export interface TalvyProviderProps {
  readonly client?: TalvyClient;
  readonly endpoint?: string;
  readonly initialState?: Readonly<Record<string, unknown>> | null;
  readonly views?: readonly AnyEntityViewRegistration[];
  readonly onTelemetry?: (telemetry: TalvyTelemetry) => void;
  readonly children: ReactNode;
}

export interface TalvyContextValue {
  readonly client: TalvyClient;
  readonly telemetry: TalvyTelemetry;
  readonly liveState: Readonly<Record<string, unknown>> | null;
  readonly queryEntity: (
    entity: string,
    params?: Readonly<Record<string, unknown>>,
  ) => Promise<TalvyQueryResponse>;
  readonly actOnEntity: (
    input: TalvyActionInput,
  ) => Promise<TalvyActionResponse>;
  readonly confirmPendingAction: (
    confirmationId: string,
  ) => Promise<TalvyActionResponse>;
  readonly recordLlmTurn: (input?: RecordLlmTurnInput) => void;
  readonly setLiveState: (
    nextState: Readonly<Record<string, unknown>> | null,
  ) => void;
  readonly getView: (
    entity: string,
  ) => ComponentType<EntityViewProps> | undefined;
}

const DEFAULT_ENDPOINT = "/api/talvy";

const TalvyContext = createContext<TalvyContextValue | null>(null);

export function TalvyProvider({
  client: externalClient,
  endpoint = DEFAULT_ENDPOINT,
  initialState,
  views,
  onTelemetry,
  children,
}: TalvyProviderProps): ReactElement {
  const initialStateRef = useRef(initialState);
  initialStateRef.current = initialState;

  const onTelemetryRef = useRef(onTelemetry);
  useEffect(() => {
    onTelemetryRef.current = onTelemetry;
  }, [onTelemetry]);

  const client = useMemo<TalvyClient>(() => {
    if (externalClient !== undefined) {
      return externalClient;
    }
    return createTalvyClient({
      endpoint,
      ...(initialStateRef.current !== undefined
        ? { initialState: initialStateRef.current }
        : {}),
    });
  }, [externalClient, endpoint]);

  const snapshot = useSyncExternalStore(
    client.subscribe,
    client.getSnapshot,
    client.getServerSnapshot,
  );

  const hasTelemetryHandler = onTelemetry !== undefined;
  useEffect(() => {
    if (!hasTelemetryHandler) {
      return;
    }
    let active = true;
    let lastTelemetry = client.getSnapshot().telemetry;
    const unsubscribe = client.subscribe(() => {
      if (!active) {
        return;
      }
      const nextTelemetry = client.getSnapshot().telemetry;
      if (nextTelemetry !== lastTelemetry) {
        lastTelemetry = nextTelemetry;
        onTelemetryRef.current?.(nextTelemetry);
      }
    });
    return () => {
      active = false;
      unsubscribe();
    };
  }, [client, hasTelemetryHandler]);

  const viewMap = useMemo(() => {
    const map = new Map<string, ComponentType<EntityViewProps>>();
    if (views !== undefined) {
      for (const registration of views) {
        // The row type is what the author says about this entity's JSON, so there is nothing here to check it against.
        map.set(registration.entity, registration.Component as ComponentType<EntityViewProps>);
      }
    }
    return map;
  }, [views]);

  // Every answer changes telemetry. An effect that depends on queryEntity would query forever if that changed the function too.
  const calls = useMemo<Omit<TalvyContextValue, "telemetry" | "liveState" | "getView">>(() => {
    const inFlightConfirmations = new Map<string, Promise<TalvyActionResponse>>();
    return {
      client,
      queryEntity: (entity, params) => client.query(entity, params),
      actOnEntity: (input) => client.act(input),
      confirmPendingAction: (confirmationId) => {
        const existing = inFlightConfirmations.get(confirmationId);
        if (existing !== undefined) {
          return existing;
        }
        const promise = client.confirm(confirmationId).finally(() => {
          if (inFlightConfirmations.get(confirmationId) === promise) {
            inFlightConfirmations.delete(confirmationId);
          }
        });
        inFlightConfirmations.set(confirmationId, promise);
        return promise;
      },
      recordLlmTurn: (input) => client.recordLlmTurn(input),
      setLiveState: (nextState) => client.setLiveState(nextState),
    };
  }, [client]);

  const getView = useCallback((entity: string) => viewMap.get(entity), [viewMap]);

  const value = useMemo<TalvyContextValue>(
    () => ({
      ...calls,
      getView,
      telemetry: snapshot.telemetry,
      liveState: snapshot.liveState,
    }),
    [calls, getView, snapshot.telemetry, snapshot.liveState],
  );

  return (
    <TalvyContext.Provider value={value}>{children}</TalvyContext.Provider>
  );
}

export function useTalvy(): TalvyContextValue {
  const value = useContext(TalvyContext);
  if (value === null) {
    throw new Error("useTalvy must be used within a <TalvyProvider>.");
  }
  return value;
}
