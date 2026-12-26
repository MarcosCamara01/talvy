import type { OwnerCondition } from "./row-scope.js";

/** What a query returns for a column. */
export type IntrospectedColumnKind =
  | "string"
  | "integer"
  | "number"
  | "boolean"
  | "uuid"
  | "bigint"
  /** An exact number, which drivers return as text or as an object. */
  | "decimal"
  /** A `Date`. */
  | "timestamp"
  /** Text that the database doesn't store as text, such as a time or an IP address, so it can't search in it. */
  | "label"
  /** JSON, lists, bytes, and types that come from code this scan can't follow. */
  | "opaque";

export interface IntrospectedColumnReference {
  readonly table: string;
  readonly column: string;
}

export interface IntrospectedColumn {
  readonly name: string;
  readonly sqlName: string;
  readonly kind: IntrospectedColumnKind;
  /** The only values that a database enum accepts. */
  readonly values?: readonly string[];
  readonly isPrimaryKey: boolean;
  readonly nullable: boolean;
  readonly references?: IntrospectedColumnReference;
}

export interface IntrospectedRelation {
  readonly name: string;
  readonly targetTable: string;
  readonly localKey: string;
  readonly targetKey: string;
  readonly cardinality: "one" | "many";
  readonly lazy: boolean;
  /** Set when it takes more than one pair of columns, which the adapters can't load. */
  readonly isUnsupported?: true;
}

export type IntrospectedOrm = "drizzle" | "prisma";

export type IntrospectedDialect = "sqlite" | "postgresql" | "mysql" | "prisma";

export interface IntrospectedTable {
  readonly exportName: string;
  readonly sqlName: string;
  readonly sourceFile: string;
  readonly orm: IntrospectedOrm;
  readonly dialect: IntrospectedDialect;
  readonly prismaProvider?: string;
  readonly columns: readonly IntrospectedColumn[];
  /** Set when more columns come from code that the introspector cannot follow. */
  readonly hasHiddenColumns?: true;
  readonly relations: readonly IntrospectedRelation[];
}

export type DetectedFramework =
  | "nextjs"
  | "hono"
  | "express"
  | "astro"
  | "angular"
  | "vue"
  | "react"
  | "vanilla";

export interface DetectedStack {
  readonly framework: DetectedFramework;
  /** Null when the rows come from an API or a service instead of tables. */
  readonly orm: IntrospectedOrm | null;
  /** The files that hold the tables, relative to the app. */
  readonly schemaFiles: readonly string[];
}

export interface ExcludedColumn {
  readonly column: string;
  readonly reason: string;
}

export interface SecurityClassification {
  readonly table: string;
  /** The columns that agents can read. */
  readonly exposed: readonly string[];
  readonly excluded: readonly ExcludedColumn[];
  /** Whose a row is. An empty list lets every signed-in caller read all rows. */
  readonly owners: readonly OwnerCondition[];
  /** Why agents can't query the table, or null when they can. Its rows can still show up in a relation. */
  readonly notQueryable: string | null;
  readonly warnings: readonly string[];
}

export interface GeneratedFile {
  readonly relativePath: string;
  readonly content: string;
}
