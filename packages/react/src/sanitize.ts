import type { CardDescriptor } from "@talvy/core/client";

type CardPendingConfirmation = NonNullable<CardDescriptor["pendingConfirmation"]>;

const MAX_SANITIZE_DEPTH = 32;
const MAX_STRING_LENGTH = 65_536;
const DANGEROUS_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const EMBEDDING_CHARACTERS = /[\u202A-\u202E]/gu;
const ISOLATE_CHARACTERS = /[\u2066-\u2069]/gu;
const CLOSE_ISOLATE = "\u2069";
const ASCII_CONTROL_CHARS = /[\u0000-\u001f\u007f]/g;
const HAS_ASCII_CONTROL_CHARS = /[\u0000-\u001f\u007f]/;
const UNSAFE_SCRIPT_SCHEME = /^(?:javascript|vbscript):/i;
const UNSAFE_DATA_URI = /^data:(?:\s*,|[^,;/]*[;/][^,]*,)/i;

/** Removes bidi overrides/embeddings and unmatched isolates while preserving closed isolates and RTL text. */
export function stripUnsafeBidi(text: string): string {
  const open: number[] = [];
  const closed = new Set<number>();
  for (const match of text.matchAll(ISOLATE_CHARACTERS)) {
    const index = match.index;
    if (match[0] !== CLOSE_ISOLATE) {
      open.push(index);
      continue;
    }
    const start = open.pop();
    if (start !== undefined) {
      closed.add(start).add(index);
    }
  }
  return text
    .replace(ISOLATE_CHARACTERS, (character, index: number) => (closed.has(index) ? character : ""))
    .replace(EMBEDDING_CHARACTERS, "");
}

function isUnsafeUrlString(value: string): boolean {
  const normalized = value.replace(ASCII_CONTROL_CHARS, "").trimStart();
  return UNSAFE_SCRIPT_SCHEME.test(normalized) || UNSAFE_DATA_URI.test(normalized);
}

function sanitizeString(value: string): string {
  const bounded = value.length > MAX_STRING_LENGTH ? value.slice(0, MAX_STRING_LENGTH) : value;
  const ordered = stripUnsafeBidi(bounded);
  return isUnsafeUrlString(ordered) ? "" : ordered;
}

function sanitizeValue(value: unknown, depth: number, seen: WeakSet<object>): unknown {
  if (value === null || value === undefined || typeof value === "boolean") {
    return value;
  }
  if (typeof value === "string") {
    return sanitizeString(value);
  }
  if (typeof value === "number") {
    return Number.isFinite(value) ? value : null;
  }
  if (typeof value !== "object") {
    return null;
  }
  if (depth >= MAX_SANITIZE_DEPTH) {
    return "[Truncated]";
  }
  if (seen.has(value)) {
    return "[Circular]";
  }

  seen.add(value);
  try {
    if (Array.isArray(value)) {
      return value.map((item) => sanitizeValue(item, depth + 1, seen));
    }

    const sanitized: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value)) {
      if (DANGEROUS_KEYS.has(key) || entry === undefined) {
        continue;
      }
      const safeKey = sanitizeString(key);
      if (safeKey === "" || DANGEROUS_KEYS.has(safeKey)) {
        continue;
      }
      sanitized[safeKey] = sanitizeValue(entry, depth + 1, seen);
    }
    return sanitized;
  } finally {
    seen.delete(value);
  }
}

function sanitizeRecord(
  record: Readonly<Record<string, unknown>>,
  seen: WeakSet<object>,
): Record<string, unknown> {
  const sanitized = sanitizeValue(record, 0, seen);
  if (typeof sanitized === "object" && sanitized !== null && !Array.isArray(sanitized)) {
    return sanitized as Record<string, unknown>;
  }
  return {};
}

function sanitizeApprovalUrl(value: unknown): string | undefined {
  if (typeof value !== "string") {
    return undefined;
  }
  const bounded = value.length > MAX_STRING_LENGTH ? value.slice(0, MAX_STRING_LENGTH) : value;
  const cleaned = stripUnsafeBidi(bounded).trim();
  if (
    cleaned === "" ||
    HAS_ASCII_CONTROL_CHARS.test(cleaned) ||
    cleaned.includes("\\") ||
    isUnsafeUrlString(cleaned)
  ) {
    return undefined;
  }
  if (cleaned.startsWith("/")) {
    return cleaned.startsWith("//") ? undefined : cleaned;
  }
  try {
    const parsed = new URL(cleaned);
    if (
      (parsed.protocol !== "http:" && parsed.protocol !== "https:") ||
      parsed.username !== "" ||
      parsed.password !== ""
    ) {
      return undefined;
    }
    return parsed.href;
  } catch {
    return undefined;
  }
}

