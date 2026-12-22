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
  type EntityExpandResult,
  type EntityId,
  type FilterOperator,
  type OptimizationConfig,
  type OrderBySpec,
  type RelationCardinality,
  type RelationExposeConfig,
  type TalvyContext,
} from "@talvy/core";
import {
  buildContainsCondition,
  type DrizzleSqliteDb,
  type DrizzleSqliteExecutor,
  type DrizzleSqliteTx,
} from "./dialect.js";

const DEFAULT_MAX_ITEMS_PER_PARENT = 10;
const MAX_ITEMS_PER_PARENT_CAP = 100;

export type DrizzleJoinType = "left" | "inner";

export interface DrizzleRelationConfig<TRelTable extends SQLiteTable = SQLiteTable> {
  readonly table: TRelTable;
  readonly localKey: string;
  readonly targetKey?: string;
  readonly join?: DrizzleJoinType;
  readonly expose: readonly string[];
  readonly lazy?: boolean;
  readonly cardinality?: RelationCardinality;
  readonly maxItemsPerParent?: number;
  readonly scope?: (ctx: TalvyContext, table: TRelTable) => SQL | undefined;
}

export type DrizzleRelationsConfig<
  TRelTables extends Readonly<Record<string, SQLiteTable>> = Readonly<
    Record<string, SQLiteTable>
  >,
> = {
  readonly [K in keyof TRelTables]: DrizzleRelationConfig<TRelTables[K]>;
};

export interface DrizzleEntityConfig<
  TTable extends SQLiteTable,
  TShape extends z.ZodRawShape,
  TCtx extends TalvyContext = TalvyContext,
  TRelTables extends Readonly<Record<string, SQLiteTable>> = Readonly<
    Record<string, SQLiteTable>
  >,
