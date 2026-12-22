import type { EntityId, ExecutionActor, SessionKey } from "./types.js";

export interface LedgerMessageEntry {
  readonly role: "user" | "assistant" | "tool";
  readonly content: string;
  readonly toolName?: string;
  readonly toolCallId?: string;
}

export interface LedgerSelectionEntry {
  readonly turn: number;
  readonly entity: string;
  readonly refId?: string;
  readonly filters: Readonly<Record<string, unknown>>;
  readonly ids: readonly EntityId[];
  readonly count: number;
  readonly total: number | null;
  readonly aggregate: string;
  readonly preview?: readonly Readonly<Record<string, unknown>>[];
}

export interface LedgerMutationEntry {
  readonly turn: number;
  readonly receiptId: string;
  readonly entity: string;
  readonly action: string;
  readonly ids: readonly EntityId[];
  readonly total: number | null;
  readonly actor: ExecutionActor;
}

export interface LedgerSnapshot {
  readonly epoch: number;
  readonly upToTurn: number;
  readonly recentSelections: readonly LedgerSelectionEntry[];
  readonly recentMutations: readonly LedgerMutationEntry[];
  readonly recentUiEvents: readonly Readonly<Record<string, unknown>>[];
}

export interface SessionRecord {
  readonly tenantId: string;
  readonly userId: string;
  readonly sessionId: string;
  readonly currentTurn: number;
  readonly currentEpoch: number;
  readonly epochStartTurn: number;
  readonly epochTokensEst: number;
  readonly milestone: LedgerSnapshot | null;
  readonly updatedAt: number;
}

export interface SelectionRefRecord {
  readonly refId: string;
  readonly entity: string;
  readonly ids: readonly EntityId[];
  readonly query: Readonly<Record<string, unknown>>;
  readonly stale: boolean;
  readonly createdTurn: number;
  readonly expiresAt: number;
}

export type LedgerEntryRecord =
  | {
      readonly id: string;
      readonly epoch: number;
      readonly turn: number;
      readonly kind: "message";
      readonly payload: LedgerMessageEntry;
      readonly createdAt: number;
    }
  | {
      readonly id: string;
      readonly epoch: number;
      readonly turn: number;
      readonly kind: "selection";
      readonly payload: LedgerSelectionEntry;
      readonly createdAt: number;
    }
  | {
      readonly id: string;
      readonly epoch: number;
      readonly turn: number;
      readonly kind: "mutation";
      readonly payload: LedgerMutationEntry;
      readonly createdAt: number;
    };

export type LedgerEntryInput =
  | {
      readonly epoch: number;
      readonly turn: number;
      readonly kind: "message";
      readonly payload: LedgerMessageEntry;
    }
  | {
      readonly epoch: number;
      readonly turn: number;
      readonly kind: "selection";
      readonly payload: LedgerSelectionEntry;
    }
  | {
      readonly epoch: number;
      readonly turn: number;
      readonly kind: "mutation";
      readonly payload: LedgerMutationEntry;
    };

export interface UiEventRecord {
  readonly id: string;
  readonly entity: string;
  readonly eventType: "query" | "expand" | "action" | "confirm";
  readonly summary: Readonly<Record<string, unknown>>;
  readonly consumedAtTurn: number | null;
  readonly createdAt: number;
}

export type ConfirmationStatus = "pending" | "consumed" | "expired" | "cancelled";

export interface PendingConfirmationRecord {
  readonly confirmationId: string;
  readonly tenantId: string;
  readonly userId: string;
  readonly sessionId: string;
  readonly entity: string;
  readonly action: string;
  readonly ids: readonly EntityId[];
  readonly params: Readonly<Record<string, unknown>>;
  readonly payloadHash: string;
  readonly summary: string;
  readonly status: ConfirmationStatus;
  readonly expiresAt: number;
  readonly consumedAt: number | null;
  readonly createdAt: number;
}

export type ConsumeConfirmationResult =
  | { readonly ok: true; readonly record: PendingConfirmationRecord }
  | {
      readonly ok: false;
      readonly reason: "not_found" | "expired" | "already_consumed" | "cancelled";
    };

export type SessionUpdatePatch = Partial<
  Pick<
    SessionRecord,
    "currentTurn" | "currentEpoch" | "epochStartTurn" | "epochTokensEst" | "milestone"
  >
>;

export interface SaveRefInput {
  readonly entity: string;
  readonly ids: readonly EntityId[];
  readonly query: Readonly<Record<string, unknown>>;
  readonly createdTurn: number;
  readonly ttlMs: number;
}

export interface ListLedgerEntriesOptions {
  readonly epoch?: number;
  readonly kind?: LedgerEntryRecord["kind"];
  readonly limit?: number;
}

export interface AppendUiEventInput {
  readonly entity: string;
  readonly eventType: UiEventRecord["eventType"];
  readonly summary: Readonly<Record<string, unknown>>;
}

export interface CreateConfirmationInput {
  readonly entity: string;
  readonly action: string;
  readonly ids: readonly EntityId[];
  readonly params: Readonly<Record<string, unknown>>;
  readonly payloadHash: string;
  readonly summary: string;
  readonly ttlMs: number;
}

export interface SessionStore {
  getOrCreateSession(key: SessionKey): Promise<SessionRecord>;
  updateSession(key: SessionKey, patch: SessionUpdatePatch): Promise<SessionRecord>;
  saveRef(key: SessionKey, input: SaveRefInput): Promise<SelectionRefRecord>;
  getRef(key: SessionKey, refId: string): Promise<SelectionRefRecord | null>;
  invalidateRefs(key: SessionKey, entity?: string): Promise<void>;
  appendLedgerEntry(key: SessionKey, entry: LedgerEntryInput): Promise<LedgerEntryRecord>;
  listLedgerEntries(
    key: SessionKey,
    options: ListLedgerEntriesOptions,
  ): Promise<readonly LedgerEntryRecord[]>;
  appendUiEvent(key: SessionKey, input: AppendUiEventInput): Promise<UiEventRecord>;
  consumePendingUiEvents(key: SessionKey, turn: number): Promise<readonly UiEventRecord[]>;
  listRecentUiEvents(key: SessionKey, limit: number): Promise<readonly UiEventRecord[]>;
  createConfirmation(
    key: SessionKey,
    input: CreateConfirmationInput,
  ): Promise<PendingConfirmationRecord>;
  getConfirmation(
    key: SessionKey,
    confirmationId: string,
  ): Promise<PendingConfirmationRecord | null>;
  consumeConfirmation(
    key: SessionKey,
    confirmationId: string,
    nowMs?: number,
  ): Promise<ConsumeConfirmationResult>;
}
