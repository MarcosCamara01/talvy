export type IntrospectedColumnKind = "string" | "integer" | "number" | "boolean";

export interface IntrospectedColumnReference {
  readonly table: string;
  readonly column: string;
}

export interface IntrospectedColumn {
  readonly name: string;
  readonly sqlName: string;
  readonly kind: IntrospectedColumnKind;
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
  | "astro"
  | "angular"
  | "vue"
  | "react"
  | "vanilla";

export type DetectedOrm = "drizzle" | "prisma" | "none";

export interface DetectedStack {
  readonly framework: DetectedFramework;
  readonly hasNextAppRouter: boolean;
  readonly hasAiSdk: boolean;
  readonly orm: DetectedOrm;
  readonly schemaFiles: readonly string[];
}

export interface ExcludedColumn {
  readonly column: string;
  readonly reason: string;
}

export interface SecurityClassification {
  readonly table: string;
  readonly exposed: readonly string[];
  readonly excluded: readonly ExcludedColumn[];
  readonly needsScopeTodo: boolean;
  readonly scopeColumns: readonly string[];
  readonly warnings: readonly string[];
}

export interface GeneratedFile {
  readonly relativePath: string;
  readonly content: string;
}