function sanitizePendingConfirmation(
  pending: CardPendingConfirmation,
): CardPendingConfirmation {
  const approvalUrl = sanitizeApprovalUrl(pending.approvalUrl);
  return {
    confirmationId: typeof pending.confirmationId === "string" ? sanitizeString(pending.confirmationId) : "",
    entity: typeof pending.entity === "string" ? sanitizeString(pending.entity) : "",
    action: typeof pending.action === "string" ? sanitizeString(pending.action) : "",
    summary: typeof pending.summary === "string" ? sanitizeString(pending.summary) : "",
    ids: Array.isArray(pending.ids)
      ? pending.ids.map((id) => (typeof id === "string" ? sanitizeString(id) : id))
      : [],
    total: pending.total,
    expiresAt: typeof pending.expiresAt === "string" ? sanitizeString(pending.expiresAt) : "",
    ...(approvalUrl !== undefined ? { approvalUrl } : {}),
  };
}

type CardDiscoveryAction = NonNullable<CardDescriptor["actions"]>[number];

function sanitizeDiscoveryAction(
  action: CardDiscoveryAction,
  seen: WeakSet<object>,
): CardDiscoveryAction {
  const paramsSchema =
    typeof action.paramsSchema === "object" &&
    action.paramsSchema !== null &&
    !Array.isArray(action.paramsSchema)
      ? sanitizeRecord(action.paramsSchema, seen)
      : {};
  return {
    ...action,
    name: typeof action.name === "string" ? sanitizeString(action.name) : "",
    ...(typeof action.description === "string"
      ? { description: sanitizeString(action.description) }
      : {}),
    paramsSchema,
  };
}

function sanitizeAggregate(
  aggregate: CardDescriptor["aggregate"],
): CardDescriptor["aggregate"] {
  if (
    typeof aggregate !== "object" ||
    aggregate === null ||
    aggregate.kind === "count"
  ) {
    return aggregate;
  }
  return {
    ...aggregate,
    field: typeof aggregate.field === "string" ? sanitizeString(aggregate.field) : "",
  };
}

export function sanitizeCardDescriptor<TRow>(
  card: CardDescriptor<TRow>,
): CardDescriptor<TRow> {
  const seen = new WeakSet<object>();
  const rows = Array.isArray(card.rows)
    ? card.rows.map((row) => sanitizeValue(row, 0, seen) as TRow)
    : [];
  const ids = Array.isArray(card.ids)
    ? card.ids.map((id) => (typeof id === "string" ? sanitizeString(id) : id))
    : [];
  const query =
    typeof card.query === "object" && card.query !== null && !Array.isArray(card.query)
      ? sanitizeRecord(card.query, seen)
      : {};
  const aggregate =
    card.aggregate !== undefined ? sanitizeAggregate(card.aggregate) : card.aggregate;
  const actions = Array.isArray(card.actions)
    ? card.actions.map((action) => sanitizeDiscoveryAction(action, seen))
    : undefined;

  return {
    ...card,
    entity: typeof card.entity === "string" ? sanitizeString(card.entity) : "",
    query,
    rows,
    ids,
    aggregate,
    ...(typeof card.ref === "string" ? { ref: sanitizeString(card.ref) } : {}),
    ...(card.pendingConfirmation !== undefined
      ? { pendingConfirmation: sanitizePendingConfirmation(card.pendingConfirmation) }
      : {}),
    ...(actions !== undefined ? { actions } : {}),
  };
}

function canonicalizeNode(value: unknown, depth: number, seen: WeakSet<object>): string {
  if (value === null) {
    return "null";
  }
  if (typeof value === "string" || typeof value === "boolean") {
    return JSON.stringify(value);
  }
  if (typeof value === "number") {
    return Number.isFinite(value) ? JSON.stringify(value) : "null";
  }
  if (typeof value !== "object") {
    return "null";
  }
  if (depth >= MAX_SANITIZE_DEPTH) {
    return '"[Truncated]"';
  }
  if (seen.has(value)) {
    return '"[Circular]"';
  }

  seen.add(value);
  try {
    if (Array.isArray(value)) {
      const items = value.map((item) =>
        item === undefined ? "null" : canonicalizeNode(item, depth + 1, seen),
      );
      return `[${items.join(",")}]`;
    }

    const sortedEntries = Object.entries(value)
      .filter(([key, entry]) => !DANGEROUS_KEYS.has(key) && entry !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    const entries = sortedEntries.map(
      ([key, entry]) => `${JSON.stringify(key)}:${canonicalizeNode(entry, depth + 1, seen)}`,
    );
    return `{${entries.join(",")}}`;
  } finally {
    seen.delete(value);
  }
}

export function safeCanonicalizeJson(value: unknown): string {
  return canonicalizeNode(value, 0, new WeakSet<object>());
}

export function safeStringifyCard(card: CardDescriptor): string {
  try {
    return JSON.stringify(card, null, 2);
  } catch {
    return safeCanonicalizeJson(card);
  }
}
