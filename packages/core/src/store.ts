import { TalvyError } from "./errors.js";
import { z } from "zod";
import {
  entityIdSchema,
  executionActorSchema,
  type EntityId,
  type ExecutionActor,
  type SessionKey,
} from "./types.js";
import type { UiState, UiStateMethods } from "./ui-state.js";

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
  /** Present on pages after the first one. */
  readonly offset?: number;
  readonly totalCount?: number;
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
  /** Present when nobody knows whether the service did all of it. Without it, the action ran. */
  readonly outcome?: "unknown";
}

export interface LedgerSnapshot {
  readonly epoch: number;
  readonly upToTurn: number;
  readonly recentSelections: readonly LedgerSelectionEntry[];
  readonly recentMutations: readonly LedgerMutationEntry[];
  readonly recentUiEvents: readonly Readonly<Record<string, unknown>>[];
  /** Absent when the session has no UI state, and in snapshots stored before v0.4. */
  readonly uiState?: UiState;
}

/** Stores parse persisted JSON with these schemas. A field missing from its schema fails to compile here. */
type SchemaShape<T> = Readonly<Record<keyof T, z.ZodType>>;

const jsonRecordSchema = z.record(z.string(), z.unknown());

export const ledgerMessageEntrySchema: z.ZodType<LedgerMessageEntry> = z.strictObject({
  role: z.enum(["user", "assistant", "tool"]),
  content: z.string(),
  toolName: z.string().exactOptional(),
  toolCallId: z.string().exactOptional(),
} satisfies SchemaShape<LedgerMessageEntry>);

export const ledgerSelectionEntrySchema: z.ZodType<LedgerSelectionEntry> = z.strictObject({
  turn: z.number().int(),
  entity: z.string(),
  refId: z.string().exactOptional(),
  filters: jsonRecordSchema,
  ids: z.array(entityIdSchema),
  count: z.number().int(),
  total: z.number().nullable(),
  offset: z.number().int().exactOptional(),
  totalCount: z.number().int().exactOptional(),
  aggregate: z.string(),
  preview: z.array(jsonRecordSchema).exactOptional(),
} satisfies SchemaShape<LedgerSelectionEntry>);

export const ledgerMutationEntrySchema: z.ZodType<LedgerMutationEntry> = z.strictObject({
  turn: z.number().int(),
  receiptId: z.string(),
  entity: z.string(),
  action: z.string(),
  ids: z.array(entityIdSchema),
  total: z.number().nullable(),
  actor: executionActorSchema,
  outcome: z.literal("unknown").exactOptional(),
} satisfies SchemaShape<LedgerMutationEntry>);

export const ledgerSnapshotSchema: z.ZodType<LedgerSnapshot> = z.strictObject({
  epoch: z.number().int(),
  upToTurn: z.number().int(),
  recentSelections: z.array(ledgerSelectionEntrySchema),
  recentMutations: z.array(ledgerMutationEntrySchema),
  recentUiEvents: z.array(jsonRecordSchema),
  uiState: jsonRecordSchema.exactOptional(),
} satisfies SchemaShape<LedgerSnapshot>);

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

const SCOPED_REF_PREFIX = "s:";

/** Computes a compact, collision-resistant storage prefix binding a short session ref (`r1`) to one SessionKey. */
export async function sessionRefScopePrefix(key: SessionKey): Promise<string> {
  const raw = `${key.tenantId.length}:${key.tenantId}|${key.userId.length}:${key.userId}|${key.sessionId.length}:${key.sessionId}`;
  const encoded = new TextEncoder().encode(raw);
  const digest = await globalThis.crypto.subtle.digest("SHA-256", encoded);
  const bytes = new Uint8Array(digest).subarray(0, 16);
  let hex = "";
  for (const byte of bytes) {
    hex += byte.toString(16).padStart(2, "0");
  }
  return `${SCOPED_REF_PREFIX}${hex}:`;
}

/** Encodes a short session handle (`r1`) into a globally unique DB primary key (<= 45 chars, MySQL VARCHAR(191)-safe). */
export async function encodeScopedRefId(key: SessionKey, shortRef: string): Promise<string> {
  return `${await sessionRefScopePrefix(key)}${shortRef}`;
}

/** Extracts the short public ref handle (`r1`) from a stored ref primary key, preserving legacy `ref_<uuid>` values. */
export function decodeScopedRefId(storedRefId: string): string {
  if (!storedRefId.startsWith(SCOPED_REF_PREFIX)) {
    return storedRefId;
  }
  const lastColon = storedRefId.lastIndexOf(":");
  return lastColon >= SCOPED_REF_PREFIX.length ? storedRefId.slice(lastColon + 1) : storedRefId;
}

/** Picks the next unused short session ref sequence number (`1`, `2`, ...) from existing stored ref IDs for a session. */
export function nextShortRefSequence(storedRefIds: readonly string[]): number {
  let maxNum = 0;
  for (const stored of storedRefIds) {
    const publicId = decodeScopedRefId(stored);
    if (/^r\d+$/.test(publicId)) {
      const parsed = Number(publicId.slice(1));
      if (Number.isSafeInteger(parsed) && parsed > maxNum) {
        maxNum = parsed;
      }
    }
  }
  return maxNum + 1;
}

export function formatShortRef(sequence: number): string {
  return `r${sequence}`;
}

/** Implement the three UI state methods with createUiStateMethods, which applies the shared limits. */
export interface SessionStore extends UiStateMethods {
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
  pruneExpired(options: { readonly olderThanMs: number }): Promise<void>;
  cancelPendingConfirmation(key: SessionKey, confirmationId: string, nowMs?: number): Promise<ConsumeConfirmationResult>;
  consumeConfirmation(
    key: SessionKey,
    confirmationId: string,
    nowMs?: number,
  ): Promise<ConsumeConfirmationResult>;
}

export function pruneCutoff(now: number, olderThanMs: number): number {
  if (!Number.isSafeInteger(olderThanMs) || olderThanMs < 0) {
    throw new TalvyError("INVALID_INPUT", "olderThanMs must be a nonnegative integer");
  }
  return now - olderThanMs;
}

/** Keep one empty row per scope so an old ref can never select a different row after a restart. */
export async function pruneStoredRefs(
  expired: readonly string[],
  scrub: (ids: string[]) => Promise<unknown>,
  remove: (ids: string[]) => Promise<unknown>,
): Promise<void> {
  const latest = new Map<string, string>();
  const discard: string[] = [];
  for (const id of expired) {
    const match = /^(s:[a-f0-9]+:)r(\d+)$/.exec(id);
    const prefix = match?.[1];
    if (!prefix) {
      discard.push(id);
      continue;
    }
    const previous = latest.get(prefix);
    if (!previous || previous.length < id.length || (previous.length === id.length && previous < id)) {
      if (previous) discard.push(previous);
      latest.set(prefix, id);
    } else {
      discard.push(id);
    }
  }
  const markers = [...latest.values()];
  for (let i = 0; i < markers.length; i += 400) await scrub(markers.slice(i, i + 400));
  for (let i = 0; i < discard.length; i += 400) await remove(discard.slice(i, i + 400));
}

export function idleSessions(candidates: readonly SessionKey[], active: readonly SessionKey[]): SessionKey[] {
  const id = (key: SessionKey) => JSON.stringify([key.tenantId, key.userId, key.sessionId]);
  const keep = new Set(active.map(id));
  return candidates.filter((key) => !keep.has(id(key)));
}
