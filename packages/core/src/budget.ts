import { omitCard } from "./card.js";
import { TalvyError } from "./errors.js";
import { canonicalizeJson } from "./json.js";
import type {
  BatchSelectItem,
  BatchSelectToolResult,
  ExpandToolResult,
  SelectToolResult,
} from "./runtime.js";
import type { EntityId } from "./types.js";

const MAX_STRING_CLIP_CHARS = 120;
const MAX_CLIP_DEPTH = 6;
const SELECT_TRUNCATION_HINT =
  "Use narrower filters, fields projection, or smaller limit to inspect remaining records.";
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
  readonly rowIds?: readonly EntityId[];
  /** Applied page offset (including `0`) when the entity adapter supports pagination. */
  readonly paginationOffset?: number;
  readonly maxResponseTokens?: number;
  readonly estimateTokens?: TokenEstimator;
  readonly seenRowFingerprints?: ReadonlyMap<string, string>;
  readonly rowFingerprints?: ReadonlyMap<string, string>;
}

export interface BudgetBatchOutputInput {
  readonly output: BatchSelectToolResult;
  readonly maxResponseTokens?: number;
  readonly estimateTokens?: TokenEstimator;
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

function clipColumnarRows(
  rows: readonly (readonly unknown[])[],
  maxChars: number,
): readonly (readonly unknown[])[] {
  return rows.map((tuple) => tuple.map((cell) => clipUnknownStrings(cell, maxChars, 1)));
}

function estimateOutputTokens(
  output: SelectToolResult | BatchSelectItem | ExpandToolResult | BatchSelectToolResult,
  estimateTokens: TokenEstimator,
): number {
  return estimateTokens(JSON.stringify(omitCard(output)));
}

/** Points at the first hidden record. With nothing shown, that offset would repeat the same truncated page. */
function selectTruncationHint(offset: number | undefined, shownIds: number): string {
  return offset === undefined || shownIds === 0
    ? SELECT_TRUNCATION_HINT
    : `Repeat the query with offset ${offset + shownIds} to get the remaining records.`;
}

function budgetSelectShape<T extends BatchSelectItem>(input: {
  readonly output: T;
  readonly rowIds?: readonly EntityId[];
  readonly paginationOffset?: number;
  readonly maxResponseTokens?: number;
  readonly estimateTokens?: TokenEstimator;
  readonly seenRowFingerprints?: ReadonlyMap<string, string>;
  readonly rowFingerprints?: ReadonlyMap<string, string>;
}): T {
  const maxResponseTokens =
    input.maxResponseTokens !== undefined
      ? assertPositiveInt(input.maxResponseTokens, "maxResponseTokens")
      : undefined;
  const estimateTokens = input.estimateTokens ?? defaultEstimateTokens;

  let current: T = input.output;
  const allRowIds = input.rowIds ?? current.ids;

  if (
    input.seenRowFingerprints !== undefined &&
    input.rowFingerprints !== undefined &&
    allRowIds !== undefined &&
    current.rows.length > 0
  ) {
    const seenMap = input.seenRowFingerprints;
    const currentMap = input.rowFingerprints;
    const keptRows: (readonly unknown[])[] = [];
    const seenIds: EntityId[] = [];

    for (let i = 0; i < current.rows.length; i += 1) {
      const tuple = current.rows[i];
      if (tuple === undefined) {
        continue;
      }
      const id = allRowIds[i];
      if (id !== undefined) {
        const idKey = String(id);
        const currentFp = currentMap.get(idKey);
        const seenFp = seenMap.get(idKey);
        if (currentFp !== undefined && seenFp !== undefined && currentFp === seenFp) {
          seenIds.push(id);
          continue;
        }
      }
      keptRows.push(tuple);
    }

    if (seenIds.length > 0) {
      current = {
        ...current,
        cols: keptRows.length === 0 ? [] : current.cols,
        rows: keptRows,
        seenIds,
      };
    }
  }

  if (maxResponseTokens === undefined) {
    return current;
  }

  if (estimateOutputTokens(current, estimateTokens) <= maxResponseTokens) {
    return current;
  }

  const totalRows = current.rows.length;
  if (totalRows > 0) {
    const clippedRows = clipColumnarRows(current.rows, MAX_STRING_CLIP_CHARS);
    current = {
      ...current,
      rows: clippedRows,
    };

    if (estimateOutputTokens(current, estimateTokens) <= maxResponseTokens) {
      return current;
    }

    const effectiveOffset = input.paginationOffset ?? current.offset;
    const truncateRowsTo = (keep: number): T => ({
      ...current,
      cols: keep === 0 ? [] : current.cols,
      rows: clippedRows.slice(0, keep),
      truncated: {
        shownIds: keep,
        totalIds: totalRows,
        hint: selectTruncationHint(effectiveOffset, keep),
      },
    });

    let low = 0;
    let high = totalRows - 1;
    let best: T | undefined;

    while (low <= high) {
      const mid = Math.floor((low + high) / 2);
      const candidate = truncateRowsTo(mid);
      if (estimateOutputTokens(candidate, estimateTokens) <= maxResponseTokens) {
        best = candidate;
        low = mid + 1;
      } else {
        high = mid - 1;
      }
    }

    if (best !== undefined) {
      return best;
    }

    current = truncateRowsTo(0);
    if (estimateOutputTokens(current, estimateTokens) <= maxResponseTokens) {
      return current;
    }
  }

  if (current.ids !== undefined && current.ids.length > 0) {
    const totalIds = current.ids.length;
    const effectiveOffset = input.paginationOffset ?? current.offset;
    const truncateIdsTo = (shownIds: number): T => ({
      ...current,
      ids: current.ids?.slice(0, shownIds) ?? [],
      truncated: {
        shownIds,
        totalIds,
        hint: selectTruncationHint(effectiveOffset, shownIds),
      },
    });

    let low = 0;
    let high = totalIds - 1;
    let best: T | undefined;

    while (low <= high) {
      const mid = Math.floor((low + high) / 2);
      const candidate = truncateIdsTo(mid);
      if (estimateOutputTokens(candidate, estimateTokens) <= maxResponseTokens) {
        best = candidate;
        low = mid + 1;
      } else {
        high = mid - 1;
      }
    }

    return best ?? truncateIdsTo(0);
  }

  return current;
}

export function budgetSelectOutput(input: BudgetSelectOutputInput): SelectToolResult {
  return budgetSelectShape({
    ...input,
    rowIds: input.rowIds ?? input.output.ids ?? input.output._talvyCard.ids,
  });
}

export function budgetBatchOutput(input: BudgetBatchOutputInput): BatchSelectToolResult {
  const maxResponseTokens =
    input.maxResponseTokens !== undefined
      ? assertPositiveInt(input.maxResponseTokens, "maxResponseTokens")
      : undefined;
  const estimateTokens = input.estimateTokens ?? defaultEstimateTokens;

  let current = input.output;
  if (maxResponseTokens === undefined) {
    return current;
  }

  if (estimateOutputTokens(current, estimateTokens) <= maxResponseTokens) {
    return current;
  }

  const perItemBudget = Math.max(
    1,
    Math.floor(maxResponseTokens / Math.max(1, current.results.length)),
  );
  const budgetedResults = current.results.map((item) =>
    budgetSelectShape({
      output: item,
      maxResponseTokens: perItemBudget,
      estimateTokens,
    }),
  );
  current = {
    ...current,
    results: budgetedResults,
  };

  if (estimateOutputTokens(current, estimateTokens) <= maxResponseTokens) {
    return current;
  }

  // If still over budget (e.g. many sub-queries), progressively trim remaining rows from the end.
  const trimmed = [...budgetedResults];
  for (let i = trimmed.length - 1; i >= 0; i -= 1) {
    const entry = trimmed[i];
    if (entry === undefined || entry.rows.length === 0) {
      continue;
    }
    const totalIds = entry.truncated?.totalIds ?? entry.rows.length;
    trimmed[i] = {
      ...entry,
      cols: [],
      rows: [],
      truncated: {
        shownIds: 0,
        totalIds,
        hint: SELECT_TRUNCATION_HINT,
      },
    };
    const candidate: BatchSelectToolResult = { ...current, results: trimmed };
    if (estimateOutputTokens(candidate, estimateTokens) <= maxResponseTokens) {
      return candidate;
    }
  }

  // Strip optional metadata (including large seenIds arrays) so the ceiling holds even with zero rows.
  for (let i = trimmed.length - 1; i >= 0; i -= 1) {
    const entry = trimmed[i];
    if (entry === undefined) {
      continue;
    }
    const totalIds = entry.truncated?.totalIds ?? entry.count;
    trimmed[i] = {
      entity: entry.entity,
      cols: [],
      rows: [],
      count: entry.count,
      truncated: {
        shownIds: 0,
        totalIds,
        hint: "",
      },
    };
    const candidate: BatchSelectToolResult = { ...current, results: trimmed };
    if (estimateOutputTokens(candidate, estimateTokens) <= maxResponseTokens) {
      return candidate;
    }
  }

  // If even stripped sub-results exceed maxResponseTokens, drop trailing sub-results.
  for (let keep = trimmed.length - 1; keep >= 0; keep -= 1) {
    const kept = trimmed.slice(0, keep);
    const candidate: BatchSelectToolResult = {
      ...(current._talvyCard !== undefined ? { _talvyCard: current._talvyCard } : {}),
      results: kept,
      truncated: {
        shownIds: keep,
        totalIds: trimmed.length,
        hint: keep === 0 ? "" : SELECT_TRUNCATION_HINT,
      },
    };
    if (estimateOutputTokens(candidate, estimateTokens) <= maxResponseTokens) {
      return candidate;
    }
  }

  const minimalCandidate: BatchSelectToolResult = {
    ...(current._talvyCard !== undefined ? { _talvyCard: current._talvyCard } : {}),
    results: [],
    truncated: {
      shownIds: 0,
      totalIds: trimmed.length,
      hint: "",
    },
  };
  if (estimateOutputTokens(minimalCandidate, estimateTokens) <= maxResponseTokens) {
    return minimalCandidate;
  }

  throw new TalvyError(
    "INVALID_INPUT",
    `Batch response cannot fit within maxResponseTokens (${maxResponseTokens})`,
    {
      hint: "Increase maxResponseTokens or reduce the number of sub-queries in batch.",
    },
  );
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

  if (estimateOutputTokens(current, estimateTokens) <= maxResponseTokens) {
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

  if (estimateOutputTokens(current, estimateTokens) <= maxResponseTokens) {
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
    if (estimateOutputTokens(candidate, estimateTokens) <= maxResponseTokens) {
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
