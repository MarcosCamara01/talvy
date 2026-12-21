import {
  and,
  asc,
  desc,
  eq,
  getTableColumns,
  gte,
  inArray,
  lte,
  sql,
  type SQL,
} from "drizzle-orm";
import {
  alias,
  type SQLiteColumn,
  type SQLiteTable,
  type SubqueryWithSelection,
} from "drizzle-orm/sqlite-core";
import { z } from "zod";
import {
  TalvyError,
  defineEntity,
  type ActionDefinition,
  type AggregateSpec,
  type CompiledEntity,
  type EntityAdapter,
  type EntityId,
  type FilterOperator,
  type OrderBySpec,
  type RelationExposeConfig,
  type TalvyContext,
} from "@talvy/core";
import {
  buildContainsCondition,
  type DrizzleSqliteDb,
  type DrizzleSqliteExecutor,
  type DrizzleSqliteTx,
} from "./dialect.js";

export type DrizzleJoinType = "left" | "inner";

export interface DrizzleRelationConfig {
  readonly table: SQLiteTable;
  readonly localKey: string;
  readonly targetKey?: string;
  readonly join?: DrizzleJoinType;
  readonly expose: readonly string[];
}

export interface DrizzleEntityConfig<
  TTable extends SQLiteTable,
  TShape extends z.ZodRawShape,
  TCtx extends TalvyContext = TalvyContext,
> {
  readonly name: string;
  readonly db: DrizzleSqliteDb;
  readonly table: TTable;
  readonly schema: z.ZodObject<TShape>;
  readonly expose: readonly (keyof TShape & string)[];
  readonly key?: keyof TShape & string;
  readonly relations?: Readonly<Record<string, DrizzleRelationConfig>>;
  readonly scope?: (ctx: TalvyContext, table: TTable) => SQL | undefined;
  readonly maxRows?: number;
  readonly defaultLimit?: number;
  readonly defaultOrderBy?: OrderBySpec;
  readonly filters?: Readonly<Record<string, readonly FilterOperator[]>>;
  readonly description?: string;
  readonly compactPreview?: (
    row: Readonly<Record<string, unknown>>,
  ) => Readonly<Record<string, unknown>>;
  readonly authorizeRead?: (ctx: TCtx) => boolean | Promise<boolean>;
  readonly actions?: Readonly<
    Record<
      string,
      ActionDefinition<Record<string, unknown>, z.ZodRawShape, TCtx, DrizzleSqliteTx>
    >
  >;
}

interface CompiledDrizzleRelation {
  readonly name: string;
  readonly aliasedTable: SQLiteTable;
  readonly localCol: SQLiteColumn;
  readonly targetCol: SQLiteColumn;
  readonly join: DrizzleJoinType;
  readonly expose: readonly string[];
  readonly columns: Readonly<Record<string, SQLiteColumn>>;
}

function getOwnColumn(
  columns: Readonly<Record<string, SQLiteColumn>>,
  name: string,
): SQLiteColumn | undefined {
  if (!Object.prototype.hasOwnProperty.call(columns, name)) {
    return undefined;
  }
  return columns[name];
}

function baseProjectionKey(colName: string): string {
  return `__b_${colName}`;
}

function relationProjectionKey(relName: string, colName: string): string {
  return `__r_${relName}__${colName}`;
}

interface DynamicSqliteSelect extends PromiseLike<Record<string, unknown>[]> {
  leftJoin(table: SQLiteTable, on: SQL): DynamicSqliteSelect;
  innerJoin(table: SQLiteTable, on: SQL): DynamicSqliteSelect;
  where(where: SQL | undefined): DynamicSqliteSelect;
  orderBy(...columns: (SQLiteColumn | SQL | SQL.Aliased)[]): DynamicSqliteSelect;
  limit(limit: number): DynamicSqliteSelect;
}

interface DynamicWindowSelect {
  leftJoin(table: SQLiteTable, on: SQL): DynamicWindowSelect;
  innerJoin(table: SQLiteTable, on: SQL): DynamicWindowSelect;
  where(where: SQL | undefined): DynamicWindowSelect;
  orderBy(...columns: (SQLiteColumn | SQL | SQL.Aliased)[]): DynamicWindowSelect;
  limit(limit: number): DynamicWindowSelect;
  as<TAlias extends string>(
    alias: TAlias,
  ): SubqueryWithSelection<{ __v: SQL.Aliased<number | null> }, TAlias>;
}

function applyJoins<
  TQuery extends {
    leftJoin(table: SQLiteTable, on: SQL): TQuery;
    innerJoin(table: SQLiteTable, on: SQL): TQuery;
  },
