import type { IntrospectedColumn, IntrospectedTable } from "../types.js";
import { listExposedColumns, type ScannedEntity } from "./entities.js";
import { findClosestTable } from "../source.js";

export const CHARS_PER_TOKEN = 4;
export const ESTIMATED_ROWS = 20;
export const ESTIMATED_CHILDREN_PER_ROW = 5;
/** Rows of a result that Talvy shows the model. It gets the ids of the others. */
export const PREVIEW_ROWS = 5;

/**
 * Talvy's answer without ids and rows, measured on `products_select` in examples/next-store. It holds the entity,
 * the counts, the ref and the relations that can be expanded.
 */
const ENVELOPE_CHARS = 208;

/** Typical length of a text value, by the words in its column name. The first match wins. */
const TEXT_LENGTHS: ReadonlyArray<readonly [pattern: RegExp, length: number]> = [
  [/description|content|body|comment|note|bio|summary|message|markdown|html|json|metadata/i, 90],
  [/url|image|avatar|photo|link/i, 60],
  [/hash|token|secret/i, 60],
  [/(?:^|_)id$|Id$|uuid/, 24],
  [/email|address/i, 24],
  [/(?:_at|At|date|Date)$/, 24],
  [/status|state|type|kind|category|country|currency|locale|code|role|sku/i, 9],
];
const DEFAULT_TEXT_LENGTH = 17;

function estimateValueChars(column: IntrospectedColumn): number {
  switch (column.kind) {
    case "boolean":
      return 5;
    case "integer":
      return /(?:_at|At)$/.test(column.name) ? 13 : /(?:cents|Cents|amount|Amount)$/.test(column.name) ? 5 : 2;
    case "number":
    case "bigint":
    case "decimal":
      return 4;
    case "timestamp":
      return 26;
    case "uuid":
      return 38;
    case "label":
    case "opaque":
    case "string":
      return (TEXT_LENGTHS.find(([pattern]) => pattern.test(column.name))?.[1] ?? DEFAULT_TEXT_LENGTH) + 2;
    default: {
      const _exhaustive: never = column.kind;
      return _exhaustive;
    }
  }
}

/** Characters of a row as JSON: braces, quoted names, colons, commas and typical values. */
export function estimateRowChars(columns: readonly IntrospectedColumn[]): number {
  return columns.reduce((total, column) => total + column.name.length + 4 + estimateValueChars(column), 1);
}

export function toTokens(chars: number): number {
  return Math.ceil(chars / CHARS_PER_TOKEN);
}

/** What the model received for 8 products from `products_select` in examples/next-store. */
export const MEASURED_ANSWER_TOKENS = 299;

/** Share of the tokens that disappears, or null when nothing is saved. */
export function savedShare(before: number, after: number): number | null {
  return after < before ? 1 - after / before : null;
}

export interface TokenEstimate {
  /** The entity, or the table in a project without entities. */
  readonly name: string;
  readonly rawTokens: number;
  /** The same rows with their one-to-many children included, or null when the table has none. */
  readonly rawTokensWithChildren: number | null;
  readonly talvyTokens: number;
}

function estimateTalvyTokens(table: IntrospectedTable, rowChars: number): number {
  const key = table.columns.find((column) => column.isPrimaryKey) ?? table.columns[0];
  const idChars = key === undefined ? 0 : estimateValueChars(key) + 1;
  return toTokens(ENVELOPE_CHARS + ESTIMATED_ROWS * idChars + PREVIEW_ROWS * rowChars);
}

/** The columns an entity sends with each row, with the relations it loads eagerly. */
export function listRowColumns(entity: ScannedEntity): readonly IntrospectedColumn[] {
  const lists = [entity, ...entity.relations.filter((relation) => !relation.lazy)];
  return lists.flatMap((list) => (list.table === null ? [] : listExposedColumns(list)));
}

/** Compares sending raw rows to a model with sending what Talvy answers. */
export function estimateTokens(
  name: string,
  table: IntrospectedTable,
  exposed: readonly IntrospectedColumn[],
  tables: readonly IntrospectedTable[],
): TokenEstimate {
  const rawRowChars = estimateRowChars(table.columns);
  const childChars = table.relations
    .filter((relation) => relation.cardinality === "many")
    .map((relation) => findClosestTable(tables, table.sourceFile, (item) => item.exportName === relation.targetTable))
    .reduce((total, child) => total + (child === null ? 0 : estimateRowChars(child.columns)), 0);

  return {
    name,
    rawTokens: toTokens(ESTIMATED_ROWS * rawRowChars),
    rawTokensWithChildren:
      childChars === 0
        ? null
        : toTokens(ESTIMATED_ROWS * (rawRowChars + ESTIMATED_CHILDREN_PER_ROW * childChars)),
    talvyTokens: estimateTalvyTokens(table, estimateRowChars(exposed)),
  };
}
