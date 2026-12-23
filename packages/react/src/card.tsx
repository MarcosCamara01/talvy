import {
  TalvyCardElement,
  createCardController,
  defineTalvyCardElement,
  type TalvyCardElementInstance,
  type TalvyClient,
} from "@talvy/client";
import { canonicalizeJson, type CardDescriptor } from "@talvy/core/client";
import {
  useEffect,
  useMemo,
  useRef,
  useSyncExternalStore,
  type ReactElement,
} from "react";
import { useTalvy } from "./context.js";

export interface TalvyCardProps {
  readonly card: CardDescriptor;
  readonly onCardChange?: (next: CardDescriptor) => void;
}

interface TalvyWebComponentFallbackProps {
  readonly client: TalvyClient;
  readonly card: CardDescriptor;
  readonly onCardChange: (next: CardDescriptor) => void;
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
  const onCardChangeRef = useRef(onCardChange);

  useEffect(() => {
    onCardChangeRef.current = onCardChange;
  }, [onCardChange]);

  const supportsCustomElements =
    typeof customElements !== "undefined" && TalvyCardElement !== undefined;

  useEffect(() => {
    const host = hostRef.current;
    if (
      host === null ||
      !supportsCustomElements ||
      TalvyCardElement === undefined
    ) {
      return;
    }

    defineTalvyCardElement();
    const element = host.ownerDocument.createElement("talvy-card");
    if (!(element instanceof TalvyCardElement)) {
      return;
    }

    element.client = latestClientRef.current;
    element.card = latestCardRef.current;

    const handleCardChange = (event: Event): void => {
      if (!(event instanceof CustomEvent)) {
        return;
      }
      const nextCard = element.card;
      if (nextCard !== null) {
        onCardChangeRef.current(nextCard);
      }
    };

    element.addEventListener("talvy-card-change", handleCardChange);
    host.replaceChildren(element);
    elementRef.current = element;

    return () => {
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
      elementRef.current.client = client;
    }
  }, [client]);

  useEffect(() => {
    latestCardRef.current = card;
    if (elementRef.current !== null && elementRef.current.card !== card) {
      elementRef.current.card = card;
    }
  }, [card]);

  if (!supportsCustomElements) {
    return (
      <pre data-talvy-fallback={card.entity}>
        {JSON.stringify(card, null, 2)}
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
  const shownCardRef = useRef(card);
  const onCardChangeRef = useRef(onCardChange);
  const isSyncingPropRef = useRef(false);

  const controller = useMemo(
    () => createCardController(client, shownCardRef.current),
    [client],
  );

  const snapshot = useSyncExternalStore(
    controller.subscribe,
    controller.getSnapshot,
    controller.getSnapshot,
  );

  useEffect(() => {
    shownCardRef.current = snapshot.card;
  }, [snapshot.card]);

  useEffect(() => {
    onCardChangeRef.current = onCardChange;
  }, [onCardChange]);

  useEffect(() => {
    let prevCard = controller.getSnapshot().card;
    return controller.subscribe(() => {
      const nextCard = controller.getSnapshot().card;
      if (nextCard !== prevCard) {
        prevCard = nextCard;
        if (!isSyncingPropRef.current) {
          onCardChangeRef.current?.(nextCard);
        }
      }
    });
  }, [controller]);

  // A chat parses its messages again with every typed letter and streamed word, so the same card keeps arriving as a new
  // object. Only different data replaces what the person did here: filters, finished approvals, waiting confirmations.
  const cardData = useMemo(() => canonicalizeJson(card), [card]);
  const lastCardDataRef = useRef(cardData);
  useEffect(() => {
    if (cardData !== lastCardDataRef.current) {
      lastCardDataRef.current = cardData;
      if (card !== controller.getSnapshot().card) {
        isSyncingPropRef.current = true;
        try {
          controller.setCard(card);
        } finally {
          isSyncingPropRef.current = false;
        }
      }
    }
  }, [card, cardData, controller]);

  const View = getView(snapshot.card.entity);

  if (View !== undefined) {
    return (
      <View
        card={snapshot.card}
        busy={snapshot.busy}
        error={snapshot.error}
        patchQuery={controller.patchQuery}
        runAction={controller.runAction}
        confirmAction={controller.confirmAction}
      />
    );
  }

  return (
    <TalvyWebComponentFallback
      client={client}
      card={snapshot.card}
      onCardChange={controller.setCard}
    />
  );
}