>(initial: TQuery, relations: readonly CompiledDrizzleRelation[]): TQuery {
  let query = initial;
  for (const rel of relations) {
    const joinCondition = eq(rel.localCol, rel.targetCol);
    switch (rel.join) {
      case "left":
        query = query.leftJoin(rel.aliasedTable, joinCondition);
        break;
      case "inner":
        query = query.innerJoin(rel.aliasedTable, joinCondition);
        break;
      default: {
        const _exhaustive: never = rel.join;
        return _exhaustive;
      }
    }
  }
  return query;
}

function roundAverage(value: number): number {
  return Math.round(value * 100) / 100;
}

function buildAggregateSql(
  kind: Exclude<AggregateSpec["kind"], "count">,
  columnRef: SQL.Aliased<number | null>,
): SQL<number | null> {
  switch (kind) {
    case "sum":
      return sql<number | null>`sum(${columnRef})`;
    case "avg":
      return sql<number | null>`avg(${columnRef})`;
    case "min":
      return sql<number | null>`min(${columnRef})`;
    case "max":
      return sql<number | null>`max(${columnRef})`;
    default: {
      const _exhaustive: never = kind;
      return _exhaustive;
    }
  }
}

export function drizzleEntity<
  TTable extends SQLiteTable,
  TShape extends z.ZodRawShape,
  TCtx extends TalvyContext = TalvyContext,
