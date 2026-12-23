import { TalvyError } from "./errors.js";
import type {
  LedgerMessageEntry,
  LedgerMutationEntry,
  LedgerSelectionEntry,
  LedgerSnapshot,
  SessionRecord,
  SessionStore,
  UiEventRecord,
} from "./store.js";
import type { SessionKey } from "./types.js";

const DEFAULT_COMPACTION_TURN_INTERVAL = 20;
const DEFAULT_COMPACTION_TOKEN_THRESHOLD = 12_000;
const DEFAULT_MAX_SELECTIONS = 6;
const DEFAULT_MAX_MUTATIONS = 20;
const DEFAULT_MAX_UI_EVENTS = 10;
const DEFAULT_MAX_PREVIEW_CHARS = 160;
const MAX_CLIP_DEPTH = 6;

const UI_EVENTS_OPEN_TAG = '<talvy_ui_events untrusted="true">';
const UI_EVENTS_CLOSE_TAG = "</talvy_ui_events>";
const SESSION_LEDGER_OPEN_TAG = '<talvy_session_ledger untrusted="true">';
const SESSION_LEDGER_CLOSE_TAG = "</talvy_session_ledger>";

export interface PromptMessage {
  readonly role: "system" | "user" | "assistant" | "tool";
  readonly content: string;
  readonly toolName?: string;
  readonly toolCallId?: string;
}

export interface LedgerConfig {
  readonly compactionTurnInterval?: number;
  readonly compactionTokenThreshold?: number;
  readonly maxSelections?: number;
  readonly maxMutations?: number;
  readonly maxUiEvents?: number;
  readonly maxPreviewChars?: number;
  readonly now?: () => number;
}

interface ResolvedLedgerConfig {
  readonly compactionTurnInterval: number;
  readonly compactionTokenThreshold: number;
  readonly maxSelections: number;
  readonly maxMutations: number;
  readonly maxUiEvents: number;
  readonly maxPreviewChars: number;
  readonly now: () => number;
}

export interface BuildPromptInput {
  readonly key: SessionKey;
  readonly systemPrompt: string;
  readonly userMessage: string;
}

export interface BuiltPrompt {
  readonly system: string;
  readonly messages: readonly PromptMessage[];
  readonly renderedUserMessage: string;
  readonly epoch: number;
  readonly nextTurn: number;
  readonly compacted: boolean;
  readonly uiEventsIncluded: number;
}

export interface LedgerToolCallInput {
  readonly toolName: string;
  readonly toolCallId?: string;
  readonly args?: Readonly<Record<string, unknown>>;
  readonly result?: unknown;
  readonly summary?: string;
  readonly isError?: boolean;
}

export interface RecordTurnInput {
  readonly key: SessionKey;
  readonly userMessage: string;
  readonly renderedUserMessage?: string;
  readonly assistantText: string;
  readonly toolCalls?: readonly LedgerToolCallInput[];
  readonly estimatedTokens?: number;
}

export interface SessionLedger {
  buildPrompt(input: BuildPromptInput): Promise<BuiltPrompt>;
  recordTurn(input: RecordTurnInput): Promise<SessionRecord>;
  getSnapshot(key: SessionKey): Promise<LedgerSnapshot>;
}

function assertPositiveInt(value: number, name: string): number {
  if (!Number.isInteger(value) || value < 1) {
    throw new TalvyError("INVALID_INPUT", `Ledger config "${name}" must be a positive integer`);
  }
  return value;
}

