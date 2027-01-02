import {
  TalvyCardElement,
  createCardController,
  defineTalvyCardElement,
  type CardActionInput,
  type CardController,
  type TalvyCardElementInstance,
  type TalvyClient,
} from "@talvy/client";
import type { ActionExecutionResult, CardDescriptor } from "@talvy/core/client";
import {
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactElement,
} from "react";
import { useTalvy } from "./context.js";
import {
  safeCanonicalizeJson,
  safeStringifyCard,
  sanitizeCardDescriptor,
} from "./sanitize.js";

export interface TalvyCardProps {
  readonly card: CardDescriptor;
  readonly onCardChange?: (next: CardDescriptor) => void;
}

interface TalvyWebComponentFallbackProps {
  readonly client: TalvyClient;
  readonly card: CardDescriptor;
  readonly onCardChange: (next: CardDescriptor) => void;
}

interface ControllerEpoch {
  readonly id: number;
  readonly client: TalvyClient;
  readonly sourceCardData: string;
  readonly controller: CardController;
}

const emptySubscribe = (): (() => void) => () => {};

function getClientSupportsCustomElements(): boolean {
  return (
    typeof customElements !== "undefined" &&
    (TalvyCardElement !== undefined || customElements.get("talvy-card") !== undefined)
  );
}

function getServerSupportsCustomElements(): boolean {
  return false;
}

function isTalvyCardElementInstance(
  element: HTMLElement,
): element is TalvyCardElementInstance {
  return (
    element.tagName === "TALVY-CARD" &&
    "card" in element &&
    "client" in element
  );
}

function TalvyWebComponentFallback({
  client,
  card,
  onCardChange,
}: TalvyWebComponentFallbackProps): ReactElement {
  const hostRef = useRef<HTMLDivElement | null>(null);
  const elementRef = useRef<TalvyCardElementInstance | null>(null);
  const latestClientRef = useRef(client);
  const latestCardRef = useRef(card);
  const latestCardDataRef = useRef(safeCanonicalizeJson(card));
  const isSyncingElementRef = useRef(false);
  const onCardChangeRef = useRef(onCardChange);

  useEffect(() => {
    onCardChangeRef.current = onCardChange;
  }, [onCardChange]);

  const supportsCustomElements = useSyncExternalStore(
    emptySubscribe,
    getClientSupportsCustomElements,
    getServerSupportsCustomElements,
  );

  useEffect(() => {
    const host = hostRef.current;
    if (host === null || !supportsCustomElements) {
      return;
    }

    let active = true;
    defineTalvyCardElement();
    const element = host.ownerDocument.createElement("talvy-card");
    if (!isTalvyCardElementInstance(element)) {
      return;
    }

    isSyncingElementRef.current = true;
    try {
      element.client = latestClientRef.current;
      element.card = latestCardRef.current;
    } finally {
      isSyncingElementRef.current = false;
    }

    const handleCardChange = (event: Event): void => {
      if (!active || isSyncingElementRef.current || !(event instanceof CustomEvent)) {
        return;
      }
      const nextCard = element.card;
      if (nextCard !== null) {
        const sanitizedNext = sanitizeCardDescriptor(nextCard);
        const nextData = safeCanonicalizeJson(sanitizedNext);
        if (nextData !== latestCardDataRef.current) {
          latestCardRef.current = sanitizedNext;
          latestCardDataRef.current = nextData;
          onCardChangeRef.current(sanitizedNext);
        }
      }
    };

    element.addEventListener("talvy-card-change", handleCardChange);
    host.replaceChildren(element);
    elementRef.current = element;

    return () => {
      active = false;
      element.removeEventListener("talvy-card-change", handleCardChange);
      if (element.parentNode === host) {
        host.removeChild(element);
      }
      elementRef.current = null;
    };
  }, [supportsCustomElements]);

  useEffect(() => {
    latestClientRef.current = client;
    if (elementRef.current !== null && elementRef.current.client !== client) {
      isSyncingElementRef.current = true;
      try {
        elementRef.current.client = client;
      } finally {
        isSyncingElementRef.current = false;
      }
    }
  }, [client]);

  useEffect(() => {
    const nextData = safeCanonicalizeJson(card);
    latestCardRef.current = card;
    latestCardDataRef.current = nextData;
    const element = elementRef.current;
    if (element === null) {
      return;
    }
    const currentElementCard = element.card;
    const currentElementData =
      currentElementCard !== null
        ? safeCanonicalizeJson(sanitizeCardDescriptor(currentElementCard))
        : null;
    if (currentElementData !== nextData) {
      isSyncingElementRef.current = true;
      try {
        element.card = card;
      } finally {
        isSyncingElementRef.current = false;
      }
    }
  }, [card]);

  if (!supportsCustomElements) {
    return (
      <pre data-talvy-fallback={card.entity}>
        {safeStringifyCard(card)}
      </pre>
    );
  }

  return <div ref={hostRef} data-talvy-card-host={card.entity} />;
}