>(
  config: DrizzleEntityConfig<TTable, TShape, TCtx>,
): CompiledEntity<Record<string, unknown>, TCtx, DrizzleSqliteTx> {
  if (!Array.isArray(config.expose) || config.expose.length === 0) {
    throw new TalvyError(
      "INVALID_ENTITY",
      `Entity "${config.name}" must specify a non-empty "expose" field list`,
    );
  }

  const baseColumns: Readonly<Record<string, SQLiteColumn>> = getTableColumns(config.table);
  const keyName: string = config.key ?? "id";

  const columnByPath = new Map<string, SQLiteColumn>();
  const selectProjection: Record<string, SQLiteColumn> = {};

  for (const fieldName of config.expose) {
    const col = getOwnColumn(baseColumns, fieldName);
    if (col === undefined) {
      throw new TalvyError(
        "INVALID_ENTITY",
        `Entity "${config.name}" cannot expose column "${fieldName}" because it does not exist on the Drizzle table`,
      );
    }
    columnByPath.set(fieldName, col);
    selectProjection[baseProjectionKey(fieldName)] = col;
  }

  const baseKeyCol = getOwnColumn(baseColumns, keyName);
  if (baseKeyCol === undefined) {
    throw new TalvyError(
      "INVALID_ENTITY",
      `Entity "${config.name}" primary key "${keyName}" does not exist on the Drizzle table`,
    );
  }

  const compiledRelations: CompiledDrizzleRelation[] = [];
  const entityRelations: Record<string, RelationExposeConfig> = {};

  if (config.relations !== undefined) {
    for (const [relName, relConfig] of Object.entries(config.relations)) {
      const joinType: DrizzleJoinType = relConfig.join ?? "left";
      if (joinType !== "left" && joinType !== "inner") {
        throw new TalvyError(
          "INVALID_ENTITY",
          `Entity "${config.name}" relation "${relName}" join must be "left" or "inner"`,
        );
      }

      const localCol = getOwnColumn(baseColumns, relConfig.localKey);
      if (localCol === undefined) {
        throw new TalvyError(
          "INVALID_ENTITY",
          `Entity "${config.name}" relation "${relName}" localKey "${relConfig.localKey}" does not exist on base table`,
        );
      }

      if (!Array.isArray(relConfig.expose) || relConfig.expose.length === 0) {
        throw new TalvyError(
          "INVALID_ENTITY",
          `Entity "${config.name}" relation "${relName}" must expose at least one column`,
        );
      }

      const targetKey = relConfig.targetKey ?? "id";
      const rawRelColumns: Readonly<Record<string, SQLiteColumn>> = getTableColumns(
        relConfig.table,
      );
      if (getOwnColumn(rawRelColumns, targetKey) === undefined) {
        throw new TalvyError(
          "INVALID_ENTITY",
          `Entity "${config.name}" relation "${relName}" targetKey "${targetKey}" does not exist on relation table`,
        );
      }

      for (const relColName of relConfig.expose) {
        if (getOwnColumn(rawRelColumns, relColName) === undefined) {
          throw new TalvyError(
            "INVALID_ENTITY",
            `Entity "${config.name}" relation "${relName}" cannot expose unknown column "${relColName}"`,
          );
        }
      }

      const aliasedTable: SQLiteTable = alias(relConfig.table, `__rel_${relName}`);
      const aliasedColumns: Readonly<Record<string, SQLiteColumn>> =
        getTableColumns(aliasedTable);
      const targetCol = getOwnColumn(aliasedColumns, targetKey);
      if (targetCol === undefined) {
        throw new TalvyError(
          "INTERNAL_ERROR",
          `Failed to resolve aliased targetKey "${targetKey}" for relation "${relName}"`,
        );
      }

      for (const relColName of relConfig.expose) {
        const aliasedCol = getOwnColumn(aliasedColumns, relColName);
        if (aliasedCol === undefined) {
          throw new TalvyError(
            "INTERNAL_ERROR",
            `Failed to resolve aliased column "${relColName}" for relation "${relName}"`,
          );
        }
        columnByPath.set(`${relName}.${relColName}`, aliasedCol);
        selectProjection[relationProjectionKey(relName, relColName)] = aliasedCol;
      }

      compiledRelations.push({
        name: relName,
        aliasedTable,
        localCol,
        targetCol,
        join: joinType,
        expose: [...relConfig.expose],
        columns: aliasedColumns,
      });
      entityRelations[relName] = { expose: [...relConfig.expose] };
    }
  }

  let compiled:
    | CompiledEntity<Record<string, unknown>, TCtx, DrizzleSqliteTx>
    | undefined;

  const requireCompiled = (): CompiledEntity<
    Record<string, unknown>,
    TCtx,
    DrizzleSqliteTx
  > => {
    if (compiled === undefined) {
      throw new TalvyError(
        "INTERNAL_ERROR",
        `Drizzle adapter for entity "${config.name}" invoked before initialization`,
      );
    }
    return compiled;
  };

  const hydrateRow = (
    rawRow: Readonly<Record<string, unknown>>,
    entity: CompiledEntity<Record<string, unknown>, TCtx, DrizzleSqliteTx>,
  ): Record<string, unknown> => {
    const hydrated: Record<string, unknown> = {};
    for (const colName of config.expose) {
      hydrated[colName] = rawRow[baseProjectionKey(colName)];
    }

    for (const rel of compiledRelations) {
      const relObj: Record<string, unknown> = {};
      let allNull = true;
      for (const relColName of rel.expose) {
        const value = rawRow[relationProjectionKey(rel.name, relColName)];
        relObj[relColName] = value;
        if (value !== null && value !== undefined) {
          allNull = false;
        }
      }
      hydrated[rel.name] = rel.join === "left" && allNull ? null : relObj;
    }

    return entity.parseRow(hydrated);
  };

  const resolveScope = (ctx: TalvyContext): SQL | undefined => {
    if (config.scope === undefined) {
      return undefined;
    }
    return config.scope(ctx, config.table);
  };

  const adapter: EntityAdapter<Record<string, unknown>, DrizzleSqliteTx> = {
    async select({ ctx, filters, orderBy, limit, aggregate }) {
      const entity = requireCompiled();
      const conditions: SQL[] = [];

      const scopeCondition = resolveScope(ctx);
      if (scopeCondition !== undefined) {
        conditions.push(scopeCondition);
      }

      for (const [paramName, rawValue] of Object.entries(filters)) {
        if (rawValue === undefined) {
          continue;
        }
        const rule = Object.prototype.hasOwnProperty.call(entity.filterRules, paramName)
          ? entity.filterRules[paramName]
          : undefined;
        if (rule === undefined) {
          throw new TalvyError(
            "INVALID_INPUT",
            `Unknown filter "${paramName}" for entity "${entity.name}"`,
          );
        }

        const column = columnByPath.get(rule.path);
        if (column === undefined) {
          throw new TalvyError(
            "INVALID_INPUT",
            `Filter column "${rule.path}" is not exposed on entity "${entity.name}"`,
          );
        }

        switch (rule.operator) {
          case "eq":
            conditions.push(eq(column, rawValue));
            break;
          case "gte":
            conditions.push(gte(column, rawValue));
            break;
          case "lte":
            conditions.push(lte(column, rawValue));
            break;
          case "contains":
            if (typeof rawValue !== "string") {
              throw new TalvyError(
                "INVALID_INPUT",
                `Contains filter "${paramName}" expects a string value`,
              );
            }
            conditions.push(buildContainsCondition(column, rawValue));
            break;
          default: {
            const _exhaustive: never = rule.operator;
            return _exhaustive;
          }
        }
      }

      const whereClause = conditions.length > 0 ? and(...conditions) : undefined;

      const orderCol = columnByPath.get(orderBy.field);
      if (orderCol === undefined) {
        throw new TalvyError(
          "INVALID_INPUT",
          `Order column "${orderBy.field}" is not exposed on entity "${entity.name}"`,
        );
      }

      const primaryOrder =
        orderBy.direction === "desc" ? desc(orderCol) : asc(orderCol);
      const orderClauses: readonly SQL[] =
        orderBy.field === keyName ? [primaryOrder] : [primaryOrder, asc(baseKeyCol)];

      let selectQuery: DynamicSqliteSelect = applyJoins<DynamicSqliteSelect>(
        config.db.select(selectProjection).from(config.table).$dynamic(),
        compiledRelations,
      );

      if (whereClause !== undefined) {
        selectQuery = selectQuery.where(whereClause);
      }

      const rawRows = await selectQuery.orderBy(...orderClauses).limit(limit);
      const rows = rawRows.map((rawRow) => hydrateRow(rawRow, entity));
      const ids: EntityId[] = rows.map((row) => entity.getPrimaryId(row));

      if (aggregate.kind === "count") {
        return {
          rows,
          ids,
          total: rows.length,
          sqlQueries: 1,
        };
      }

      const aggColumn = columnByPath.get(aggregate.field);
      if (aggColumn === undefined) {
        throw new TalvyError(
          "INVALID_INPUT",
          `Aggregate field "${aggregate.field}" is not exposed on entity "${entity.name}"`,
        );
      }

      let windowQuery: DynamicWindowSelect = applyJoins<DynamicWindowSelect>(
        config.db
          .select({
            __v: sql<number | null>`${aggColumn}`.as("__v"),
          })
          .from(config.table)
          .$dynamic(),
        compiledRelations,
      );

      if (whereClause !== undefined) {
        windowQuery = windowQuery.where(whereClause);
      }

      const windowSubquery = windowQuery
        .orderBy(...orderClauses)
        .limit(limit)
        .as("__talvy_window");

      const aggExpr = buildAggregateSql(aggregate.kind, windowSubquery.__v);
      const aggRows = await config.db.select({ agg: aggExpr }).from(windowSubquery);
      const rawAgg = aggRows[0]?.agg ?? null;

      let total: number | null = null;
      if (typeof rawAgg === "number" && Number.isFinite(rawAgg)) {
        total = aggregate.kind === "avg" ? roundAverage(rawAgg) : rawAgg;
      }

      return {
        rows,
        ids,
        total,
        sqlQueries: 2,
      };
    },

    async loadByIds({ ctx, ids, tx }) {
      if (ids.length === 0) {
        return [];
      }

      const entity = requireCompiled();
      const executor: DrizzleSqliteExecutor = tx ?? config.db;
      const conditions: SQL[] = [inArray(baseKeyCol, [...ids])];

      const scopeCondition = resolveScope(ctx);
      if (scopeCondition !== undefined) {
        conditions.push(scopeCondition);
      }

      const loadQuery = applyJoins<DynamicSqliteSelect>(
        executor.select(selectProjection).from(config.table).$dynamic(),
        compiledRelations,
      );

      const rawRows = await loadQuery.where(and(...conditions));
      return rawRows.map((rawRow) => hydrateRow(rawRow, entity));
    },

    async transaction<TResult>(fn: (tx: DrizzleSqliteTx) => Promise<TResult>) {
      return config.db.transaction(async (tx) => fn(tx));
    },
  };

  compiled = defineEntity<TShape, Record<string, unknown>, TCtx, DrizzleSqliteTx>({
    name: config.name,
    schema: config.schema,
    expose: config.expose,
    ...(config.key !== undefined ? { key: config.key } : {}),
    ...(Object.keys(entityRelations).length > 0 ? { relations: entityRelations } : {}),
    adapter,
    ...(config.actions !== undefined ? { actions: config.actions } : {}),
    ...(config.maxRows !== undefined ? { maxRows: config.maxRows } : {}),
    ...(config.defaultLimit !== undefined ? { defaultLimit: config.defaultLimit } : {}),
    ...(config.defaultOrderBy !== undefined
      ? { defaultOrderBy: config.defaultOrderBy }
      : {}),
    ...(config.filters !== undefined ? { filters: config.filters } : {}),
    ...(config.description !== undefined ? { description: config.description } : {}),
    ...(config.compactPreview !== undefined
      ? { compactPreview: config.compactPreview }
      : {}),
    ...(config.authorizeRead !== undefined ? { authorizeRead: config.authorizeRead } : {}),
  });

  return compiled;
}