function resolveLedgerConfig(config?: LedgerConfig): ResolvedLedgerConfig {
  return {
    compactionTurnInterval: assertPositiveInt(
      config?.compactionTurnInterval ?? DEFAULT_COMPACTION_TURN_INTERVAL,
      "compactionTurnInterval",
    ),
    compactionTokenThreshold: assertPositiveInt(
      config?.compactionTokenThreshold ?? DEFAULT_COMPACTION_TOKEN_THRESHOLD,
      "compactionTokenThreshold",
    ),
    maxSelections: assertPositiveInt(
      config?.maxSelections ?? DEFAULT_MAX_SELECTIONS,
      "maxSelections",
    ),
    maxMutations: assertPositiveInt(
      config?.maxMutations ?? DEFAULT_MAX_MUTATIONS,
      "maxMutations",
    ),
    maxUiEvents: assertPositiveInt(
      config?.maxUiEvents ?? DEFAULT_MAX_UI_EVENTS,
      "maxUiEvents",
    ),
    maxPreviewChars: assertPositiveInt(
      config?.maxPreviewChars ?? DEFAULT_MAX_PREVIEW_CHARS,
      "maxPreviewChars",
    ),
    now: config?.now ?? Date.now,
  };
}

function clipString(value: string, maxChars: number): string {
  if (value.length <= maxChars) {
    return value;
  }
  if (maxChars <= 1) {
    return value.slice(0, maxChars);
  }
  return `${value.slice(0, maxChars - 1)}…`;
}

function clipUnknown(value: unknown, maxChars: number, depth = 0): unknown {
  if (typeof value === "string") {
    return clipString(value, maxChars);
  }
  if (value === null || typeof value !== "object") {
    return value;
  }
  if (depth >= MAX_CLIP_DEPTH) {
    return "[truncated]";
  }
  if (Array.isArray(value)) {
    return value.map((item) => clipUnknown(item, maxChars, depth + 1));
  }
  const clipped: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value)) {
    clipped[key] = clipUnknown(entry, maxChars, depth + 1);
  }
  return clipped;
}

function clipRecord(
  record: Readonly<Record<string, unknown>>,
  maxChars: number,
): Record<string, unknown> {
  const clipped: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(record)) {
    clipped[key] = clipUnknown(value, maxChars, 1);
  }
  return clipped;
}

function clipSelectionEntry(
  entry: LedgerSelectionEntry,
  maxChars: number,
): LedgerSelectionEntry {
  const clippedPreview =
    entry.preview !== undefined
      ? entry.preview.map((row) => clipRecord(row, maxChars))
      : undefined;

  return {
    turn: entry.turn,
    entity: clipString(entry.entity, maxChars),
    ...(entry.refId !== undefined ? { refId: clipString(entry.refId, maxChars) } : {}),
    filters: clipRecord(entry.filters, maxChars),
    ids: entry.ids.map((id) => (typeof id === "string" ? clipString(id, maxChars) : id)),
    count: entry.count,
    total: entry.total,
    ...(entry.offset !== undefined ? { offset: entry.offset } : {}),
    ...(entry.totalCount !== undefined ? { totalCount: entry.totalCount } : {}),
    aggregate: clipString(entry.aggregate, maxChars),
    ...(clippedPreview !== undefined ? { preview: clippedPreview } : {}),
  };
}

function clipMutationEntry(entry: LedgerMutationEntry, maxChars: number): LedgerMutationEntry {
  return {
    turn: entry.turn,
    receiptId: clipString(entry.receiptId, maxChars),
    entity: clipString(entry.entity, maxChars),
    action: clipString(entry.action, maxChars),
    ids: entry.ids.map((id) => (typeof id === "string" ? clipString(id, maxChars) : id)),
    total: entry.total,
    actor: entry.actor,
  };
}

function formatUiEventForPrompt(
  event: UiEventRecord,
  maxChars: number,
): Record<string, unknown> {
  return {
    entity: clipString(event.entity, maxChars),
    eventType: event.eventType,
    summary: clipRecord(event.summary, maxChars),
    createdAt: event.createdAt,
  };
}

function safeJsonForXmlTag(value: unknown): string {
  return JSON.stringify(value)
    .replaceAll("<", "\\u003c")
    .replaceAll(">", "\\u003e")
    .replaceAll("&", "\\u0026");
}

function formatUserMessageWithUiEvents(
  events: readonly UiEventRecord[],
  userMessage: string,
  maxChars: number,
): string {
  if (events.length === 0) {
    return userMessage;
  }
  const compactEvents = events.map((event) => formatUiEventForPrompt(event, maxChars));
  return `${UI_EVENTS_OPEN_TAG}\n${safeJsonForXmlTag(compactEvents)}\n${UI_EVENTS_CLOSE_TAG}\n\n${userMessage}`;
}