export function TalvyCard({
  card,
  onCardChange,
}: TalvyCardProps): ReactElement {
  const { client, getView } = useTalvy();
  const onCardChangeRef = useRef(onCardChange);

  const sanitizedPropCard = useMemo(() => sanitizeCardDescriptor(card), [card]);
  const cardData = useMemo(
    () => safeCanonicalizeJson(sanitizedPropCard),
    [sanitizedPropCard],
  );

  // Separate controllers per incoming card epoch so stale async responses from an earlier card cannot clobber the active card.
  const [epoch, setEpoch] = useState<ControllerEpoch>(() => ({
    id: 0,
    client,
    sourceCardData: cardData,
    controller: createCardController(client, sanitizedPropCard),
  }));

  let activeEpochId = epoch.id;
  let activeController = epoch.controller;
  if (epoch.client !== client || epoch.sourceCardData !== cardData) {
    const currentCard = sanitizeCardDescriptor(epoch.controller.getSnapshot().card);
    const currentCardData = safeCanonicalizeJson(currentCard);
    const isGenuinePropChange =
      epoch.sourceCardData !== cardData && cardData !== currentCardData;

    const nextController = isGenuinePropChange
      ? createCardController(client, sanitizedPropCard)
      : epoch.client !== client
        ? createCardController(client, currentCard)
        : epoch.controller;
    const nextEpochId = isGenuinePropChange ? epoch.id + 1 : epoch.id;

    activeEpochId = nextEpochId;
    activeController = nextController;
    setEpoch({
      id: nextEpochId,
      client,
      sourceCardData: cardData,
      controller: nextController,
    });
  }

  const snapshot = useSyncExternalStore(
    activeController.subscribe,
    activeController.getSnapshot,
    activeController.getSnapshot,
  );

  const sanitizedSnapshotCard = useMemo(
    () => sanitizeCardDescriptor(snapshot.card),
    [snapshot.card],
  );

  useEffect(() => {
    onCardChangeRef.current = onCardChange;
  }, [onCardChange]);

  useEffect(() => {
    let active = true;
    let prevCard = activeController.getSnapshot().card;
    const unsubscribe = activeController.subscribe(() => {
      if (!active) {
        return;
      }
      const nextCard = activeController.getSnapshot().card;
      if (nextCard !== prevCard) {
        prevCard = nextCard;
        onCardChangeRef.current?.(sanitizeCardDescriptor(nextCard));
      }
    });
    return () => {
      active = false;
      unsubscribe();
    };
  }, [activeController]);

  const guardedActions = useMemo(() => {
    const inFlightActions = new Map<string, Promise<ActionExecutionResult>>();
    const inFlightConfirmations = new Map<string, Promise<ActionExecutionResult>>();

    const runAction = (
      action: string,
      input?: CardActionInput,
    ): Promise<ActionExecutionResult> => {
      const key = `${action}:${safeCanonicalizeJson(input ?? {})}`;
      const existing = inFlightActions.get(key);
      if (existing !== undefined) {
        return existing;
      }
      const promise = activeController.runAction(action, input).finally(() => {
        if (inFlightActions.get(key) === promise) {
          inFlightActions.delete(key);
        }
      });
      inFlightActions.set(key, promise);
      return promise;
    };

    const confirmAction = (
      confirmationId: string,
    ): Promise<ActionExecutionResult> => {
      const existing = inFlightConfirmations.get(confirmationId);
      if (existing !== undefined) {
        return existing;
      }
      const promise = activeController.confirmAction(confirmationId).finally(() => {
        if (inFlightConfirmations.get(confirmationId) === promise) {
          inFlightConfirmations.delete(confirmationId);
        }
      });
      inFlightConfirmations.set(confirmationId, promise);
      return promise;
    };

    return {
      patchQuery: activeController.patchQuery,
      runAction,
      confirmAction,
    };
  }, [activeController]);

  const View = getView(sanitizedSnapshotCard.entity);

  if (View !== undefined) {
    return (
      <View
        card={sanitizedSnapshotCard}
        busy={snapshot.busy}
        error={snapshot.error}
        patchQuery={guardedActions.patchQuery}
        runAction={guardedActions.runAction}
        confirmAction={guardedActions.confirmAction}
      />
    );
  }

  return (
    <TalvyWebComponentFallback
      key={activeEpochId}
      client={client}
      card={sanitizedSnapshotCard}
      onCardChange={activeController.setCard}
    />
  );
}
