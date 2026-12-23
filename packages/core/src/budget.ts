import { TalvyError } from "./errors.js";
import type { ExpandToolResult, SelectToolResult } from "./runtime.js";
import type { EntityId } from "./types.js";

const MAX_STRING_CLIP_CHARS = 120;
const MAX_CLIP_DEPTH = 6;
const SELECT_TRUNCATION_HINT =
  "Use narrower filters or smaller limit to inspect remaining records.";
const EXPAND_TRUNCATION_HINT =
  "Request fewer parent IDs, fewer relations, or a smaller limitPerParent to inspect remaining records.";

export type TokenEstimator = (text: string) => number;

export function defaultEstimateTokens(text: string): number {
  return Math.ceil(text.length / 3.5);
}

export interface OptimizationConfig {
  readonly maxResponseTokens?: number;
  readonly deduplicate?: boolean;
  readonly estimateTokens?: TokenEstimator;
}

export interface TruncationInfo {
  readonly shownIds: number;
  readonly totalIds: number;
  readonly hint: string;
}

export interface BudgetSelectOutputInput {
  readonly output: SelectToolResult;
  readonly maxResponseTokens?: number;
  readonly estimateTokens?: TokenEstimator;
  readonly seenRowFingerprints?: ReadonlyMap<string, string>;
  readonly rowFingerprints?: ReadonlyMap<string, string>;
}

export interface BudgetExpandOutputInput {
  readonly output: ExpandToolResult;
  readonly maxResponseTokens?: number;
  readonly estimateTokens?: TokenEstimator;
}

function assertPositiveInt(value: number, name: string): number {
  if (!Number.isInteger(value) || value < 1) {
    throw new TalvyError("INVALID_INPUT", `Budget option "${name}" must be a positive integer`);
  }
  return value;
}

function canonicalizeJson(value: unknown): string {
  if (value === null) {
    return "null";
  }
  if (typeof value === "string" || typeof value === "boolean") {
    return JSON.stringify(value);
  }
  if (typeof value === "number") {
    return Number.isFinite(value) ? JSON.stringify(value) : "null";
  }
  if (Array.isArray(value)) {
    const items = value.map((item) => (item === undefined ? "null" : canonicalizeJson(item)));
    return `[${items.join(",")}]`;
  }
  if (typeof value === "object") {
    const record: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value)) {
      if (entry !== undefined) {
        record[key] = entry;
      }
    }
    const keys = Object.keys(record).sort();
    const entries = keys.map((key) => `${JSON.stringify(key)}:${canonicalizeJson(record[key])}`);
    return `{${entries.join(",")}}`;
  }
  return "null";
}

export function fingerprintRow(row: Readonly<Record<string, unknown>>): string {
  return canonicalizeJson(row);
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

function clipUnknownStrings(value: unknown, maxChars: number, depth = 0): unknown {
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
    return value.map((item) => clipUnknownStrings(item, maxChars, depth + 1));
  }
  const clipped: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value)) {
    clipped[key] = clipUnknownStrings(entry, maxChars, depth + 1);
  }
  return clipped;
}

function clipRecordStrings(
  record: Readonly<Record<string, unknown>>,
  maxChars: number,
): Record<string, unknown> {
  const clipped: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(record)) {
    clipped[key] = clipUnknownStrings(value, maxChars, 1);
  }
  return clipped;
}

function estimateSelectTokens(
  output: SelectToolResult,
  estimateTokens: TokenEstimator,
): number {
  const { _talvyCard: _card, ...llmFacing } = output;
  return estimateTokens(JSON.stringify(llmFacing));
}

function estimateExpandTokens(
  output: ExpandToolResult,
  estimateTokens: TokenEstimator,
): number {
  const { _talvyCard: _card, ...llmFacing } = output;
  return estimateTokens(JSON.stringify(llmFacing));
}

function resolvePreviewRowId(
  row: Readonly<Record<string, unknown>>,
  index: number,
  ids: readonly EntityId[],
  rowFingerprints: ReadonlyMap<string, string>,
): EntityId | undefined {
  const rawId = Object.prototype.hasOwnProperty.call(row, "id") ? row["id"] : undefined;
  if (
    (typeof rawId === "string" || typeof rawId === "number") &&
    rowFingerprints.has(String(rawId))
  ) {
    return rawId;
  }
  const positionalId = ids[index];
  if (positionalId !== undefined && rowFingerprints.has(String(positionalId))) {
    return positionalId;
  }
  return undefined;
}

/** Points at the first hidden record. With nothing shown, that offset would repeat the same truncated page. */
function selectTruncationHint(offset: number | undefined, shownIds: number): string {
  return offset === undefined || shownIds === 0
    ? SELECT_TRUNCATION_HINT
    : `Repeat the query with offset ${offset + shownIds} to get the remaining records.`;
}

