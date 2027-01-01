import { ROW_ACTIONS_KEY, type ColumnarTable } from "./types.js";

export interface EncodeColumnarOptions {
  /** Exact base/computed/one-relation field paths requested by the caller. */
  readonly fields?: readonly string[];
  /** Fallback ordered field paths from the entity definition when `fields` is omitted. */
  readonly defaultFields?: readonly string[];
  /** Included lazy relation names attached to each row. */
  readonly include?: readonly string[];
  /** Exposed or projected field order for each included many-relation. */
  readonly relationColumns?: Readonly<Record<string, readonly string[]>>;
}

function isPlainRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function isColumnarTable(value: unknown): value is ColumnarTable {
  return (
    isPlainRecord(value) &&
    Array.isArray(value["cols"]) &&
    Array.isArray(value["rows"]) &&
    value["cols"].every((col) => typeof col === "string") &&
    value["rows"].every((row) => Array.isArray(row))
  );
}

function readPathValue(row: Readonly<Record<string, unknown>>, path: string): unknown {
  if (Object.prototype.hasOwnProperty.call(row, path)) {
    const direct = row[path];
    return direct === undefined ? null : direct;
  }
  const dot = path.indexOf(".");
  if (dot <= 0) {
    return null;
  }
  const head = path.slice(0, dot);
  const tail = path.slice(dot + 1);
  const nested = row[head];
  if (!isPlainRecord(nested)) {
    return null;
  }
  const val = nested[tail];
  return val === undefined ? null : val;
}

function inferDefaultColumns(
  rows: readonly Readonly<Record<string, unknown>>[],
  includeSet: ReadonlySet<string>,
): readonly string[] {
  const recordSubKeys = new Map<string, string[]>();
  const recordSubKeySets = new Map<string, Set<string>>();
  for (const row of rows) {
    for (const [key, value] of Object.entries(row)) {
      if (key === ROW_ACTIONS_KEY || includeSet.has(key) || !isPlainRecord(value)) {
        continue;
      }
      let list = recordSubKeys.get(key);
      let set = recordSubKeySets.get(key);
      if (list === undefined || set === undefined) {
        list = [];
        set = new Set<string>();
        recordSubKeys.set(key, list);
        recordSubKeySets.set(key, set);
      }
      for (const subKey of Object.keys(value)) {
        if (!set.has(subKey)) {
          set.add(subKey);
          list.push(subKey);
        }
      }
    }
  }

  const cols: string[] = [];
  const seen = new Set<string>();
  const add = (col: string): void => {
    if (!seen.has(col)) {
      seen.add(col);
      cols.push(col);
    }
  };

  for (const row of rows) {
    for (const [key] of Object.entries(row)) {
      if (key === ROW_ACTIONS_KEY || includeSet.has(key)) {
        continue;
      }
      const subKeys = recordSubKeys.get(key);
      if (subKeys !== undefined) {
        if (subKeys.length === 0) {
          add(key);
        } else {
          for (const subKey of subKeys) {
            add(`${key}.${subKey}`);
          }
        }
      } else {
        add(key);
      }
    }
  }
  return cols;
}

function encodeNestedMany(
  items: readonly unknown[],
  explicitCols?: readonly string[],
): ColumnarTable | readonly unknown[] {
  if (items.length === 0) {
    return [];
  }
  const records = items.filter(isPlainRecord);
  if (records.length !== items.length) {
    return items;
  }
  let cols: readonly string[];
  if (explicitCols !== undefined && explicitCols.length > 0) {
    cols = explicitCols;
  } else {
    const inferred: string[] = [];
    const seen = new Set<string>();
    for (const rec of records) {
      for (const key of Object.keys(rec)) {
        if (!seen.has(key)) {
          seen.add(key);
          inferred.push(key);
        }
      }
    }
    cols = inferred;
  }
  const encodedRows = records.map((rec) =>
    cols.map((col) => {
      const val = rec[col];
      return val === undefined ? null : val;
    }),
  );
  return { cols, rows: encodedRows };
}

