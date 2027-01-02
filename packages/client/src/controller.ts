import {
  TalvyPostCommitError,
  type ActionExecutionResult,
  type CardDescriptor,
  type EntityId,
} from "@talvy/core/client";
import { isReservedKey } from "./input.js";
import type { TalvyActionResponse } from "./protocol.js";
import type { TalvyActionInput, TalvyClient } from "./rpc.js";

export interface CardControllerSnapshot<TRow = Record<string, unknown>> {
  readonly card: CardDescriptor<TRow>;
  readonly busy: boolean;
  readonly error: string | null;
}

export interface CardActionInput {
  readonly ids?: readonly EntityId[];
  readonly ref?: string;
  readonly params?: Readonly<Record<string, unknown>>;
}

export interface CardControllerOptions<TRow> {
  readonly parseRow: (row: Record<string, unknown>) => TRow;
}

export interface CardController<TRow = Record<string, unknown>> {
  getSnapshot(): CardControllerSnapshot<TRow>;
  subscribe(listener: () => void): () => void;
  setCard(next: CardDescriptor<TRow>): void;
  /**
   * Re-runs the card's query with `patch` merged in. A patch without `offset` returns to the first page, and an
   * empty patch refreshes the current one. For the next page, pass `{ offset: card.offset + card.count }`.
   */
  patchQuery(patch: Readonly<Record<string, unknown>>): Promise<CardDescriptor<TRow>>;
  runAction(action: string, input?: CardActionInput): Promise<ActionExecutionResult>;
  confirmAction(confirmationId: string): Promise<ActionExecutionResult>;
}

function formatErrorMessage(error: unknown): string {
  if (error instanceof Error) {
    return error.message;
  }
  return typeof error === "string" ? error : "Unexpected Talvy error";
}

function mergeQueryParams(
  current: Readonly<Record<string, unknown>>,
  patch: Readonly<Record<string, unknown>>,
): Record<string, unknown> {
  // An offset belongs to the filters and order it was read with. Changing those starts again at the first page.
  const keepsPage = Object.keys(patch).length === 0 || "offset" in patch;
  const merged: Record<string, unknown> = {
    ...current,
    ...(keepsPage ? {} : { offset: undefined }),
    ...patch,
  };
  const cleaned: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(merged)) {
    if (isReservedKey(key) || value === undefined || value === null || value === "") {
      continue;
    }
    cleaned[key] = value;
  }
  return cleaned;
}

function mapCardRows<TRow>(
  card: CardDescriptor<Record<string, unknown>>,
  parseRow: (row: Record<string, unknown>) => TRow,
): CardDescriptor<TRow> {
  return {
    ...card,
    rows: card.rows.map(parseRow),
  };
}

function withoutPendingConfirmation<TRow>(
  card: CardDescriptor<TRow>,
): CardDescriptor<TRow> {
  if (card.pendingConfirmation === undefined) {
    return card;
  }
  const { pendingConfirmation: _removed, ...rest } = card;
  return rest;
}

