import type { Column } from "drizzle-orm";
import { z } from "zod";
import { TalvyError, type RelationCardinality } from "@talvy/core";

/** Columns that hold whole numbers. Every other `number` column may have decimals. */
const INTEGER_COLUMN_TYPES: ReadonlySet<string> = new Set([
  "SQLiteInteger",
  "PgInteger",
  "PgSmallInt",
  "PgBigInt53",
  "PgSerial",
  "PgSmallSerial",
  "PgBigSerial53",
  "MySqlInt",
  "MySqlTinyInt",
  "MySqlSmallInt",
  "MySqlMediumInt",
  "MySqlBigInt53",
  "MySqlSerial",
  "MySqlYear",
]);

/** The parts of a compiled relation that its schema depends on. */
export interface InferableRelation {
  readonly name: string;
  readonly cardinality: RelationCardinality;
  readonly lazy: boolean;
  readonly join: "left" | "inner";
  readonly expose: readonly string[];
  readonly rawColumns: Readonly<Record<string, Column>>;
}

export interface EntitySchemaInput {
  readonly entityName: string;
  readonly schema: z.ZodObject<z.ZodRawShape> | undefined;
  readonly expose: readonly string[];
  readonly columns: Readonly<Record<string, Column>>;
  readonly relations: readonly InferableRelation[];
}

function inferValueSchema(column: Column, entityName: string, path: string): z.ZodType {
  switch (column.dataType) {
    case "string": {
      const [first, ...rest] = column.enumValues ?? [];
      if (first !== undefined) {
        return z.enum([first, ...rest]);
      }
      return column.columnType === "PgUUID" ? z.guid() : z.string();
    }
    case "number":
      return INTEGER_COLUMN_TYPES.has(column.columnType) ? z.number().int() : z.number();
    case "boolean":
      return z.boolean();
    default:
      throw new TalvyError(
        "INVALID_ENTITY",
        `Entity "${entityName}" cannot infer a schema for column "${path}" of type "${column.columnType}"`,
        {
          hint: `Exposed fields are strings, numbers or booleans. Convert the column with "computed", or declare "${path}" in "schema" if the driver returns one of those.`,
        },
      );
  }
}

function inferShape(
  columns: Readonly<Record<string, Column>>,
  names: readonly string[],
  entityName: string,
  pathPrefix = "",
): Record<string, z.ZodType> {
  const shape: Record<string, z.ZodType> = {};
  for (const name of names) {
    const column = columns[name];
    if (column !== undefined) {
      const value = inferValueSchema(column, entityName, `${pathPrefix}${name}`);
      shape[name] = column.notNull ? value : value.nullable();
    }
  }
  return shape;
}

function inferRelationSchema(relation: InferableRelation, entityName: string): z.ZodType {
  const item = z.object(
    inferShape(relation.rawColumns, relation.expose, entityName, `${relation.name}.`),
  );
  if (relation.cardinality === "many") {
    return z.array(item);
  }
  return relation.join === "inner" && !relation.lazy ? item : item.nullable();
}

/**
 * Completes `schema` with the exposed columns and relations it leaves out, read from the Drizzle tables.
 * What `schema` declares always wins. Only names listed in `expose` are ever added.
 */
export function completeEntitySchema({
  entityName,
  schema,
  expose,
  columns,
  relations,
}: EntitySchemaInput): z.ZodObject<z.ZodRawShape> {
  if (schema !== undefined && !(schema instanceof z.ZodObject)) {
    throw new TalvyError("INVALID_ENTITY", `Entity "${entityName}" schema must be a ZodObject`);
  }
  const declared: z.ZodRawShape = schema?.shape ?? {};
  const missingColumns = expose.filter((name) => !Object.hasOwn(declared, name));
  const missingRelations = relations.filter((relation) => !Object.hasOwn(declared, relation.name));
  if (schema !== undefined && missingColumns.length === 0 && missingRelations.length === 0) {
    return schema;
  }
  return z.object({
    ...declared,
    ...inferShape(columns, missingColumns, entityName),
    ...Object.fromEntries(
      missingRelations.map((relation) => [relation.name, inferRelationSchema(relation, entityName)]),
    ),
  });
}