function formatMilestoneBlock(milestone: LedgerSnapshot): string {
  return `${SESSION_LEDGER_OPEN_TAG}\n${safeJsonForXmlTag(milestone)}\n${SESSION_LEDGER_CLOSE_TAG}`;
}

function formatToolSummary(toolCall: LedgerToolCallInput, maxChars: number): string {
  if (toolCall.summary !== undefined) {
    return clipString(toolCall.summary, maxChars);
  }
  const summaryPayload: Record<string, unknown> = {
    toolName: toolCall.toolName,
    ...(toolCall.isError === true ? { isError: true } : {}),
    ...(toolCall.result !== undefined
      ? { result: clipUnknown(toolCall.result, maxChars) }
      : {}),
  };
  return JSON.stringify(summaryPayload);
}

function toPromptMessage(entry: LedgerMessageEntry): PromptMessage {
  return {
    role: entry.role,
    content: entry.content,
    ...(entry.toolName !== undefined ? { toolName: entry.toolName } : {}),
    ...(entry.toolCallId !== undefined ? { toolCallId: entry.toolCallId } : {}),
  };
}

function estimateTokensFromChars(charCount: number): number {
  return Math.max(1, Math.ceil(charCount / 4));
}

async function compileSnapshot(
  store: SessionStore,
  key: SessionKey,
  epoch: number,
  upToTurn: number,
  config: ResolvedLedgerConfig,
): Promise<LedgerSnapshot> {
  const nowMs = config.now();

  const rawSelectionEntries = await store.listLedgerEntries(key, {
    kind: "selection",
    limit: config.maxSelections * 4,
  });

  const nonStaleSelectionsReversed: LedgerSelectionEntry[] = [];
  for (let i = rawSelectionEntries.length - 1; i >= 0; i -= 1) {
    if (nonStaleSelectionsReversed.length >= config.maxSelections) {
      break;
    }
    const entry = rawSelectionEntries[i];
    if (entry === undefined || entry.kind !== "selection") {
      continue;
    }
    if (entry.payload.refId !== undefined) {
      const ref = await store.getRef(key, entry.payload.refId);
      if (ref === null || ref.stale || ref.expiresAt <= nowMs) {
        continue;
      }
    }
    nonStaleSelectionsReversed.push(
      clipSelectionEntry(entry.payload, config.maxPreviewChars),
    );
  }
  const recentSelections = nonStaleSelectionsReversed.reverse();

  const rawMutationEntries = await store.listLedgerEntries(key, {
    kind: "mutation",
    limit: config.maxMutations,
  });
  const recentMutations: LedgerMutationEntry[] = [];
  for (const entry of rawMutationEntries) {
    if (entry.kind === "mutation") {
      recentMutations.push(clipMutationEntry(entry.payload, config.maxPreviewChars));
    }
  }

  const rawUiEvents = await store.listRecentUiEvents(key, config.maxUiEvents);
  const recentUiEvents = rawUiEvents.map((event) =>
    formatUiEventForPrompt(event, config.maxPreviewChars),
  );

  return {
    epoch,
    upToTurn,
    recentSelections,
    recentMutations,
    recentUiEvents,
  };
}