> {
  readonly name: string;
  readonly db: DrizzleSqliteDb;
  readonly table: TTable;
  readonly schema: z.ZodObject<TShape>;
  readonly expose: readonly (keyof TShape & string)[];
  readonly key?: keyof TShape & string;
  readonly relations?: DrizzleRelationsConfig<TRelTables>;
  readonly scope?: (ctx: TalvyContext, table: TTable) => SQL | undefined;
  readonly maxRows?: number;
  readonly defaultLimit?: number;
  readonly defaultOrderBy?: OrderBySpec;
  readonly filters?: Readonly<Record<string, readonly FilterOperator[]>>;
  readonly description?: string;
  readonly optimization?: OptimizationConfig;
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
  readonly cardinality: RelationCardinality;
  readonly lazy: boolean;
  readonly maxItemsPerParent: number;
  readonly join: DrizzleJoinType;
  readonly localKey: string;
  readonly targetKey: string;
  readonly localCol: SQLiteColumn;
  readonly rawTable: SQLiteTable;
  readonly rawColumns: Readonly<Record<string, SQLiteColumn>>;
  readonly rawTargetCol: SQLiteColumn;
  readonly rawIdCol: SQLiteColumn | undefined;
  readonly aliasedTable: SQLiteTable;
  readonly aliasedTargetCol: SQLiteColumn;
  readonly aliasedColumns: Readonly<Record<string, SQLiteColumn>>;
  readonly expose: readonly string[];
  readonly resolveJoinScope: ((ctx: TalvyContext) => SQL | undefined) | undefined;
  readonly resolveExpandScope: ((ctx: TalvyContext) => SQL | undefined) | undefined;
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

function isRelationTableProxy<TRelTable extends SQLiteTable>(
  candidate: SQLiteTable,
  source: TRelTable,
): candidate is TRelTable {
  const sourceCols = getTableColumns(source);
  const candidateCols = getTableColumns(candidate);
  for (const colName of Object.keys(sourceCols)) {
    if (!Object.prototype.hasOwnProperty.call(candidateCols, colName)) {
      return false;
    }
  }
  return true;
}

function baseProjectionKey(colName: string): string {
  return `__b_${colName}`;
}

function relationProjectionKey(relName: string, colName: string): string {
  return `__r_${relName}__${colName}`;
}

function expandProjectionKey(colName: string): string {
  return `__e_${colName}`;
}

function localKeyProjectionKey(localKey: string): string {
  return `__lk_${localKey}`;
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
>(
  initial: TQuery,
  relations: readonly CompiledDrizzleRelation[],
  ctx: TalvyContext,
): TQuery {
  let query = initial;
  for (const rel of relations) {
    const baseJoinCondition = eq(rel.localCol, rel.aliasedTargetCol);
    const relScope = rel.resolveJoinScope?.(ctx);
    const joinCondition =
      relScope !== undefined
        ? (and(baseJoinCondition, relScope) ?? baseJoinCondition)
        : baseJoinCondition;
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

function buildSelectProjection(
  baseExpose: readonly string[],
  baseColumns: Readonly<Record<string, SQLiteColumn>>,
  activeRelations: readonly CompiledDrizzleRelation[],
): Record<string, SQLiteColumn> {
  const projection: Record<string, SQLiteColumn> = {};
  for (const colName of baseExpose) {
    const col = getOwnColumn(baseColumns, colName);
    if (col !== undefined) {
      projection[baseProjectionKey(colName)] = col;
    }
  }
  for (const rel of activeRelations) {
    for (const relColName of rel.expose) {
      const aliasedCol = getOwnColumn(rel.aliasedColumns, relColName);
      if (aliasedCol !== undefined) {
        projection[relationProjectionKey(rel.name, relColName)] = aliasedCol;
      }
    }
  }
  return projection;
}

function compileRelation<TRelTable extends SQLiteTable>(
  entityName: string,
  relName: string,
  relConfig: DrizzleRelationConfig<TRelTable>,
  baseColumns: Readonly<Record<string, SQLiteColumn>>,
): CompiledDrizzleRelation {
  const joinType: DrizzleJoinType = relConfig.join ?? "left";
  if (joinType !== "left" && joinType !== "inner") {
    throw new TalvyError(
      "INVALID_ENTITY",
      `Entity "${entityName}" relation "${relName}" join must be "left" or "inner"`,
    );
  }

  const cardinality: RelationCardinality = relConfig.cardinality ?? "one";
  if (cardinality !== "one" && cardinality !== "many") {
    throw new TalvyError(
      "INVALID_ENTITY",
      `Entity "${entityName}" relation "${relName}" cardinality must be "one" or "many"`,
    );
  }

  if (cardinality === "many" && relConfig.lazy === false) {
    throw new TalvyError(
      "INVALID_ENTITY",
      `Entity "${entityName}" relation "${relName}" with cardinality "many" cannot set lazy: false because 1:N joins multiply base rows`,
    );
  }

  const lazy: boolean = relConfig.lazy ?? cardinality === "many";
  if (typeof lazy !== "boolean") {
    throw new TalvyError(
      "INVALID_ENTITY",
      `Entity "${entityName}" relation "${relName}" lazy must be a boolean`,
    );
  }

  const maxItemsPerParent =
    relConfig.maxItemsPerParent ?? DEFAULT_MAX_ITEMS_PER_PARENT;
  if (
    !Number.isInteger(maxItemsPerParent) ||
    maxItemsPerParent < 1 ||
    maxItemsPerParent > MAX_ITEMS_PER_PARENT_CAP
  ) {
    throw new TalvyError(
      "INVALID_ENTITY",
      `Entity "${entityName}" relation "${relName}" maxItemsPerParent must be an integer between 1 and ${MAX_ITEMS_PER_PARENT_CAP}`,
    );
  }

  const localCol = getOwnColumn(baseColumns, relConfig.localKey);
  if (localCol === undefined) {
    throw new TalvyError(
      "INVALID_ENTITY",
      `Entity "${entityName}" relation "${relName}" localKey "${relConfig.localKey}" does not exist on base table`,
    );
  }

  if (!Array.isArray(relConfig.expose) || relConfig.expose.length === 0) {
    throw new TalvyError(
      "INVALID_ENTITY",
      `Entity "${entityName}" relation "${relName}" must expose at least one column`,
    );
  }

  if (
    cardinality === "many" &&
    (relConfig.targetKey === undefined || relConfig.targetKey.length === 0)
  ) {
    throw new TalvyError(
      "INVALID_ENTITY",
      `Entity "${entityName}" relation "${relName}" with cardinality "many" must specify an explicit "targetKey"`,
    );
  }

  const targetKey = relConfig.targetKey ?? "id";
  const rawColumns: Readonly<Record<string, SQLiteColumn>> = getTableColumns(
    relConfig.table,
  );
  const rawTargetCol = getOwnColumn(rawColumns, targetKey);
  if (rawTargetCol === undefined) {
    throw new TalvyError(
      "INVALID_ENTITY",
      `Entity "${entityName}" relation "${relName}" targetKey "${targetKey}" does not exist on relation table`,
    );
  }

  for (const relColName of relConfig.expose) {
    if (getOwnColumn(rawColumns, relColName) === undefined) {
      throw new TalvyError(
        "INVALID_ENTITY",
        `Entity "${entityName}" relation "${relName}" cannot expose unknown column "${relColName}"`,
      );
    }
  }

  const aliasedTable: SQLiteTable = alias(relConfig.table, `__rel_${relName}`);
  if (!isRelationTableProxy(aliasedTable, relConfig.table)) {
    throw new TalvyError(
      "INTERNAL_ERROR",
      `Failed to create aliased table proxy for relation "${relName}"`,
    );
  }

  const aliasedColumns: Readonly<Record<string, SQLiteColumn>> =
    getTableColumns(aliasedTable);
  const aliasedTargetCol = getOwnColumn(aliasedColumns, targetKey);
  if (aliasedTargetCol === undefined) {
    throw new TalvyError(
      "INTERNAL_ERROR",
      `Failed to resolve aliased targetKey "${targetKey}" for relation "${relName}"`,
    );
  }

  for (const relColName of relConfig.expose) {
    if (getOwnColumn(aliasedColumns, relColName) === undefined) {
      throw new TalvyError(
        "INTERNAL_ERROR",
        `Failed to resolve aliased column "${relColName}" for relation "${relName}"`,
      );
    }
  }

  const scopeFn = relConfig.scope;
  return {
    name: relName,
    cardinality,
    lazy,
    maxItemsPerParent,
    join: joinType,
    localKey: relConfig.localKey,
    targetKey,
    localCol,
    rawTable: relConfig.table,
    rawColumns,
    rawTargetCol,
    rawIdCol: getOwnColumn(rawColumns, "id"),
    aliasedTable,
    aliasedTargetCol,
    aliasedColumns,
    expose: [...relConfig.expose],
    resolveJoinScope:
      scopeFn !== undefined ? (ctx) => scopeFn(ctx, aliasedTable) : undefined,
    resolveExpandScope:
      scopeFn !== undefined ? (ctx) => scopeFn(ctx, relConfig.table) : undefined,
  };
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

function getParentLookupKey(
  rel: CompiledDrizzleRelation,
  keyName: string,
  parentId: EntityId,
  parentKeyLookup: ReadonlyMap<string, ReadonlyMap<string, EntityId | null>>,
): EntityId | null {
  if (rel.localKey === keyName) {
    return parentId;
  }
  return parentKeyLookup.get(rel.localKey)?.get(String(parentId)) ?? null;
}

export function drizzleEntity<
  TTable extends SQLiteTable,
  TShape extends z.ZodRawShape,
  TCtx extends TalvyContext = TalvyContext,
  TRelTables extends Readonly<Record<string, SQLiteTable>> = Readonly<
    Record<string, SQLiteTable>
  >,
>(
  config: DrizzleEntityConfig<TTable, TShape, TCtx, TRelTables>,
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

  for (const fieldName of config.expose) {
    const col = getOwnColumn(baseColumns, fieldName);
    if (col === undefined) {
      throw new TalvyError(
        "INVALID_ENTITY",
        `Entity "${config.name}" cannot expose column "${fieldName}" because it does not exist on the Drizzle table`,
      );
    }
    columnByPath.set(fieldName, col);
  }

  const baseKeyCol = getOwnColumn(baseColumns, keyName);
  if (baseKeyCol === undefined) {
    throw new TalvyError(
      "INVALID_ENTITY",
      `Entity "${config.name}" primary key "${keyName}" does not exist on the Drizzle table`,
    );
  }

  const compiledRelations: CompiledDrizzleRelation[] = [];
  const relationByName = new Map<string, CompiledDrizzleRelation>();
  const entityRelations: Record<string, RelationExposeConfig> = {};

  if (config.relations !== undefined) {
    const relations = config.relations;
    for (const relName in relations) {
      if (!Object.prototype.hasOwnProperty.call(relations, relName)) {
        continue;
      }
      const relConfig = relations[relName];
      const compiledRel = compileRelation(
        config.name,
        relName,
        relConfig,
        baseColumns,
      );

      if (compiledRel.cardinality === "one") {
        for (const relColName of compiledRel.expose) {
          const aliasedCol = getOwnColumn(compiledRel.aliasedColumns, relColName);
          if (aliasedCol !== undefined) {
            columnByPath.set(`${relName}.${relColName}`, aliasedCol);
          }
        }
      }

      compiledRelations.push(compiledRel);
      relationByName.set(relName, compiledRel);
      entityRelations[relName] = {
        expose: [...compiledRel.expose],
        lazy: compiledRel.lazy,
        cardinality: compiledRel.cardinality,
        maxItemsPerParent: compiledRel.maxItemsPerParent,
      };
    }
  }

  const eagerRelations = compiledRelations.filter(
    (rel) => rel.cardinality === "one" && !rel.lazy,
  );
  const eagerSelectProjection = buildSelectProjection(
    config.expose,
    baseColumns,
    eagerRelations,
  );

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
    activeRelations: readonly CompiledDrizzleRelation[],
  ): Record<string, unknown> => {
    const hydrated: Record<string, unknown> = {};
    for (const colName of config.expose) {
      hydrated[colName] = rawRow[baseProjectionKey(colName)];
    }

    for (const rel of activeRelations) {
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
      const referencedRelations = new Set<string>();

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

        if (rule.relationName !== null) {
          referencedRelations.add(rule.relationName);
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

      const orderField = Object.prototype.hasOwnProperty.call(entity.fields, orderBy.field)
        ? entity.fields[orderBy.field]
        : undefined;
      if (orderField !== undefined && orderField.relationName !== null) {
        referencedRelations.add(orderField.relationName);
      }

      if (aggregate.kind !== "count") {
        const aggField = Object.prototype.hasOwnProperty.call(
          entity.fields,
          aggregate.field,
        )
          ? entity.fields[aggregate.field]
          : undefined;
        if (aggField !== undefined && aggField.relationName !== null) {
          referencedRelations.add(aggField.relationName);
        }
      }

      const activeRelations = compiledRelations.filter(
        (rel) =>
          rel.cardinality === "one" && (!rel.lazy || referencedRelations.has(rel.name)),
      );
      const selectProjection = buildSelectProjection(
        config.expose,
        baseColumns,
        activeRelations,
      );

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
        activeRelations,
        ctx,
      );

      if (whereClause !== undefined) {
        selectQuery = selectQuery.where(whereClause);
      }

      const rawRows = await selectQuery.orderBy(...orderClauses).limit(limit);
      const rows = rawRows.map((rawRow) => hydrateRow(rawRow, entity, activeRelations));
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
        activeRelations,
        ctx,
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
        executor.select(eagerSelectProjection).from(config.table).$dynamic(),
        eagerRelations,
        ctx,
      );

      const rawRows = await loadQuery.where(and(...conditions));
      return rawRows.map((rawRow) => hydrateRow(rawRow, entity, eagerRelations));
    },

    async expand({ ctx, parentIds, relations, limitPerParent }): Promise<EntityExpandResult> {
      if (parentIds.length === 0) {
        return { expandedByParentId: {}, sqlQueries: 0 };
      }

      const requestedRelations: CompiledDrizzleRelation[] = [];
      for (const relName of relations) {
        const rel = relationByName.get(relName);
        if (rel === undefined) {
          throw new TalvyError(
            "INVALID_INPUT",
            `Unknown relation "${relName}" for entity "${config.name}"`,
          );
        }
        requestedRelations.push(rel);
      }

      const expandedByParentId: Record<string, Record<string, unknown>> = {};
      for (const parentId of parentIds) {
        expandedByParentId[String(parentId)] = {};
      }

      let sqlQueries = 0;

      const neededLocalKeys = new Set<string>();
      for (const rel of requestedRelations) {
        if (rel.localKey !== keyName) {
          neededLocalKeys.add(rel.localKey);
        }
      }

      const parentKeyLookup = new Map<string, Map<string, EntityId | null>>();
      if (neededLocalKeys.size > 0) {
        const fkProjection: Record<string, SQLiteColumn> = {
          __pk: baseKeyCol,
        };
        for (const localKey of neededLocalKeys) {
          const col = getOwnColumn(baseColumns, localKey);
          if (col !== undefined) {
            fkProjection[localKeyProjectionKey(localKey)] = col;
          }
          parentKeyLookup.set(localKey, new Map<string, EntityId | null>());
        }

        const fkConditions: SQL[] = [inArray(baseKeyCol, [...parentIds])];
        const baseScope = resolveScope(ctx);
        if (baseScope !== undefined) {
          fkConditions.push(baseScope);
        }

        const fkQuery: DynamicSqliteSelect = config.db
          .select(fkProjection)
          .from(config.table)
          .$dynamic()
          .where(and(...fkConditions));
        const fkRows = await fkQuery;
        sqlQueries += 1;

        for (const row of fkRows) {
          const pkVal = row["__pk"];
          if (typeof pkVal !== "string" && typeof pkVal !== "number") {
            continue;
          }
          const pkKey = String(pkVal);
          for (const localKey of neededLocalKeys) {
            const lkVal = row[localKeyProjectionKey(localKey)];
            const normalizedFk: EntityId | null =
              typeof lkVal === "string" || typeof lkVal === "number" ? lkVal : null;
            parentKeyLookup.get(localKey)?.set(pkKey, normalizedFk);
          }
        }
      }

      for (const rel of requestedRelations) {
        const lookupKeySet = new Set<EntityId>();
        for (const parentId of parentIds) {
          const lookupKey = getParentLookupKey(rel, keyName, parentId, parentKeyLookup);
          if (lookupKey !== null) {
            lookupKeySet.add(lookupKey);
          }
        }

        const lookupKeys = [...lookupKeySet];
        if (lookupKeys.length === 0) {
          for (const parentId of parentIds) {
            const bucket = expandedByParentId[String(parentId)];
            if (bucket !== undefined) {
              bucket[rel.name] = rel.cardinality === "many" ? [] : null;
            }
          }
          continue;
        }

        const targetInExpose = rel.expose.includes(rel.targetKey);
        const fkProjKey = targetInExpose
          ? expandProjectionKey(rel.targetKey)
          : "__fk";
        const expandProjection: Record<string, SQLiteColumn> = {};
        if (!targetInExpose) {
          expandProjection["__fk"] = rel.rawTargetCol;
        }
        for (const colName of rel.expose) {
          const col = getOwnColumn(rel.rawColumns, colName);
          if (col !== undefined) {
            expandProjection[expandProjectionKey(colName)] = col;
          }
        }

        const whereConditions: SQL[] = [inArray(rel.rawTargetCol, lookupKeys)];
        const relScope = rel.resolveExpandScope?.(ctx);
        if (relScope !== undefined) {
          whereConditions.push(relScope);
        }

        let expandQuery: DynamicSqliteSelect = config.db
          .select(expandProjection)
          .from(rel.rawTable)
          .$dynamic()
          .where(and(...whereConditions));
        if (rel.cardinality === "many" && rel.rawIdCol !== undefined) {
          expandQuery = expandQuery.orderBy(asc(rel.rawIdCol));
        }

        const rawRows = await expandQuery;
        sqlQueries += 1;

        switch (rel.cardinality) {
          case "one": {
            const rowByTargetKey = new Map<string, Record<string, unknown>>();
            for (const rawRow of rawRows) {
              const fkVal = rawRow[fkProjKey];
              if (typeof fkVal !== "string" && typeof fkVal !== "number") {
                continue;
              }
              const fkKey = String(fkVal);
              if (!rowByTargetKey.has(fkKey)) {
                const exposedObj: Record<string, unknown> = {};
                for (const colName of rel.expose) {
                  exposedObj[colName] = rawRow[expandProjectionKey(colName)];
                }
                rowByTargetKey.set(fkKey, exposedObj);
              }
            }

            for (const parentId of parentIds) {
              const lookupKey = getParentLookupKey(
                rel,
                keyName,
                parentId,
                parentKeyLookup,
              );
              const targetRow =
                lookupKey !== null
                  ? (rowByTargetKey.get(String(lookupKey)) ?? null)
                  : null;
              const bucket = expandedByParentId[String(parentId)];
              if (bucket !== undefined) {
                bucket[rel.name] = targetRow;
              }
            }
            break;
          }
          case "many": {
            const effectiveLimit = Math.min(
              limitPerParent ?? rel.maxItemsPerParent,
              rel.maxItemsPerParent,
            );
            const rowsByTargetKey = new Map<string, Record<string, unknown>[]>();
            for (const rawRow of rawRows) {
              const fkVal = rawRow[fkProjKey];
              if (typeof fkVal !== "string" && typeof fkVal !== "number") {
                continue;
              }
              const fkKey = String(fkVal);
              let list = rowsByTargetKey.get(fkKey);
              if (list === undefined) {
                list = [];
                rowsByTargetKey.set(fkKey, list);
              }
              if (list.length >= effectiveLimit) {
                continue;
              }
              const exposedObj: Record<string, unknown> = {};
              for (const colName of rel.expose) {
                exposedObj[colName] = rawRow[expandProjectionKey(colName)];
              }
              list.push(exposedObj);
            }

            for (const parentId of parentIds) {
              const lookupKey = getParentLookupKey(
                rel,
                keyName,
                parentId,
                parentKeyLookup,
              );
              const childRows =
                lookupKey !== null
                  ? (rowsByTargetKey.get(String(lookupKey)) ?? [])
                  : [];
              const bucket = expandedByParentId[String(parentId)];
              if (bucket !== undefined) {
                bucket[rel.name] = childRows;
              }
            }
            break;
          }
          default: {
            const _exhaustive: never = rel.cardinality;
            return _exhaustive;
          }
        }
      }

      return {
        expandedByParentId,
        sqlQueries,
      };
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
    ...(config.optimization !== undefined ? { optimization: config.optimization } : {}),
    ...(config.compactPreview !== undefined
      ? { compactPreview: config.compactPreview }
      : {}),
    ...(config.authorizeRead !== undefined ? { authorizeRead: config.authorizeRead } : {}),
  });

  return compiled;
}