function createCardControllerInternal<TRow>(
  client: TalvyClient,
  initialCard: CardDescriptor<TRow>,
  parseRow: (row: Record<string, unknown>) => TRow,
): CardController<TRow> {
  const listeners = new Set<() => void>();
  const confirmations = new Map<string, Promise<ActionExecutionResult>>();
  let pendingCount = 0;
  let lastStarted = 0;
  let replacedThrough = 0;
  /** Queries up to this request answer with rows from before the card on screen. */
  let supersededUntil = 0;
  /** A write outcome warning stays until the person starts something new, whatever answers in between. */
  let writeWarning: string | null = null;

  let snapshot: CardControllerSnapshot<TRow> = Object.freeze({
    card: initialCard,
    busy: false,
    error: null,
  });

  function update(next: CardControllerSnapshot<TRow>): void {
    snapshot = Object.freeze(next);
    for (const listener of listeners) {
      listener();
    }
  }

  function startRequest(): number {
    const request = ++lastStarted;
    pendingCount += 1;
    writeWarning = null;
    update({
      card: snapshot.card,
      busy: true,
      error: null,
    });
    return request;
  }

  function finishRequest(
    nextCard: CardDescriptor<TRow>,
    error: string | null,
  ): void {
    pendingCount = Math.max(0, pendingCount - 1);
    update({
      card: nextCard,
      busy: pendingCount > 0,
      error: writeWarning ?? error,
    });
  }

  function applyActionResponse(
    { result, card: responseCard, approvalUrl }: TalvyActionResponse,
    confirmedId?: string,
  ): void {
    const resultCard =
      result.status === "executed" || result.status === "awaiting_human_confirmation"
        ? result.card
        : undefined;
    if (
      responseCard !== undefined ||
      resultCard !== undefined ||
      result.status === "outcome_unknown"
    ) {
      supersededUntil = lastStarted;
    }
    if (result.status === "outcome_unknown") {
      writeWarning = result.reason;
    }
    switch (result.status) {
      case "executed": {
        const updatedRaw = responseCard ?? result.card;
        const nextCard =
          updatedRaw !== undefined
            ? mapCardRows(updatedRaw, parseRow)
            : withoutPendingConfirmation(snapshot.card);
        finishRequest(nextCard, null);
        return;
      }
      case "awaiting_human_confirmation": {
        const updatedRaw = responseCard ?? result.card;
        const baseCard =
          updatedRaw !== undefined
            ? mapCardRows(updatedRaw, parseRow)
            : snapshot.card;
        const nextCard: CardDescriptor<TRow> = {
          ...baseCard,
          pendingConfirmation: approvalUrl === undefined
            ? result.confirmation
            : { ...result.confirmation, approvalUrl },
        };
        finishRequest(nextCard, null);
        return;
      }
      case "outcome_unknown":
      case "guard_rejected":
      case "no_match":
      case "ambiguous_match": {
        let nextCard =
          responseCard !== undefined
            ? mapCardRows(responseCard, parseRow)
            : snapshot.card;
        if (
          confirmedId !== undefined &&
          nextCard.pendingConfirmation?.confirmationId === confirmedId
        ) {
          nextCard = withoutPendingConfirmation(nextCard);
        }
        finishRequest(nextCard, result.reason);
        return;
      }
      default: {
        const _exhaustive: never = result;
        throw new Error(`Unhandled action status: ${String(_exhaustive)}`);
      }
    }
  }

  function getSnapshot(): CardControllerSnapshot<TRow> {
    return snapshot;
  }

  function subscribe(listener: () => void): () => void {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  }

  function setCard(next: CardDescriptor<TRow>): void {
    replacedThrough = supersededUntil = lastStarted;
    writeWarning = null;
    update({
      card: next,
      busy: snapshot.busy,
      error: null,
    });
  }

  async function patchQuery(
    patch: Readonly<Record<string, unknown>>,
  ): Promise<CardDescriptor<TRow>> {
    const nextParams = mergeQueryParams(snapshot.card.query, patch);
    const request = startRequest();
    try {
      const response = await client.query(snapshot.card.entity, nextParams);
      const nextCard = mapCardRows(response.card, parseRow);
      const isSuperseded = request <= supersededUntil;
      supersededUntil = Math.max(supersededUntil, request);
      finishRequest(isSuperseded ? snapshot.card : nextCard, isSuperseded ? snapshot.error : null);
      return nextCard;
    } catch (error) {
      finishRequest(snapshot.card, request <= supersededUntil ? snapshot.error : formatErrorMessage(error));
      throw error;
    }
  }

  async function runAction(
    action: string,
    input: CardActionInput = {},
  ): Promise<ActionExecutionResult> {
    const request: TalvyActionInput = {
      entity: snapshot.card.entity,
      action,
      ...(input.ids !== undefined ? { ids: input.ids } : {}),
      ...(input.ref !== undefined ? { ref: input.ref } : {}),
      ...(input.params !== undefined ? { params: input.params } : {}),
    };

    return executeAction(() => client.act(request));
  }

  function confirmAction(confirmationId: string): Promise<ActionExecutionResult> {
    const running = confirmations.get(confirmationId);
    if (running) return running;
    const pending = executeAction(() => client.confirm(confirmationId), confirmationId)
      .finally(() => confirmations.delete(confirmationId));
    confirmations.set(confirmationId, pending);
    return pending;
  }

  async function executeAction(
    send: () => Promise<TalvyActionResponse>,
    confirmationId?: string,
  ): Promise<ActionExecutionResult> {
    const id = startRequest();
    try {
      const response = await send();
      if (id <= replacedThrough) {
        finishRequest(snapshot.card, snapshot.error);
        return response.result;
      }
      applyActionResponse(response, confirmationId);
      return response.result;
    } catch (error) {
      if (id <= replacedThrough) {
        finishRequest(snapshot.card, snapshot.error);
      } else if (error instanceof TalvyPostCommitError) {
        supersededUntil = lastStarted;
        writeWarning = error.message;
        const card = confirmationId !== undefined && snapshot.card.pendingConfirmation?.confirmationId === confirmationId
          ? withoutPendingConfirmation(snapshot.card)
          : snapshot.card;
        finishRequest(card, error.message);
      } else {
        finishRequest(snapshot.card, formatErrorMessage(error));
      }
      throw error;
    }
  }

  return {
    getSnapshot,
    subscribe,
    setCard,
    patchQuery,
    runAction,
    confirmAction,
  };
}

export function createCardController(
  client: TalvyClient,
  initialCard: CardDescriptor<Record<string, unknown>>,
): CardController<Record<string, unknown>>;
export function createCardController<TRow>(
  client: TalvyClient,
  initialCard: CardDescriptor<TRow>,
  options: CardControllerOptions<TRow>,
): CardController<TRow>;
export function createCardController(
  client: TalvyClient,
  initialCard: CardDescriptor<unknown>,
  options?: CardControllerOptions<unknown>,
): CardController<unknown> {
  const parseRow =
    options?.parseRow ?? ((row: Record<string, unknown>): unknown => row);
  return createCardControllerInternal(client, initialCard, parseRow);
}