export function budgetSelectOutput(input: BudgetSelectOutputInput): SelectToolResult {
  const maxResponseTokens =
    input.maxResponseTokens !== undefined
      ? assertPositiveInt(input.maxResponseTokens, "maxResponseTokens")
      : undefined;
  const estimateTokens = input.estimateTokens ?? defaultEstimateTokens;

  let current: SelectToolResult = input.output;

  if (
    input.seenRowFingerprints !== undefined &&
    input.rowFingerprints !== undefined &&
    current.preview !== undefined &&
    current.preview.length > 0
  ) {
    const seenMap = input.seenRowFingerprints;
    const currentMap = input.rowFingerprints;
    let changed = false;

    const dedupedPreview = current.preview.map((row, index) => {
      const resolvedId = resolvePreviewRowId(row, index, current.ids, currentMap);
      if (resolvedId === undefined) {
        return row;
      }
      const idKey = String(resolvedId);
      const currentFp = currentMap.get(idKey);
      const seenFp = seenMap.get(idKey);
      if (currentFp !== undefined && seenFp !== undefined && currentFp === seenFp) {
        changed = true;
        return { id: resolvedId, _seen: true };
      }
      return row;
    });

    if (changed) {
      current = {
        ...current,
        preview: dedupedPreview,
      };
    }
  }

  if (maxResponseTokens === undefined) {
    return current;
  }

  if (estimateSelectTokens(current, estimateTokens) <= maxResponseTokens) {
    return current;
  }

  if (current.preview !== undefined && current.preview.length > 0) {
    const clippedPreview = current.preview.map((row) =>
      clipRecordStrings(row, MAX_STRING_CLIP_CHARS),
    );
    current = {
      ...current,
      preview: clippedPreview,
    };

    if (estimateSelectTokens(current, estimateTokens) <= maxResponseTokens) {
      return current;
    }

    for (let keep = clippedPreview.length - 1; keep >= 0; keep -= 1) {
      const candidate: SelectToolResult = {
        ...current,
        preview: clippedPreview.slice(0, keep),
      };
      if (estimateSelectTokens(candidate, estimateTokens) <= maxResponseTokens) {
        return candidate;
      }
    }

    const { preview: _droppedPreview, ...withoutPreview } = current;
    current = withoutPreview;
    if (estimateSelectTokens(current, estimateTokens) <= maxResponseTokens) {
      return current;
    }
  }

  const totalIds = current.ids.length;
  if (totalIds === 0) {
    return current;
  }

  const truncateTo = (shownIds: number): SelectToolResult => ({
    ...current,
    ids: current.ids.slice(0, shownIds),
    truncated: {
      shownIds,
      totalIds,
      hint: selectTruncationHint(current.offset, shownIds),
    },
  });

  let low = 0;
  let high = totalIds - 1;
  let best: SelectToolResult | undefined;

  while (low <= high) {
    const mid = Math.floor((low + high) / 2);
    const candidate = truncateTo(mid);
    if (estimateSelectTokens(candidate, estimateTokens) <= maxResponseTokens) {
      best = candidate;
      low = mid + 1;
    } else {
      high = mid - 1;
    }
  }

  return best ?? truncateTo(0);
}

export function budgetExpandOutput(input: BudgetExpandOutputInput): ExpandToolResult {
  const maxResponseTokens =
    input.maxResponseTokens !== undefined
      ? assertPositiveInt(input.maxResponseTokens, "maxResponseTokens")
      : undefined;
  const estimateTokens = input.estimateTokens ?? defaultEstimateTokens;

  let current: ExpandToolResult = input.output;
  if (maxResponseTokens === undefined) {
    return current;
  }

  if (estimateExpandTokens(current, estimateTokens) <= maxResponseTokens) {
    return current;
  }

  const clippedItems = current.items.map((item) => ({
    id: item.id,
    data: clipRecordStrings(item.data, MAX_STRING_CLIP_CHARS),
  }));
  current = {
    ...current,
    items: clippedItems,
  };

  if (estimateExpandTokens(current, estimateTokens) <= maxResponseTokens) {
    return current;
  }

  const totalIds = current.items.length;
  if (totalIds === 0) {
    return current;
  }

  let low = 0;
  let high = totalIds - 1;
  let best: ExpandToolResult | undefined;

  while (low <= high) {
    const mid = Math.floor((low + high) / 2);
    const candidate: ExpandToolResult = {
      ...current,
      items: current.items.slice(0, mid),
      truncated: {
        shownIds: mid,
        totalIds,
        hint: EXPAND_TRUNCATION_HINT,
      },
    };
    if (estimateExpandTokens(candidate, estimateTokens) <= maxResponseTokens) {
      best = candidate;
      low = mid + 1;
    } else {
      high = mid - 1;
    }
  }

  if (best !== undefined) {
    return best;
  }

  return {
    ...current,
    items: [],
    truncated: {
      shownIds: 0,
      totalIds,
      hint: EXPAND_TRUNCATION_HINT,
    },
  };
}
