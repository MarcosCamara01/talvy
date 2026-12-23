import type { IntrospectedColumn, IntrospectedTable } from "../types.js";
import { listExposedColumns, type ScannedEntity } from "./entities.js";
import { findClosestTable } from "../source.js";

export const CHARS_PER_TOKEN = 4;
export const ESTIMATED_ROWS = 20;
export const ESTIMATED_CHILDREN_PER_ROW = 5;
export const PREVIEW_ROWS = ESTIMATED_ROWS;

/**
 * Compact columnar envelope without column headers or row tuples:
 * `{"entity":"...","cols":[],"rows":[],"count":20,"ref":"r1"}`.
 */
const ENVELOPE_CHARS = 58;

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
      return /(?:usd|Usd|price|Price|total|Total|amount|Amount)$/.test(column.name) ? 6 : 4;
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

/** Characters of a row as object JSON: braces, quoted names, colons, commas and typical values. */
export function estimateRowChars(columns: readonly IntrospectedColumn[]): number {
  return columns.reduce((total, column) => total + column.name.length + 4 + estimateValueChars(column), 1);
}

/** Characters of a columnar header array (`"col1","col2",...`). */
function estimateColumnarHeaderChars(columns: readonly IntrospectedColumn[]): number {
  return columns.reduce((total, column) => total + column.name.length + 3, 2);
}

/** Characters of one columnar row tuple (`[v1,v2,...],`) without repeated keys. */
function estimateColumnarRowChars(columns: readonly IntrospectedColumn[]): number {
  return columns.reduce((total, column) => total + estimateValueChars(column) + 1, 2);
}

export function toTokens(chars: number): number {
  return Math.ceil(chars / CHARS_PER_TOKEN);
}

/** What the model receives for 8 products from `talvy_query` in examples/next-store (columnar format). */
export const MEASURED_ANSWER_TOKENS = 247;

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

function estimateTalvyTokens(exposed: readonly IntrospectedColumn[]): number {
  const headerChars = estimateColumnarHeaderChars(exposed);
  const tupleChars = estimateColumnarRowChars(exposed);
  return toTokens(ENVELOPE_CHARS + headerChars + ESTIMATED_ROWS * tupleChars);
}

/** The columns an entity sends with each row, with computed fields and relations it loads eagerly. */
export function listRowColumns(entity: ScannedEntity): readonly IntrospectedColumn[] {
  const baseColumns: IntrospectedColumn[] =
    entity.table === null || entity.expose.kind !== "fields"
      ? []
      : entity.expose.fields.map(
          (name) =>
            entity.table?.columns.find((column) => column.name === name) ?? {
              name,
              sqlName: name,
              kind: "string",
              isPrimaryKey: false,
              nullable: true,
            },
        );
  const computedColumns: IntrospectedColumn[] = entity.computedFields.map((name) => ({
    name,
    sqlName: name,
    kind: /(?:usd|Usd|price|Price|total|Total|count|Count|rate|Rate|avg|Avg|sum|Sum)$/.test(name)
      ? "number"
      : "string",
    isPrimaryKey: false,
    nullable: false,
  }));
  const relationColumns = entity.relations
    .filter((relation) => !relation.lazy)
    .flatMap((relation) =>
      relation.table === null
        ? []
        : listExposedColumns(relation).map((col) => ({
            ...col,
            name: `${relation.label.split(".").slice(1).join(".")}.${col.name}`,
          })),
    );
  return [...baseColumns, ...computedColumns, ...relationColumns];
}

/** Compares sending raw rows to a model with sending what Talvy answers in columnar wire format. */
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
    talvyTokens: estimateTalvyTokens(exposed),
  };
}