/**
 * Encodes object rows into a compact columnar wire table `{ cols, rows }`.
 * Nested eager `one` relations flatten to dot-paths; included `many` relations encode as nested `{ cols, rows }`;
 * `_actions` is appended as a column only when at least one row has restricted actions.
 */
export function encodeColumnarRows(
  rows: readonly Readonly<Record<string, unknown>>[],
  options?: EncodeColumnarOptions,
): ColumnarTable {
  if (rows.length === 0) {
    return { cols: [], rows: [] };
  }

  const include = options?.include ?? [];
  const includeSet = new Set(include);
  const relationColumns = options?.relationColumns;

  const baseCols: string[] = [];
  const seenCols = new Set<string>();
  const pushCol = (col: string): void => {
    if (!seenCols.has(col)) {
      seenCols.add(col);
      baseCols.push(col);
    }
  };

  if (options?.fields !== undefined) {
    for (const field of options.fields) {
      pushCol(field);
    }
  } else if (options?.defaultFields !== undefined && options.defaultFields.length > 0) {
    // Only keep default fields that actually appear on rows (e.g. skip compactPreview-omitted columns).
    const inferred = inferDefaultColumns(rows, includeSet);
    const inferredSet = new Set(inferred);
    for (const field of options.defaultFields) {
      if (inferredSet.has(field)) {
        pushCol(field);
      }
    }
    for (const field of inferred) {
      pushCol(field);
    }
  } else {
    for (const field of inferDefaultColumns(rows, includeSet)) {
      pushCol(field);
    }
  }

  for (const relName of include) {
    pushCol(relName);
  }

  const hasRowActions = rows.some((row) => Array.isArray(row[ROW_ACTIONS_KEY]));
  if (hasRowActions) {
    pushCol(ROW_ACTIONS_KEY);
  }

  const encodedRows = rows.map((row) =>
    baseCols.map((col) => {
      if (col === ROW_ACTIONS_KEY) {
        const actions = row[ROW_ACTIONS_KEY];
        return Array.isArray(actions) ? actions : null;
      }
      if (includeSet.has(col)) {
        const relVal = row[col];
        if (Array.isArray(relVal)) {
          return encodeNestedMany(relVal, relationColumns?.[col]);
        }
        return relVal === undefined ? null : relVal;
      }
      return readPathValue(row, col);
    }),
  );

  return { cols: baseCols, rows: encodedRows };
}

/** Reconstructs plain object rows from a columnar wire table (inverting dot-paths and nested columnar arrays). */
export function decodeColumnarRows(table: ColumnarTable): Record<string, unknown>[] {
  return table.rows.map((tuple) => {
    const out: Record<string, unknown> = {};
    const nestedBuckets = new Map<string, Record<string, unknown>>();
    for (let i = 0; i < table.cols.length; i += 1) {
      const col = table.cols[i];
      if (col === undefined) {
        continue;
      }
      const rawVal = tuple[i];
      if (col === ROW_ACTIONS_KEY) {
        if (Array.isArray(rawVal)) {
          out[ROW_ACTIONS_KEY] = rawVal;
        }
        continue;
      }
      const decodedVal = isColumnarTable(rawVal) ? decodeColumnarRows(rawVal) : rawVal;
      const dot = col.indexOf(".");
      if (dot > 0) {
        const head = col.slice(0, dot);
        const tail = col.slice(dot + 1);
        let bucket = nestedBuckets.get(head);
        if (bucket === undefined) {
          bucket = {};
          nestedBuckets.set(head, bucket);
          out[head] = bucket;
        }
        bucket[tail] = decodedVal;
      } else {
        out[col] = decodedVal;
      }
    }
    for (const [head, bucket] of nestedBuckets) {
      if (Object.values(bucket).every((val) => val === null || val === undefined)) {
        out[head] = null;
      }
    }
    return out;
  });
}