export function createLedger(store: SessionStore, config?: LedgerConfig): SessionLedger {
  const resolved = resolveLedgerConfig(config);

  const buildPrompt = async (input: BuildPromptInput): Promise<BuiltPrompt> => {
    let session = await store.getOrCreateSession(input.key);
    let compacted = false;

    const turnsInEpoch = session.currentTurn - session.epochStartTurn;
    const needsCompaction =
      turnsInEpoch >= resolved.compactionTurnInterval ||
      session.epochTokensEst >= resolved.compactionTokenThreshold;

    if (needsCompaction) {
      const milestone = await compileSnapshot(
        store,
        input.key,
        session.currentEpoch,
        session.currentTurn,
        resolved,
      );
      const nextEpoch = session.currentEpoch + 1;
      session = await store.updateSession(input.key, {
        currentEpoch: nextEpoch,
        epochStartTurn: session.currentTurn,
        epochTokensEst: 0,
        milestone,
      });
      compacted = true;
    }

    const nextTurn = session.currentTurn + 1;
    const messages: PromptMessage[] = [{ role: "system", content: input.systemPrompt }];

    // Freeze the milestone at message index 1 so the entire epoch prefix remains KV-cacheable.
    if (session.milestone !== null) {
      messages.push({
        role: "user",
        content: formatMilestoneBlock(session.milestone),
      });
    }

    const epochEntries = await store.listLedgerEntries(input.key, {
      epoch: session.currentEpoch,
      kind: "message",
    });
    for (const entry of epochEntries) {
      if (entry.kind === "message") {
        messages.push(toPromptMessage(entry.payload));
      }
    }

    const pendingUiEvents = await store.consumePendingUiEvents(input.key, nextTurn);
    const newestUserContent = formatUserMessageWithUiEvents(
      pendingUiEvents,
      input.userMessage,
      resolved.maxPreviewChars,
    );
    messages.push({ role: "user", content: newestUserContent });

    return {
      system: input.systemPrompt,
      messages,
      renderedUserMessage: newestUserContent,
      epoch: session.currentEpoch,
      nextTurn,
      compacted,
      uiEventsIncluded: pendingUiEvents.length,
    };
  };

  const recordTurn = async (input: RecordTurnInput): Promise<SessionRecord> => {
    const session = await store.getOrCreateSession(input.key);
    const turn = session.currentTurn + 1;

    // Prefer the exact renderedUserMessage returned by buildPrompt so stored history matches the sent KV prefix byte-for-byte without sniffing user text.
    let storedUserContent: string;
    if (input.renderedUserMessage !== undefined) {
      storedUserContent = input.renderedUserMessage;
    } else {
      const recentEvents = await store.listRecentUiEvents(
        input.key,
        Math.max(resolved.maxUiEvents, 1000),
      );
      const turnEvents = recentEvents.filter((event) => event.consumedAtTurn === turn);
      storedUserContent =
        turnEvents.length > 0
          ? formatUserMessageWithUiEvents(
              turnEvents,
              input.userMessage,
              resolved.maxPreviewChars,
            )
          : input.userMessage;
    }

    let totalChars = storedUserContent.length + input.assistantText.length;

    await store.appendLedgerEntry(input.key, {
      epoch: session.currentEpoch,
      turn,
      kind: "message",
      payload: {
        role: "user",
        content: storedUserContent,
      },
    });

    if (input.toolCalls !== undefined) {
      for (const toolCall of input.toolCalls) {
        const content = formatToolSummary(toolCall, resolved.maxPreviewChars);
        totalChars += content.length;
        await store.appendLedgerEntry(input.key, {
          epoch: session.currentEpoch,
          turn,
          kind: "message",
          payload: {
            role: "tool",
            content,
            toolName: toolCall.toolName,
            ...(toolCall.toolCallId !== undefined ? { toolCallId: toolCall.toolCallId } : {}),
          },
        });
      }
    }

    await store.appendLedgerEntry(input.key, {
      epoch: session.currentEpoch,
      turn,
      kind: "message",
      payload: {
        role: "assistant",
        content: input.assistantText,
      },
    });

    const tokenDelta =
      input.estimatedTokens !== undefined
        ? Math.max(0, Math.trunc(input.estimatedTokens))
        : estimateTokensFromChars(totalChars);

    return store.updateSession(input.key, {
      currentTurn: turn,
      epochTokensEst: session.epochTokensEst + tokenDelta,
    });
  };

  const getSnapshot = async (key: SessionKey): Promise<LedgerSnapshot> => {
    const session = await store.getOrCreateSession(key);
    return compileSnapshot(store, key, session.currentEpoch, session.currentTurn, resolved);
  };

  return {
    buildPrompt,
    recordTurn,
    getSnapshot,
  };
}
