import {
  SQL,
  type Subquery,
  and,
  asc,
  desc,
  eq,
  getTableColumns,
  getTableName,
  gt,
  gte,
  inArray,
  is,
  isNotNull,
  isNull,
  lt,
  lte,
  sql,
} from "drizzle-orm";
import {
  alias as sqliteAlias,
  type SQLiteColumn,
  type SQLiteTable,
} from "drizzle-orm/sqlite-core";
import {
  alias as pgAlias,
  PgTable,
  type PgColumn,
} from "drizzle-orm/pg-core";
import {
  alias as mysqlAlias,
  type MySqlColumn,
  type MySqlTable,
} from "drizzle-orm/mysql-core";
import { z } from "zod";
import {
  TalvyError,
  authorizeRelationRead,
  defineEntity,
  getScopeRequest,
  narrowScopeRequest,
  resolveFilterConditions,
  resolvePage,
  resolveScope,
  type AnyActionDefinition,
  type AggregateSpec,
  type CompiledEntity,
  type ComputedFieldConfig,
  type EntityAccess,
  type EntityAdapter,
  type EntityExpandResult,
  type EntityId,
  type EntityTransactionOptions,
  type FilterOperator,
  type OptimizationConfig,
  type OrderBySpec,
  type ManyToManyConfig,
  type RelationTarget,
  type RelationCardinality,
  type RelationExposeConfig,
  type ScopeQuestion,
  type ScopeRequest,
  type ScopeResult,
  type TalvyContext,
} from "@talvy/core";
import { hasSession } from "@talvy/core/http";
import {
  buildContainsCondition,
  buildMysqlContainsCondition,
  buildPgContainsCondition,
  detectTableDialect,
  isMysqlTable,
  isPgTable,
  isSqliteTable,
  type DrizzleDb,
  type DrizzleMysqlDb,
  type DrizzleMysqlExecutor,
  type DrizzleMysqlTx,
  type DrizzlePgDb,
  type DrizzlePgExecutor,
  type DrizzlePgTx,
  type DrizzleSqliteDb,
  type DrizzleSqliteExecutor,
  type DrizzleSqliteTx,
  type DrizzleTable,
  type DrizzleTx,
  type TalvySqlDialect,
} from "./dialect.js";
import { completeEntitySchema } from "./infer-schema.js";

const DEFAULT_MAX_ITEMS_PER_PARENT = 10;
const MAX_ITEMS_PER_PARENT_CAP = 100;
const COUNT_PROJECTION_KEY = "__count";

export type DrizzleJoinType = "left" | "inner";

/** A column of the table, or a field the schema declares. `NoInfer` keeps a misspelled name from defining the schema. */
export type DrizzleFieldName<TTable extends DrizzleTable, TShape extends z.ZodRawShape> = NoInfer<
  (keyof TTable["_"]["columns"] | keyof TShape) & string
>;

const sqlTarget = Symbol("Drizzle relation target");

export interface DrizzleRelationTarget<TTable extends DrizzleTable, TCtx extends TalvyContext>
  extends RelationTarget<TCtx> {
  readonly [sqlTarget]: {
    readonly db: DrizzleDb;
    readonly table: TTable;
    readonly resolveScope: (request: ScopeRequest<TalvyContext | null>) => Promise<readonly SQL[]>;
  };
}

interface DrizzleManyToManyBaseConfig<
  TTable extends DrizzleTable,
  TThrough extends TTable,
  TCtx extends TalvyContext = TalvyContext,
> extends ManyToManyConfig<DrizzleRelationTarget<TTable, TCtx>> {
  readonly through: TThrough;
  readonly sourceKey: NoInfer<keyof TThrough["_"]["columns"] & string>;
  readonly targetKey: NoInfer<keyof TThrough["_"]["columns"] & string>;
}

export type DrizzleManyToManyConfig<
  TTable extends DrizzleTable,
  TThrough extends TTable,
  TCtx extends TalvyContext = TalvyContext,
> =
  | (DrizzleManyToManyBaseConfig<TTable, TThrough, TCtx> & {
      readonly access?: "authenticated";
      /** Restricts the join rows. The target entity supplies its own scope. */
      readonly scope?: (ctx: TalvyContext, table: TThrough, request: ScopeRequest) => ScopeResult<SQL>;
    })
  | (DrizzleManyToManyBaseConfig<TTable, TThrough, TCtx> & {
      readonly access: "public";
      /** Restricts the join rows. The target entity supplies its own scope. */
      readonly scope?: (
        ctx: TalvyContext | null,
        table: TThrough,
        request: ScopeRequest<TalvyContext | null>,
      ) => ScopeResult<SQL>;
    });

export type DrizzleRelationConfig<TRelTable extends SQLiteTable = SQLiteTable, TCtx extends TalvyContext = TalvyContext> =
  | GenericRelationConfig<TRelTable>
  | DrizzleManyToManyConfig<SQLiteTable, TRelTable, TCtx>;

export type DrizzleRelationsConfig<
  TRelTables extends Readonly<Record<string, SQLiteTable>> = Readonly<
    Record<string, SQLiteTable>
  >,
  TCtx extends TalvyContext = TalvyContext,
> = {
  readonly [K in keyof TRelTables]: DrizzleRelationConfig<TRelTables[K], TCtx>;
};

interface DrizzleEntityBaseConfig<
  TTable extends SQLiteTable,
  TShape extends z.ZodRawShape,
  TCtx extends TalvyContext,
  TRelTables extends Readonly<Record<string, SQLiteTable>>,
> {
  readonly name: string;
  readonly dialect?: "sqlite";
  readonly db: DrizzleSqliteDb;
  readonly table: TTable;
  /**
   * Zod schema of the exposed fields. Every exposed column and relation it leaves out is inferred from the table, so
   * omit it, or declare only the fields that need a refinement.
   */
  readonly schema?: z.ZodObject<TShape>;
  readonly expose: readonly DrizzleFieldName<TTable, TShape>[];
  readonly privateColumns?: readonly string[];
  readonly key?: DrizzleFieldName<TTable, TShape>;
  readonly computed?: Readonly<Record<string, ComputedFieldConfig>>;
  readonly relations?: DrizzleRelationsConfig<TRelTables, TCtx>;
  readonly maxRows?: number;
  readonly defaultLimit?: number;
  readonly defaultOrderBy?: OrderBySpec;
  readonly filters?: Readonly<Record<string, readonly FilterOperator[]>>;
  readonly description?: string;
  readonly optimization?: OptimizationConfig;
  readonly compactPreview?: (
    row: Readonly<Record<string, unknown>>,
  ) => Readonly<Record<string, unknown>>;
  readonly actions?: Readonly<
    Record<
      string,
      AnyActionDefinition<Record<string, unknown>, z.ZodRawShape, TCtx, DrizzleSqliteTx>
    >
  >;
}

export type DrizzleEntityConfig<
  TTable extends SQLiteTable,
  TShape extends z.ZodRawShape = Record<never, never>,
  TCtx extends TalvyContext = TalvyContext,
  TRelTables extends Readonly<Record<string, SQLiteTable>> = Readonly<
    Record<string, SQLiteTable>
  >,
> =
  | (DrizzleEntityBaseConfig<TTable, TShape, TCtx, TRelTables> & {
      readonly access?: "authenticated";
      /**
       * Row-level filter, sync or async. It must return a condition for every caller: `undefined`, `null`, a thrown error
       * or a rejected promise denies the read with `FORBIDDEN`. Return `sql\`1 = 1\`` to allow every row on purpose.
       *
       * One query, tool call, action or approval asks it once, however many reads that takes. `request.once(lookup)` shares
       * a remote lookup with the other scopes of the same call.
       */
      readonly scope?: (ctx: TalvyContext, table: TTable, request: ScopeRequest) => ScopeResult<SQL>;
      readonly authorizeRead?: (ctx: TCtx) => boolean | Promise<boolean>;
    })
  | (DrizzleEntityBaseConfig<TTable, TShape, TCtx, TRelTables> & {
      readonly access: "public";
      readonly scope?: (
        ctx: TalvyContext | null,
        table: TTable,
        request: ScopeRequest<TalvyContext | null>,
      ) => ScopeResult<SQL>;
      readonly authorizeRead?: never;
    });

export type DrizzlePgRelationConfig<TRelTable extends PgTable = PgTable, TCtx extends TalvyContext = TalvyContext> =
  | GenericRelationConfig<TRelTable>
  | DrizzleManyToManyConfig<PgTable, TRelTable, TCtx>;

export type DrizzlePgRelationsConfig<
  TRelTables extends Readonly<Record<string, PgTable>> = Readonly<
    Record<string, PgTable>
  >,
  TCtx extends TalvyContext = TalvyContext,
> = {
  readonly [K in keyof TRelTables]: DrizzlePgRelationConfig<TRelTables[K], TCtx>;
};

interface DrizzlePgEntityBaseConfig<
  TTable extends PgTable,
  TShape extends z.ZodRawShape,
  TCtx extends TalvyContext,
  TRelTables extends Readonly<Record<string, PgTable>>,
> {
  readonly name: string;
  readonly dialect?: "postgresql";
  readonly db: DrizzlePgDb;
  readonly table: TTable;
  /**
   * Zod schema of the exposed fields. Every exposed column and relation it leaves out is inferred from the table, so
   * omit it, or declare only the fields that need a refinement.
   */
  readonly schema?: z.ZodObject<TShape>;
  readonly expose: readonly DrizzleFieldName<TTable, TShape>[];
  readonly privateColumns?: readonly string[];
  readonly key?: DrizzleFieldName<TTable, TShape>;
  readonly computed?: Readonly<Record<string, ComputedFieldConfig>>;
  readonly relations?: DrizzlePgRelationsConfig<TRelTables, TCtx>;
  readonly maxRows?: number;
  readonly defaultLimit?: number;
  readonly defaultOrderBy?: OrderBySpec;
  readonly filters?: Readonly<Record<string, readonly FilterOperator[]>>;
  readonly description?: string;
  readonly optimization?: OptimizationConfig;
  readonly compactPreview?: (
    row: Readonly<Record<string, unknown>>,
  ) => Readonly<Record<string, unknown>>;
  readonly actions?: Readonly<
    Record<
      string,
      AnyActionDefinition<Record<string, unknown>, z.ZodRawShape, TCtx, DrizzlePgTx>
    >
  >;
}

export type DrizzlePgEntityConfig<
  TTable extends PgTable,
  TShape extends z.ZodRawShape = Record<never, never>,
  TCtx extends TalvyContext = TalvyContext,
  TRelTables extends Readonly<Record<string, PgTable>> = Readonly<
    Record<string, PgTable>
  >,
> =
  | (DrizzlePgEntityBaseConfig<TTable, TShape, TCtx, TRelTables> & {
      readonly access?: "authenticated";
      /**
       * Row-level filter, sync or async. It must return a condition for every caller: `undefined`, `null`, a thrown error
       * or a rejected promise denies the read with `FORBIDDEN`. Return `sql\`1 = 1\`` to allow every row on purpose.
       *
       * One query, tool call, action or approval asks it once, however many reads that takes. `request.once(lookup)` shares
       * a remote lookup with the other scopes of the same call.
       */
      readonly scope?: (ctx: TalvyContext, table: TTable, request: ScopeRequest) => ScopeResult<SQL>;
      readonly authorizeRead?: (ctx: TCtx) => boolean | Promise<boolean>;
    })
  | (DrizzlePgEntityBaseConfig<TTable, TShape, TCtx, TRelTables> & {
      readonly access: "public";
      readonly scope?: (
        ctx: TalvyContext | null,
        table: TTable,
        request: ScopeRequest<TalvyContext | null>,
      ) => ScopeResult<SQL>;
      readonly authorizeRead?: never;
    });

export type DrizzleMysqlRelationConfig<TRelTable extends MySqlTable = MySqlTable, TCtx extends TalvyContext = TalvyContext> =
  | GenericRelationConfig<TRelTable>
  | DrizzleManyToManyConfig<MySqlTable, TRelTable, TCtx>;

export type DrizzleMysqlRelationsConfig<
  TRelTables extends Readonly<Record<string, MySqlTable>> = Readonly<
    Record<string, MySqlTable>
  >,
  TCtx extends TalvyContext = TalvyContext,
> = {
  readonly [K in keyof TRelTables]: DrizzleMysqlRelationConfig<TRelTables[K], TCtx>;
};

interface DrizzleMysqlEntityBaseConfig<
  TTable extends MySqlTable,
  TShape extends z.ZodRawShape,
  TCtx extends TalvyContext,
  TRelTables extends Readonly<Record<string, MySqlTable>>,
> {
  readonly name: string;
  readonly dialect?: "mysql";
  readonly db: DrizzleMysqlDb;
  readonly table: TTable;
  /**
   * Zod schema of the exposed fields. Every exposed column and relation it leaves out is inferred from the table, so
   * omit it, or declare only the fields that need a refinement.
   */
  readonly schema?: z.ZodObject<TShape>;
  readonly expose: readonly DrizzleFieldName<TTable, TShape>[];
  readonly privateColumns?: readonly string[];
  readonly key?: DrizzleFieldName<TTable, TShape>;
  readonly computed?: Readonly<Record<string, ComputedFieldConfig>>;
  readonly relations?: DrizzleMysqlRelationsConfig<TRelTables, TCtx>;
  readonly maxRows?: number;
  readonly defaultLimit?: number;
  readonly defaultOrderBy?: OrderBySpec;
  readonly filters?: Readonly<Record<string, readonly FilterOperator[]>>;
  readonly description?: string;
  readonly optimization?: OptimizationConfig;
  readonly compactPreview?: (
    row: Readonly<Record<string, unknown>>,
  ) => Readonly<Record<string, unknown>>;
  readonly actions?: Readonly<
    Record<
      string,
      AnyActionDefinition<Record<string, unknown>, z.ZodRawShape, TCtx, DrizzleMysqlTx>
    >
  >;
}

export type DrizzleMysqlEntityConfig<
  TTable extends MySqlTable,
  TShape extends z.ZodRawShape = Record<never, never>,
  TCtx extends TalvyContext = TalvyContext,
  TRelTables extends Readonly<Record<string, MySqlTable>> = Readonly<
    Record<string, MySqlTable>
  >,
> =
  | (DrizzleMysqlEntityBaseConfig<TTable, TShape, TCtx, TRelTables> & {
      readonly access?: "authenticated";
      /**
       * Row-level filter, sync or async. It must return a condition for every caller: `undefined`, `null`, a thrown error
       * or a rejected promise denies the read with `FORBIDDEN`. Return `sql\`1 = 1\`` to allow every row on purpose.
       *
       * One query, tool call, action or approval asks it once, however many reads that takes. `request.once(lookup)` shares
       * a remote lookup with the other scopes of the same call.
       */
      readonly scope?: (ctx: TalvyContext, table: TTable, request: ScopeRequest) => ScopeResult<SQL>;
      readonly authorizeRead?: (ctx: TCtx) => boolean | Promise<boolean>;
    })
  | (DrizzleMysqlEntityBaseConfig<TTable, TShape, TCtx, TRelTables> & {
      readonly access: "public";
      readonly scope?: (
        ctx: TalvyContext | null,
        table: TTable,
        request: ScopeRequest<TalvyContext | null>,
      ) => ScopeResult<SQL>;
      readonly authorizeRead?: never;
    });

interface GenericDirectRelationBase<TRelTable extends DrizzleTable> {
  readonly kind?: never;
  readonly table: TRelTable;
  readonly localKey: string;
  readonly targetKey?: string;
  readonly join?: DrizzleJoinType;
  readonly expose: readonly string[];
  readonly lazy?: boolean;
  readonly cardinality?: RelationCardinality;
  readonly maxItemsPerParent?: number;
}

type GenericRelationConfig<TRelTable extends DrizzleTable> =
  | (GenericDirectRelationBase<TRelTable> & {
      readonly access?: "authenticated";
      /**
       * Row-level filter, sync or async. It must return a condition for every caller: `undefined`, `null`, a thrown error
       * or a rejected promise denies the read with `FORBIDDEN`. Return `sql\`1 = 1\`` to allow every row on purpose.
       *
       * One query, tool call, action or approval asks it once for each `table` it reads, which is an alias in a join.
       * `request.once(lookup)` shares a remote lookup with the other scopes of the same call.
       */
      readonly scope?: (ctx: TalvyContext, table: TRelTable, request: ScopeRequest) => ScopeResult<SQL>;
    })
  | (GenericDirectRelationBase<TRelTable> & {
      readonly access: "public";
      readonly scope?: (
        ctx: TalvyContext | null,
        table: TRelTable,
        request: ScopeRequest<TalvyContext | null>,
      ) => ScopeResult<SQL>;
    });

interface GenericEntityBaseConfig<
  TTable extends DrizzleTable,
  TDb extends DrizzleDb,
  TTx extends DrizzleTx,
  TShape extends z.ZodRawShape,
  TCtx extends TalvyContext,
  TRelTable extends DrizzleTable,
> {
  readonly name: string;
  readonly dialect?: TalvySqlDialect;
  readonly db: TDb;
  readonly table: TTable;
  /**
   * Zod schema of the exposed fields. Every exposed column and relation it leaves out is inferred from the table, so
   * omit it, or declare only the fields that need a refinement.
   */
  readonly schema?: z.ZodObject<TShape>;
  readonly expose: readonly DrizzleFieldName<TTable, TShape>[];
  readonly privateColumns?: readonly string[];
  readonly key?: DrizzleFieldName<TTable, TShape>;
  readonly computed?: Readonly<Record<string, ComputedFieldConfig>>;
  readonly relations?: Readonly<Record<string,
    GenericRelationConfig<TRelTable> | DrizzleManyToManyConfig<TRelTable, TRelTable, TCtx>
  >>;
  readonly maxRows?: number;
  readonly defaultLimit?: number;
  readonly defaultOrderBy?: OrderBySpec;
  readonly filters?: Readonly<Record<string, readonly FilterOperator[]>>;
  readonly description?: string;
  readonly optimization?: OptimizationConfig;
  readonly compactPreview?: (
    row: Readonly<Record<string, unknown>>,
  ) => Readonly<Record<string, unknown>>;
  readonly actions?: Readonly<
    Record<string, AnyActionDefinition<Record<string, unknown>, z.ZodRawShape, TCtx, TTx>>
  >;
}

type GenericEntityConfig<
  TTable extends DrizzleTable,
  TDb extends DrizzleDb,
  TTx extends DrizzleTx,
  TShape extends z.ZodRawShape,
  TCtx extends TalvyContext,
  TRelTable extends DrizzleTable,
> =
  | (GenericEntityBaseConfig<TTable, TDb, TTx, TShape, TCtx, TRelTable> & {
      readonly access?: "authenticated";
      readonly scope?: (ctx: TalvyContext, table: TTable, request: ScopeRequest) => ScopeResult<SQL>;
      readonly authorizeRead?: (ctx: TCtx) => boolean | Promise<boolean>;
    })
  | (GenericEntityBaseConfig<TTable, TDb, TTx, TShape, TCtx, TRelTable> & {
      readonly access: "public";
      readonly scope?: (
        ctx: TalvyContext | null,
        table: TTable,
        request: ScopeRequest<TalvyContext | null>,
      ) => ScopeResult<SQL>;
      readonly authorizeRead?: never;
    });

interface CompiledDrizzleRelation<TTable, TColumn, TCtx extends TalvyContext = TalvyContext> {
  readonly through?: { readonly table: TTable; readonly source: TColumn; readonly on: SQL };
  readonly name: string;
  readonly cardinality: RelationCardinality;
  readonly lazy: boolean;
  readonly maxItemsPerParent: number;
  readonly join: DrizzleJoinType;
  readonly localKey: string;
  readonly targetKey: string;
  readonly localCol: TColumn;
  readonly rawTable: TTable;
  readonly rawColumns: Readonly<Record<string, TColumn>>;
  readonly rawTargetCol: TColumn;
  readonly rawIdCol: TColumn | undefined;
  readonly aliasedTable: TTable;
  readonly aliasedTargetCol: TColumn;
  readonly aliasedColumns: Readonly<Record<string, TColumn>>;
  readonly expose: readonly string[];
  /** The checked scope over `aliasedTable`, or `undefined` when the relation has no scope. */
  readonly resolveAliasedScope: (request: ScopeRequest<TCtx | null>) => Promise<SQL | undefined>;
  /** The checked scope over `rawTable`, or `undefined` when the relation has no scope. */
  readonly resolveRawScope: (request: ScopeRequest<TCtx | null>) => Promise<SQL | undefined>;
}

interface ResolvedJoin<TTable> {
  readonly type: DrizzleJoinType;
  readonly table: TTable;
  readonly on: SQL;
}

interface DynamicSelect<TTable, TColumn>
  extends PromiseLike<Record<string, unknown>[]> {
  leftJoin(table: TTable, on: SQL): DynamicSelect<TTable, TColumn>;
  innerJoin(table: TTable, on: SQL): DynamicSelect<TTable, TColumn>;
  where(where: SQL | undefined): DynamicSelect<TTable, TColumn>;
  groupBy(...columns: TColumn[]): DynamicSelect<TTable, TColumn>;
  orderBy(...columns: (TColumn | SQL | SQL.Aliased)[]): DynamicSelect<TTable, TColumn>;
  limit(limit: number): DynamicSelect<TTable, TColumn>;
  offset(offset: number): DynamicSelect<TTable, TColumn>;
}

interface DynamicSubqueryBuilder<
  TTable,
  TColumn,
  TSubquery extends Subquery,
> extends PromiseLike<Record<string, unknown>[]> {
  leftJoin(table: TTable, on: SQL): DynamicSubqueryBuilder<TTable, TColumn, TSubquery>;
  innerJoin(table: TTable, on: SQL): DynamicSubqueryBuilder<TTable, TColumn, TSubquery>;
  where(where: SQL | undefined): DynamicSubqueryBuilder<TTable, TColumn, TSubquery>;
  orderBy(
    ...columns: (TColumn | SQL | SQL.Aliased)[]
  ): DynamicSubqueryBuilder<TTable, TColumn, TSubquery>;
  limit(limit: number): DynamicSubqueryBuilder<TTable, TColumn, TSubquery>;
  offset(offset: number): DynamicSubqueryBuilder<TTable, TColumn, TSubquery>;
  as(alias: string): TSubquery;
}

type WindowSubquery = Subquery & {
  readonly __v: SQL.Aliased<number | null>;
};

type RankedSubquery<TColumn> = Subquery & {
  readonly __talvy_rn: SQL.Aliased<number>;
  readonly [key: string]: TColumn | SQL.Aliased | undefined;
};

type DrizzleAnyExecutor = DrizzleSqliteExecutor | DrizzlePgExecutor | DrizzleMysqlExecutor;

interface DialectDriver<
  TTable extends DrizzleTable,
  TColumn extends SQLiteColumn | PgColumn | MySqlColumn,
  TDb extends DrizzleDb,
  TExecutor extends DrizzleAnyExecutor,
  TTx extends DrizzleTx,
> {
  readonly dialect: TalvySqlDialect;
  getColumns(table: TTable): Readonly<Record<string, TColumn>>;
  aliasTable(table: TTable, aliasName: string): TTable;
  buildContains(column: TColumn, value: string): SQL;
  selectDynamic(
    executor: TExecutor,
    projection: Record<string, TColumn | SQL>,
    table: TTable,
  ): DynamicSelect<TTable, TColumn>;
  selectWindowSubquery(
    executor: TExecutor,
    projection: { readonly __v: SQL.Aliased<number | null> },
    table: TTable,
  ): DynamicSubqueryBuilder<TTable, TColumn, WindowSubquery>;
  selectRankedSubquery(
    executor: TExecutor,
    projection: Record<string, TColumn | SQL.Aliased> & { readonly __talvy_rn: SQL.Aliased<number> },
    table: TTable,
  ): DynamicSubqueryBuilder<TTable, TColumn, RankedSubquery<TColumn>>;
  selectFromSubquery(
    executor: TExecutor,
    projection: Record<string, TColumn | SQL | SQL.Aliased>,
    subquery: Subquery,
  ): DynamicSelect<TTable, TColumn>;
  /** Like `selectDynamic`, and holds the rows until the transaction ends, so what `guard` saw stays true. */
  selectLocked(
    tx: TExecutor,
    projection: Record<string, TColumn | SQL>,
    table: TTable,
  ): DynamicSelect<TTable, TColumn>;
  transaction<TResult>(
    db: TDb,
    fn: (tx: TTx) => Promise<TResult>,
    options?: EntityTransactionOptions,
  ): Promise<TResult>;
}

function isSerializationConflictError(error: unknown): boolean {
  if (typeof error !== "object" || error === null) {
    return false;
  }
  const err = error as { code?: unknown; cause?: unknown; message?: unknown };
  const code = typeof err.code === "string" || typeof err.code === "number" ? String(err.code) : "";
  const message = typeof err.message === "string" ? err.message : "";
  if (
    code === "40001" ||
    code === "40P01" ||
    code === "1213" ||
    code === "SQLITE_BUSY" ||
    /SQLITE_BUSY|could not serialize access|deadlock (found|detected)/i.test(message)
  ) {
    return true;
  }
  return err.cause !== undefined && err.cause !== error ? isSerializationConflictError(err.cause) : false;
}

/** The database rolled the transaction back because another one got in its way, so nothing happened. */
async function reportConflict<TResult>(transaction: Promise<TResult>): Promise<TResult> {
  try {
    return await transaction;
  } catch (error) {
    if (isSerializationConflictError(error)) {
      throw new TalvyError("CONFLICT", "Another change got in the way, and nothing happened. Retry the operation.");
    }
    throw error;
  }
}

function getOwnColumn<TColumn>(
  columns: Readonly<Record<string, TColumn>>,
  name: string,
): TColumn | undefined {
  if (!Object.prototype.hasOwnProperty.call(columns, name)) {
    return undefined;
  }
  return columns[name];
}

function isRelationTableProxy<TTable extends DrizzleTable, TColumn, TSpecific extends TTable>(
  candidate: TTable,
  source: TSpecific,
  getColumns: (table: TTable) => Readonly<Record<string, TColumn>>,
): candidate is TSpecific {
  const sourceCols = getColumns(source);
  const candidateCols = getColumns(candidate);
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

function sourceProjectionKey(colName: string): string {
  return `__src_${colName}`;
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

async function resolveSqlScope(owner: string, evaluate: () => unknown): Promise<SQL> {
  const scope = await resolveScope<SQL>({
    owner,
    allowAll: "sql`1 = 1`",
    evaluate,
    check: (value) =>
      is(value, SQL)
        ? { ok: true, scope: value }
        : { ok: false, reason: "a value that is not a Drizzle SQL condition" },
  });
  // Drizzle's and() leaves raw sql`a or b` bare, and the OR would cancel every condition joined to the scope.
  return sql`(${scope})`;
}

function resolveJoins<
  TTable,
  TColumn extends SQLiteColumn | PgColumn | MySqlColumn,
  TCtx extends TalvyContext = TalvyContext,
>(
  relations: readonly CompiledDrizzleRelation<TTable, TColumn, TCtx>[],
  request: ScopeRequest<TCtx | null>,
): Promise<readonly ResolvedJoin<TTable>[]> {
  return Promise.all(
    relations.map(async (rel) => {
      const keysMatch = eq(rel.localCol, rel.aliasedTargetCol);
      const scope = await rel.resolveAliasedScope(request);
      return {
        type: rel.join,
        table: rel.aliasedTable,
        on: scope === undefined ? keysMatch : sql`${keysMatch} and ${scope}`,
      };
    }),
  );
}

function applyJoins<
  TTable,
  TQuery extends {
    leftJoin(table: TTable, on: SQL): TQuery;
    innerJoin(table: TTable, on: SQL): TQuery;
  },
>(initial: TQuery, joins: readonly ResolvedJoin<TTable>[]): TQuery {
  let query = initial;
  for (const join of joins) {
    switch (join.type) {
      case "left":
        query = query.leftJoin(join.table, join.on);
        break;
      case "inner":
        query = query.innerJoin(join.table, join.on);
        break;
      default: {
        const _exhaustive: never = join.type;
        return _exhaustive;
      }
    }
  }
  return query;
}

function buildSelectProjection<TTable, TColumn, TCtx extends TalvyContext = TalvyContext>(
  baseExpose: readonly string[],
  baseColumns: Readonly<Record<string, TColumn>>,
  activeRelations: readonly CompiledDrizzleRelation<TTable, TColumn, TCtx>[],
  options?: {
    readonly keyCol?: TColumn;
    readonly sourceColumns?: readonly string[];
    readonly relationColumns?: ReadonlyMap<string, readonly string[]>;
  },
): Record<string, TColumn> {
  const projection: Record<string, TColumn> = {};
  if (options?.keyCol !== undefined) {
    projection["__pk"] = options.keyCol;
  }
  const baseSet = new Set<string>(baseExpose);
  for (const colName of baseExpose) {
    const col = getOwnColumn(baseColumns, colName);
    if (col !== undefined) {
      projection[baseProjectionKey(colName)] = col;
    }
  }
  if (options?.sourceColumns !== undefined) {
    for (const srcColName of options.sourceColumns) {
      if (baseSet.has(srcColName)) {
        continue;
      }
      const col = getOwnColumn(baseColumns, srcColName);
      if (col !== undefined) {
        projection[sourceProjectionKey(srcColName)] = col;
      }
    }
  }
  for (const rel of activeRelations) {
    const relCols =
      options?.relationColumns !== undefined
        ? (options.relationColumns.get(rel.name) ?? [])
        : rel.expose;
    for (const relColName of relCols) {
      const aliasedCol = getOwnColumn(rel.aliasedColumns, relColName);
      if (aliasedCol !== undefined) {
        projection[relationProjectionKey(rel.name, relColName)] = aliasedCol;
      }
    }
  }
  return projection;
}

function roundAverage(value: number): number {
  return Math.round(value * 100) / 100;
}

function parseNumericAggregate(rawAgg: unknown): number | null {
  if (typeof rawAgg === "number" && Number.isFinite(rawAgg)) {
    return rawAgg;
  }
  if (typeof rawAgg === "bigint") {
    const parsed = Number(rawAgg);
    if (Number.isFinite(parsed)) {
      return parsed;
    }
  }
  if (typeof rawAgg === "string" && rawAgg.trim().length > 0) {
    const parsed = Number(rawAgg);
    if (Number.isFinite(parsed)) {
      return parsed;
    }
  }
  return null;
}

function buildAggregateSql(
  kind: Exclude<AggregateSpec["kind"], "count">,
  columnRef: SQL.Aliased<number | null> | SQL,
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

async function selectWindowAggregate<
  TTable extends DrizzleTable,
  TColumn extends SQLiteColumn | PgColumn | MySqlColumn,
  TDb extends DrizzleDb,
  TExecutor extends DrizzleAnyExecutor,
  TTx extends DrizzleTx,
>(args: {
  readonly driver: DialectDriver<TTable, TColumn, TDb, TExecutor, TTx>;
  readonly executor: TExecutor;
  readonly table: TTable;
  readonly aggColumn: TColumn;
  readonly joins: readonly ResolvedJoin<TTable>[];
  readonly whereClause: SQL | undefined;
  readonly orderClauses: readonly SQL[];
  readonly limit: number;
  readonly offset: number;
  readonly kind: Exclude<AggregateSpec["kind"], "count">;
}): Promise<number | null> {
  let windowQuery = applyJoins(
    args.driver.selectWindowSubquery(
      args.executor,
      { __v: sql<number | null>`${args.aggColumn}`.as("__v") },
      args.table,
    ),
    args.joins,
  );
  if (args.whereClause !== undefined) {
    windowQuery = windowQuery.where(args.whereClause);
  }
  windowQuery = windowQuery.orderBy(...args.orderClauses).limit(args.limit);
  if (args.offset > 0) {
    windowQuery = windowQuery.offset(args.offset);
  }
  const windowSubquery = windowQuery.as("__talvy_window");
  const aggExpr = buildAggregateSql(args.kind, windowSubquery.__v);
  const aggRows = await args.driver.selectFromSubquery(
    args.executor,
    { agg: aggExpr },
    windowSubquery,
  );
  return parseNumericAggregate(aggRows[0]?.["agg"] ?? null);
}

async function selectBoundedExpand<
  TTable extends DrizzleTable,
  TColumn extends SQLiteColumn | PgColumn | MySqlColumn,
  TDb extends DrizzleDb,
  TExecutor extends DrizzleAnyExecutor,
  TTx extends DrizzleTx,
>(args: {
  readonly driver: DialectDriver<TTable, TColumn, TDb, TExecutor, TTx>;
  readonly db: TExecutor;
  readonly table: TTable;
  readonly projection: Record<string, TColumn>;
  readonly whereClause: SQL;
  readonly join?: { readonly table: TTable; readonly on: SQL };
  readonly partitionCol: TColumn;
  readonly orderCol: TColumn | undefined;
  readonly limitPerParent: number;
  readonly singleParent: boolean;
}): Promise<readonly Record<string, unknown>[]> {
  if (args.singleParent) {
    let query = args.driver.selectDynamic(args.db, args.projection, args.table);
    if (args.join) query = query.innerJoin(args.join.table, args.join.on);
    query = query.where(args.whereClause);
    if (args.orderCol !== undefined) {
      query = query.orderBy(asc(args.orderCol));
    }
    return query.limit(args.limitPerParent);
  }
  const rnExpr =
    args.orderCol !== undefined
      ? sql<number>`row_number() over (partition by ${args.partitionCol} order by ${args.orderCol} asc)`.as("__talvy_rn")
      : sql<number>`row_number() over (partition by ${args.partitionCol})`.as("__talvy_rn");
  const innerProjection: Record<string, TColumn | SQL.Aliased> & {
    readonly __talvy_rn: SQL.Aliased<number>;
  } = {
    ...args.projection,
    __talvy_rn: rnExpr,
  };
  let inner = args.driver.selectRankedSubquery(args.db, innerProjection, args.table);
  if (args.join) inner = inner.innerJoin(args.join.table, args.join.on);
  const ranked = inner.where(args.whereClause).as("__talvy_exp");
  const outerProjection: Record<string, TColumn | SQL | SQL.Aliased> = {};
  for (const key of Object.keys(args.projection)) {
    const col = ranked[key];
    if (col !== undefined) {
      outerProjection[key] = col;
    }
  }
  return args.driver
    .selectFromSubquery(args.db, outerProjection, ranked)
    .where(lte(ranked.__talvy_rn, args.limitPerParent))
    .orderBy(asc(ranked.__talvy_rn));
}

const sqliteDriver: DialectDriver<
  SQLiteTable,
  SQLiteColumn,
  DrizzleSqliteDb,
  DrizzleSqliteExecutor,
  DrizzleSqliteTx
> = {
  dialect: "sqlite",
  getColumns(table) {
    return getTableColumns(table);
  },
  aliasTable(table, aliasName) {
    return sqliteAlias(table, aliasName);
  },
  buildContains(column, value) {
    return buildContainsCondition(column, value, "sqlite");
  },
  selectDynamic(executor, projection, table) {
    return executor.select(projection).from(table).$dynamic();
  },
  selectWindowSubquery(executor, projection, table) {
    return executor.select(projection).from(table).$dynamic();
  },
  selectRankedSubquery(executor, projection, table) {
    return executor.select(projection).from(table).$dynamic();
  },
  selectFromSubquery(executor, projection, subquery) {
    return executor.select(projection).from(subquery).$dynamic();
  },
  // SQLite has one writer. A transaction that read before another one wrote fails when it writes.
  selectLocked(tx, projection, table) {
    return tx.select(projection).from(table).$dynamic();
  },
  async transaction(db, fn, options) {
    return reportConflict(
      db.transaction(async (tx) => fn(tx), options?.isolation === "serializable" ? { behavior: "immediate" } : undefined),
    );
  },
};

const pgDriver: DialectDriver<
  PgTable,
  PgColumn,
  DrizzlePgDb,
  DrizzlePgExecutor,
  DrizzlePgTx
> = {
  dialect: "postgresql",
  getColumns(table) {
    return getTableColumns(table);
  },
  aliasTable(table, aliasName) {
    return pgAlias(table, aliasName);
  },
  buildContains(column, value) {
    return buildPgContainsCondition(column, value);
  },
  selectDynamic(executor, projection, table) {
    return executor.select(projection).from(table).$dynamic();
  },
  selectWindowSubquery(executor, projection, table) {
    return executor.select(projection).from(table).$dynamic();
  },
  selectRankedSubquery(executor, projection, table) {
    return executor.select(projection).from(table).$dynamic();
  },
  selectFromSubquery(executor, projection, subquery) {
    return executor.select(projection).from(subquery).$dynamic();
  },
  selectLocked(tx, projection, table) {
    const query = tx.select(projection).from(table).$dynamic();
    // PostgreSQL can't lock through every view. The alias leaves out the schema, which `of` doesn't accept.
    return is(table, PgTable) ? query.for("no key update", { of: pgAlias(table, getTableName(table)) }) : query;
  },
  async transaction(db, fn, options) {
    return reportConflict(
      db.transaction(
        async (tx) => fn(tx),
        options?.isolation === "serializable" ? { isolationLevel: "serializable" } : undefined,
      ),
    );
  },
};

const mysqlDriver: DialectDriver<
  MySqlTable,
  MySqlColumn,
  DrizzleMysqlDb,
  DrizzleMysqlExecutor,
  DrizzleMysqlTx
> = {
  dialect: "mysql",
  getColumns(table) {
    return getTableColumns(table);
  },
  aliasTable(table, aliasName) {
    return mysqlAlias(table, aliasName);
  },
  buildContains(column, value) {
    return buildMysqlContainsCondition(column, value);
  },
  selectDynamic(executor, projection, table) {
    return executor.select(projection).from(table).$dynamic();
  },
  selectWindowSubquery(executor, projection, table) {
    return executor.select(projection).from(table).$dynamic();
  },
  selectRankedSubquery(executor, projection, table) {
    return executor.select(projection).from(table).$dynamic();
  },
  selectFromSubquery(executor, projection, subquery) {
    return executor.select(projection).from(subquery).$dynamic();
  },
  // Without `of`, which MariaDB doesn't have, it also holds the joined rows.
  selectLocked(tx, projection, table) {
    return tx.select(projection).from(table).$dynamic().for("update");
  },
  async transaction(db, fn, options) {
    return reportConflict(
      db.transaction(
        async (tx) => fn(tx),
        options?.isolation === "serializable" ? { isolationLevel: "serializable" } : undefined,
      ),
    );
  },
};

function compileRelation<
  TTable extends DrizzleTable,
  TColumn extends SQLiteColumn | PgColumn | MySqlColumn,
  TDb extends DrizzleDb,
  TExecutor extends DrizzleAnyExecutor,
  TTx extends DrizzleTx,
>(
  driver: DialectDriver<TTable, TColumn, TDb, TExecutor, TTx>,
  entityName: string,
  relName: string,
  relConfig: GenericRelationConfig<TTable>,
  baseColumns: Readonly<Record<string, TColumn>>,
): CompiledDrizzleRelation<TTable, TColumn> {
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
  const rawColumns = driver.getColumns(relConfig.table);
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

  const aliasedTable = driver.aliasTable(relConfig.table, `__rel_${relName}`);
  if (!isRelationTableProxy(aliasedTable, relConfig.table, driver.getColumns)) {
    throw new TalvyError(
      "INTERNAL_ERROR",
      `Failed to create aliased table proxy for relation "${relName}"`,
    );
  }

  const aliasedColumns = driver.getColumns(aliasedTable);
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

  const relAccess: EntityAccess = relConfig.access ?? "authenticated";
  const toScopeResolver = (
    table: TTable,
  ): ((request: ScopeRequest<TalvyContext | null>) => Promise<SQL | undefined>) => {
    if (relConfig.scope === undefined) {
      if (relAccess === "public") {
        return async () => undefined;
      }
      return async (request) => {
        if (!hasSession(request.ctx)) {
          throw new TalvyError("UNAUTHORIZED", "Authentication required");
        }
        return undefined;
      };
    }
    if (relConfig.access === "public") {
      const scopeFn = relConfig.scope;
      const askScope: ScopeQuestion<unknown, TalvyContext | null> = (ctx, request) =>
        scopeFn(ctx, table, request);
      return (request) =>
        resolveSqlScope(`relation "${relName}" of entity "${entityName}"`, () => request.once(askScope));
    }
    const scopeFn = relConfig.scope;
    const askScope: ScopeQuestion<unknown> = (ctx, request) => scopeFn(ctx, table, request);
    return (request) => {
      if (!hasSession(request.ctx)) {
        return Promise.reject(new TalvyError("UNAUTHORIZED", "Authentication required"));
      }
      const narrowed = narrowScopeRequest(request, request.ctx);
      return resolveSqlScope(`relation "${relName}" of entity "${entityName}"`, () => narrowed.once(askScope));
    };
  };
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
    resolveAliasedScope: toScopeResolver(aliasedTable),
    resolveRawScope: toScopeResolver(relConfig.table),
  };
}

function getParentLookupKey<TTable, TColumn, TCtx extends TalvyContext = TalvyContext>(
  rel: CompiledDrizzleRelation<TTable, TColumn, TCtx>,
  keyName: string,
  parentId: EntityId,
  parentKeyLookup: ReadonlyMap<string, ReadonlyMap<string, EntityId | null>>,
): EntityId | null {
  if (rel.localKey === keyName) {
    return parentId;
  }
  return parentKeyLookup.get(rel.localKey)?.get(String(parentId)) ?? null;
}

function compileDrizzleEntityWithDriver<
  TTable extends DrizzleTable,
  TColumn extends SQLiteColumn | PgColumn | MySqlColumn,
  TDb extends DrizzleDb,
  TExecutor extends DrizzleAnyExecutor,
  TTx extends DrizzleTx,
  TShape extends z.ZodRawShape,
  TCtx extends TalvyContext,
>(
  driver: DialectDriver<TTable, TColumn, TDb, TExecutor, TTx>,
  config: GenericEntityConfig<TTable, TDb, TTx, TShape, TCtx, TTable>,
  asExecutor: (dbOrTx: TDb | TTx) => TExecutor,
): CompiledEntity<Record<string, unknown>, TCtx, TTx> & DrizzleRelationTarget<TTable, TCtx> {
  if (!Array.isArray(config.expose) || config.expose.length === 0) {
    throw new TalvyError(
      "INVALID_ENTITY",
      `Entity "${config.name}" must specify a non-empty "expose" field list`,
    );
  }

  const baseColumns = driver.getColumns(config.table);
  const keyName: string = config.key ?? "id";
  const columnByPath = new Map<string, TColumn>();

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

  const allComputedSourceCols = new Set<string>();
  const computedConfigs = config.computed ?? {};
  for (const [computedName, computedConfig] of Object.entries(computedConfigs)) {
    for (const srcColName of computedConfig.from) {
      if (getOwnColumn(baseColumns, srcColName) === undefined) {
        throw new TalvyError(
          "INVALID_ENTITY",
          `Entity "${config.name}" computed field "${computedName}" references unknown column "${srcColName}"`,
        );
      }
      allComputedSourceCols.add(srcColName);
    }
    if (computedConfig.mapFilter !== undefined) {
      const mapCol = getOwnColumn(baseColumns, computedConfig.mapFilter.column);
      if (mapCol === undefined) {
        throw new TalvyError(
          "INVALID_ENTITY",
          `Entity "${config.name}" computed field "${computedName}" mapFilter column "${computedConfig.mapFilter.column}" does not exist on the Drizzle table`,
        );
      }
      columnByPath.set(computedName, mapCol);
    }
  }

  const compiledRelations: CompiledDrizzleRelation<TTable, TColumn, TCtx>[] = [];
  const relationByName = new Map<string, CompiledDrizzleRelation<TTable, TColumn, TCtx>>();
  const entityRelations: Record<string, RelationExposeConfig | ManyToManyConfig<RelationTarget<TCtx>>> = {};

  if (config.relations !== undefined) {
    const relations = config.relations;
    for (const relName in relations) {
      if (!Object.prototype.hasOwnProperty.call(relations, relName)) {
        continue;
      }
      const relConfig = relations[relName];
      if (relConfig === undefined) {
        continue;
      }
      if (relConfig.kind === "manyToMany") {
        const { target, through } = relConfig;
        const sqlInfo = target[sqlTarget];
        if (!sqlInfo || sqlInfo.db !== config.db || detectTableDialect(through) !== driver.dialect) {
          throw new TalvyError("INVALID_ENTITY", `Relation "${relName}" needs a target and join table on the same database`);
        }
        const columns = driver.getColumns(through);
        const source = getOwnColumn(columns, relConfig.sourceKey);
        const destination = getOwnColumn(columns, relConfig.targetKey);
        if (!source || !destination || source === destination) {
          throw new TalvyError("INVALID_ENTITY", `Relation "${relName}" needs two distinct join columns`);
        }
        const rel = compileRelation(driver, config.name, relName, {
          table: sqlInfo.table, localKey: keyName, targetKey: target.key,
          cardinality: "many", expose: relConfig.expose ?? target.expose,
          ...(relConfig.access === "public" ? { access: "public" as const } : {}),
          ...(relConfig.maxItemsPerParent !== undefined ? { maxItemsPerParent: relConfig.maxItemsPerParent } : {}),
        }, baseColumns);
        const resolveLinkScope = async (
          request: ScopeRequest<TalvyContext | null>,
        ): Promise<SQL | undefined> => {
          if (relConfig.access === "public") {
            if (relConfig.scope === undefined) {
              return undefined;
            }
            const publicScope = relConfig.scope;
            const askLink: ScopeQuestion<unknown, TalvyContext | null> = (ctx, req) =>
              publicScope(ctx, through, req);
            return resolveSqlScope(`join table for "${relName}"`, () => request.once(askLink));
          }
          if (!hasSession(request.ctx)) {
            throw new TalvyError("UNAUTHORIZED", "Authentication required");
          }
          if (relConfig.scope === undefined) {
            return undefined;
          }
          const authScope = relConfig.scope;
          const askLink: ScopeQuestion<unknown> = (ctx, req) => authScope(ctx, through, req);
          const narrowed = narrowScopeRequest(request, request.ctx);
          return resolveSqlScope(`join table for "${relName}"`, () => narrowed.once(askLink));
        };
        const linked: CompiledDrizzleRelation<TTable, TColumn, TCtx> = {
          ...rel,
          through: { table: through, source, on: eq(destination, rel.rawTargetCol) },
          resolveRawScope: async (request) => {
            await authorizeRelationRead(target, request);
            const link = await resolveLinkScope(request);
            return and(...await sqlInfo.resolveScope(request), link);
          },
        };
        relationByName.set(relName, linked);
        entityRelations[relName] = relConfig;
        continue;
      }
      const compiledRel = compileRelation(
        driver,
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
        ...(relConfig.access !== undefined ? { access: relConfig.access } : {}),
        ...(compiledRel.targetKey === "id" && !relConfig.scope && config.expose.includes(compiledRel.localKey)
          ? { localIdField: compiledRel.localKey } : {}),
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
    {
      keyCol: baseKeyCol,
      sourceColumns: [...allComputedSourceCols],
    },
  );

  let compiled: CompiledEntity<Record<string, unknown>, TCtx, TTx> | undefined;

  const requireCompiled = (): CompiledEntity<Record<string, unknown>, TCtx, TTx> => {
    if (compiled === undefined) {
      throw new TalvyError(
        "INTERNAL_ERROR",
        `Drizzle adapter for entity "${config.name}" invoked before initialization`,
      );
    }
    return compiled;
  };

  const readBaseOrSource = (
    rawRow: Readonly<Record<string, unknown>>,
    colName: string,
  ): unknown => {
    const baseKey = baseProjectionKey(colName);
    if (Object.prototype.hasOwnProperty.call(rawRow, baseKey)) {
      return rawRow[baseKey];
    }
    return rawRow[sourceProjectionKey(colName)];
  };

  const computeFieldsInto = (
    rawRow: Readonly<Record<string, unknown>>,
    computedNames: readonly string[],
    target: Record<string, unknown>,
  ): void => {
    for (const computedName of computedNames) {
      const computedConfig = Object.prototype.hasOwnProperty.call(computedConfigs, computedName)
        ? computedConfigs[computedName]
        : undefined;
      if (computedConfig === undefined) {
        continue;
      }
      const source: Record<string, unknown> = {};
      for (const srcCol of computedConfig.from) {
        source[srcCol] = readBaseOrSource(rawRow, srcCol);
      }
      target[computedName] = computedConfig.compute(source);
    }
  };

  const hydrateRow = (
    rawRow: Readonly<Record<string, unknown>>,
    entity: CompiledEntity<Record<string, unknown>, TCtx, TTx>,
    activeRelations: readonly CompiledDrizzleRelation<TTable, TColumn, TCtx>[],
  ): Record<string, unknown> => {
    const hydrated: Record<string, unknown> = {};
    for (const colName of config.expose) {
      hydrated[colName] = rawRow[baseProjectionKey(colName)];
    }
    computeFieldsInto(rawRow, Object.keys(computedConfigs), hydrated);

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

  const hydrateProjectedRow = (
    rawRow: Readonly<Record<string, unknown>>,
    entity: CompiledEntity<Record<string, unknown>, TCtx, TTx>,
    requestedFields: readonly string[],
    requestedBaseCols: readonly string[],
    requestedComputedNames: readonly string[],
    requestedRelColumns: ReadonlyMap<string, readonly string[]>,
    activeRelations: readonly CompiledDrizzleRelation<TTable, TColumn, TCtx>[],
  ): Record<string, unknown> => {
    const hydrated: Record<string, unknown> = {};
    for (const colName of requestedBaseCols) {
      hydrated[colName] = rawRow[baseProjectionKey(colName)];
    }
    computeFieldsInto(rawRow, requestedComputedNames, hydrated);

    for (const rel of activeRelations) {
      const cols = requestedRelColumns.get(rel.name);
      if (cols === undefined || cols.length === 0) {
        continue;
      }
      const relObj: Record<string, unknown> = {};
      let allNull = true;
      for (const relColName of cols) {
        const value = rawRow[relationProjectionKey(rel.name, relColName)];
        relObj[relColName] = value;
        if (value !== null && value !== undefined) {
          allNull = false;
        }
      }
      hydrated[rel.name] = rel.join === "left" && allNull ? null : relObj;
    }

    return entity.parseProjectedRow(hydrated, requestedFields);
  };

  const readRawPrimaryId = (rawRow: Readonly<Record<string, unknown>>): EntityId => {
    const pkVal = rawRow["__pk"] ?? rawRow[baseProjectionKey(keyName)];
    if (typeof pkVal === "string" || typeof pkVal === "number") {
      return pkVal;
    }
    throw new TalvyError(
      "INTERNAL_ERROR",
      `Row for entity "${config.name}" is missing primary key "${keyName}"`,
    );
  };

  const resolveRootScope: (request: ScopeRequest<TalvyContext | null>) => Promise<readonly SQL[]> = (() => {
    if (config.access === "public") {
      if (config.scope === undefined) {
        return async () => [];
      }
      const publicScope = config.scope;
      const askRootScope: ScopeQuestion<unknown, TalvyContext | null> = (ctx, request) =>
        publicScope(ctx, config.table, request);
      return async (request) => [
        await resolveSqlScope(`entity "${config.name}"`, () => request.once(askRootScope)),
      ];
    }
    if (config.scope === undefined) {
      return async (request) => {
        if (!hasSession(request.ctx)) {
          throw new TalvyError("UNAUTHORIZED", "Authentication required");
        }
        return [];
      };
    }
    const authScope = config.scope;
    const askRootScope: ScopeQuestion<unknown> = (ctx, request) =>
      authScope(ctx, config.table, request);
    return async (request) => {
      if (!hasSession(request.ctx)) {
        throw new TalvyError("UNAUTHORIZED", "Authentication required");
      }
      const narrowed = narrowScopeRequest(request, request.ctx);
      return [await resolveSqlScope(`entity "${config.name}"`, () => narrowed.once(askRootScope))];
    };
  })();

  const adapter: EntityAdapter<Record<string, unknown>, TTx, TCtx | null> = {
    async select(input) {
      const { filters, conditions: inputConditions, fields, orderBy, limit, offset = 0, aggregate, tx } = input;
      const request = getScopeRequest(input);
      const entity = requireCompiled();
      const executor = asExecutor(tx ?? config.db);
      const rootConditions: SQL[] = [...(await resolveRootScope(request))];
      const collectionConditions = new Map<CompiledDrizzleRelation<TTable, TColumn, TCtx>, SQL[]>();
      const referencedRelations = new Set<string>();
      const resolvedConditions = resolveFilterConditions(entity, filters, inputConditions);

      for (const cond of resolvedConditions) {
        const rel = cond.relationName === null ? undefined : relationByName.get(cond.relationName);
        let conditions = rootConditions;
        if (rel?.through) {
          conditions = collectionConditions.get(rel) ?? [];
          collectionConditions.set(rel, conditions);
        } else if (cond.relationName !== null) {
          referencedRelations.add(cond.relationName);
        }

        const column = rel?.through
          ? getOwnColumn(rel.rawColumns, cond.column)
          : cond.sourceColumn !== undefined
            ? getOwnColumn(baseColumns, cond.sourceColumn)
            : columnByPath.get(cond.path);
        if (column === undefined) {
          throw new TalvyError(
            "INVALID_INPUT",
            `Filter column "${cond.path}" is not exposed on entity "${entity.name}"`,
          );
        }
        const rawValue = cond.sourceColumn !== undefined ? cond.sourceValue : cond.value;
        const toDriverValue = (value: unknown) => {
          if (driver.dialect === "postgresql" && typeof value === "string" && value.includes("\0")) {
            throw new TalvyError("INVALID_INPUT", `PostgreSQL text filter "${cond.path}" cannot contain NUL`);
          }
          if (column.dataType !== "date" || typeof value !== "string") return value;
          const date = new Date(value);
          if (!Number.isFinite(date.getTime())) throw new TalvyError("INVALID_INPUT", "Invalid date for " + cond.path);
          return date;
        };
        const targetValue = Array.isArray(rawValue) ? rawValue.map(toDriverValue) : toDriverValue(rawValue);

        switch (cond.operator) {
          case "eq":
            conditions.push(targetValue === null ? isNull(column) : eq(column, targetValue));
            break;
          case "isNull":
            conditions.push(targetValue === true ? isNull(column) : isNotNull(column));
            break;
          case "gt":
            conditions.push(gt(column, targetValue));
            break;
          case "gte":
            conditions.push(gte(column, targetValue));
            break;
          case "lt":
            conditions.push(lt(column, targetValue));
            break;
          case "lte":
            conditions.push(lte(column, targetValue));
            break;
          case "contains":
            if (typeof targetValue !== "string") {
              throw new TalvyError(
                "INVALID_INPUT",
                `Contains filter "${cond.path}" expects a string value`,
              );
            }
            conditions.push(driver.buildContains(column, targetValue));
            break;
          case "in":
            if (!Array.isArray(targetValue)) {
              throw new TalvyError(
                "INVALID_INPUT",
                `"in" filter "${cond.path}" expects an array of values`,
              );
            }
            conditions.push(
              targetValue.length === 0 ? sql`1 = 0` : inArray(column, targetValue),
            );
            break;
          default: {
            const _exhaustive: never = cond.operator;
            return _exhaustive;
          }
        }
      }

      for (const [rel, predicates] of collectionConditions) {
        const link = rel.through;
        if (!link) throw new TalvyError("INVALID_ENTITY", "Missing join table");
        const scope = await rel.resolveRawScope(request);
        rootConditions.push(sql`${baseKeyCol} in (select ${link.source} from ${link.table}
          inner join ${rel.rawTable} on ${link.on} where ${and(scope, ...predicates)})`);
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

      for (const key of input.groupBy ?? []) {
        const relation = entity.fields[key]?.relationName;
        if (relation) referencedRelations.add(relation);
      }
      const isProjected = fields !== undefined;
      const requestedBaseCols: string[] = [];
      const requestedComputedNames: string[] = [];
      const requestedSourceCols = new Set<string>();
      const requestedRelColumns = new Map<string, string[]>();

      if (fields !== undefined) {
        for (const path of fields) {
          const fieldMeta = Object.prototype.hasOwnProperty.call(entity.fields, path)
            ? entity.fields[path]
            : undefined;
          if (fieldMeta === undefined) {
            throw new TalvyError(
              "INVALID_INPUT",
              `Unknown field "${path}" in projection for entity "${entity.name}"`,
            );
          }
          if (fieldMeta.computed === true) {
            requestedComputedNames.push(fieldMeta.column);
            const compCfg = computedConfigs[fieldMeta.column];
            if (compCfg !== undefined) {
              for (const srcCol of compCfg.from) {
                requestedSourceCols.add(srcCol);
              }
            }
          } else if (fieldMeta.relationName === null) {
            requestedBaseCols.push(fieldMeta.column);
          } else {
            referencedRelations.add(fieldMeta.relationName);
            let cols = requestedRelColumns.get(fieldMeta.relationName);
            if (cols === undefined) {
              cols = [];
              requestedRelColumns.set(fieldMeta.relationName, cols);
            }
            cols.push(fieldMeta.column);
          }
        }
      }

      const activeRelations = compiledRelations.filter((rel) => {
        if (rel.cardinality !== "one") {
          return false;
        }
        if (isProjected) {
          return referencedRelations.has(rel.name);
        }
        return !rel.lazy || referencedRelations.has(rel.name);
      });

      const selectProjection = isProjected
        ? buildSelectProjection(requestedBaseCols, baseColumns, activeRelations, {
            keyCol: baseKeyCol,
            sourceColumns: [...requestedSourceCols],
            relationColumns: requestedRelColumns,
          })
        : buildSelectProjection(config.expose, baseColumns, activeRelations, {
            keyCol: baseKeyCol,
            sourceColumns: [...allComputedSourceCols],
          });

      const whereClause = and(...rootConditions);

      const joins = await resolveJoins(activeRelations, request);
      const selectMatching = (projection: Record<string, TColumn | SQL>) =>
        applyJoins(
          driver.selectDynamic(executor, projection, config.table),
          joins,
        ).where(whereClause);

      if (input.groupBy) {
        const projection: Record<string, TColumn | SQL> = { count: sql`count(*)` };
        const columns = input.groupBy.map((key) => {
          const column = columnByPath.get(key);
          if (!column) throw new TalvyError("INVALID_INPUT", "Unknown group column");
          projection[key] = column;
          return column;
        });
        const aggComputed =
          aggregate.kind === "count"
            ? undefined
            : Object.prototype.hasOwnProperty.call(computedConfigs, aggregate.field)
              ? computedConfigs[aggregate.field]
              : undefined;
        if (
          aggregate.kind !== "count" &&
          aggComputed !== undefined &&
          aggComputed.mapFilter?.fromAggregate === undefined
        ) {
          throw new TalvyError(
            "INVALID_INPUT",
            `Aggregate "${aggregate.kind}" on computed field "${aggregate.field}" requires an explicit fromAggregate conversion`,
          );
        }
        const mapping = aggComputed?.mapFilter;
        const descending = mapping?.ascending === false;
        if (aggregate.kind !== "count") {
          const column = columnByPath.get(aggregate.field);
          if (!column) throw new TalvyError("INVALID_INPUT", "Unknown aggregate column");
          const kind = descending && aggregate.kind === "min" ? "max"
            : descending && aggregate.kind === "max" ? "min" : aggregate.kind;
          projection[(aggregate.kind + "_" + aggregate.field)] = buildAggregateSql(kind, sql`${column}`);
        }
        const order = projection[orderBy.field];
        if (!order) throw new TalvyError("INVALID_INPUT", "Unknown group order");
        const flip = descending && aggregate.kind !== "count" && orderBy.field === (aggregate.kind + "_" + aggregate.field);
        const sort = (orderBy.direction === "desc") !== flip ? desc : asc;
        const result = await selectMatching(projection).groupBy(...columns)
          .orderBy(sort(order), ...columns.map((column) => asc(column))).limit(limit + 1).offset(offset);
        const rows = result.slice(0, limit).map((row) => {
          row["count"] = Number(row["count"]);
          if (aggregate.kind !== "count") {
            const name = (aggregate.kind + "_" + aggregate.field);
            const value = parseNumericAggregate(row[name]);
            row[name] =
              value === null
                ? null
                : mapping?.fromAggregate !== undefined
                  ? mapping.fromAggregate(value, aggregate.kind)
                  : aggregate.kind === "avg"
                    ? roundAverage(value)
                    : value;
          }
          return row;
        });
        return { grouped: true, rows, ids: [], total: null, sqlQueries: 1, offset, hasMore: result.length > limit };
      }

      const orderCol = columnByPath.get(orderBy.field);
      if (orderCol === undefined) {
        throw new TalvyError(
          "INVALID_INPUT",
          `Order column "${orderBy.field}" is not exposed on entity "${entity.name}"`,
        );
      }

      const orderComputed = Object.prototype.hasOwnProperty.call(computedConfigs, orderBy.field)
        ? computedConfigs[orderBy.field]
        : undefined;
      const effectiveOrderDir =
        orderComputed?.mapFilter?.ascending === false
          ? orderBy.direction === "asc"
            ? "desc"
            : "asc"
          : orderBy.direction;
      const primaryOrder =
        effectiveOrderDir === "desc" ? desc(orderCol) : asc(orderCol);
      const orderClauses: readonly SQL[] =
        orderBy.field === keyName ? [primaryOrder] : [primaryOrder, asc(baseKeyCol)];

      const pageQuery = selectMatching(selectProjection).orderBy(...orderClauses).limit(limit);
      const rawRows = await (offset > 0 ? pageQuery.offset(offset) : pageQuery);
      const ids: EntityId[] = rawRows.map(readRawPrimaryId);
      const rows = isProjected
        ? rawRows.map((rawRow) =>
            hydrateProjectedRow(
              rawRow,
              entity,
              fields,
              requestedBaseCols,
              requestedComputedNames,
              requestedRelColumns,
              activeRelations,
            ),
          )
        : rawRows.map((rawRow) => hydrateRow(rawRow, entity, activeRelations));

      const { page, countQueries } = await resolvePage({
        offset,
        limit,
        rowCount: rows.length,
        countMatching: async () => {
          const [countRow] = await selectMatching({ [COUNT_PROJECTION_KEY]: sql`count(*)` });
          return countRow?.[COUNT_PROJECTION_KEY];
        },
      });

      if (aggregate.kind === "count") {
        return {
          rows,
          ids,
          total: rows.length,
          sqlQueries: 1 + countQueries,
          ...page,
        };
      }

      const aggColumn = columnByPath.get(aggregate.field);
      if (aggColumn === undefined) {
        throw new TalvyError(
          "INVALID_INPUT",
          `Aggregate field "${aggregate.field}" is not exposed on entity "${entity.name}"`,
        );
      }

      const aggComputed = Object.prototype.hasOwnProperty.call(computedConfigs, aggregate.field)
        ? computedConfigs[aggregate.field]
        : undefined;
      if (aggComputed !== undefined && aggComputed.mapFilter?.fromAggregate === undefined) {
        throw new TalvyError(
          "INVALID_INPUT",
          `Aggregate "${aggregate.kind}" on computed field "${aggregate.field}" requires an explicit fromAggregate conversion`,
        );
      }
      const effectiveAggKind =
        aggComputed?.mapFilter?.ascending === false
          ? aggregate.kind === "min"
            ? "max"
            : aggregate.kind === "max"
              ? "min"
              : aggregate.kind
          : aggregate.kind;

      const rawTotal = await selectWindowAggregate({
        driver,
        executor,
        table: config.table,
        aggColumn,
        joins,
        whereClause,
        orderClauses,
        limit,
        offset,
        kind: effectiveAggKind,
      });

      const total =
        rawTotal === null
          ? null
          : aggComputed?.mapFilter?.fromAggregate !== undefined
            ? aggComputed.mapFilter.fromAggregate(rawTotal, aggregate.kind)
            : aggregate.kind === "avg"
              ? roundAverage(rawTotal)
              : rawTotal;

      return {
        rows,
        ids,
        total,
        sqlQueries: 2 + countQueries,
        ...page,
      };
    },

    async loadByIds({ ids, tx, ...call }) {
      if (ids.length === 0) {
        return [];
      }

      const request = getScopeRequest(call);
      const entity = requireCompiled();
      const conditions: SQL[] = [inArray(baseKeyCol, [...ids]), ...(await resolveRootScope(request))];
      const select =
        tx === undefined
          ? driver.selectDynamic(asExecutor(config.db), eagerSelectProjection, config.table)
          : driver.selectLocked(asExecutor(tx), eagerSelectProjection, config.table);

      // Every transaction locks in the same order, so two that share rows don't wait for each other.
      const rawRows = await applyJoins(select, await resolveJoins(eagerRelations, request))
        .where(and(...conditions))
        .orderBy(asc(baseKeyCol));
      return rawRows.map((rawRow) => hydrateRow(rawRow, entity, eagerRelations));
    },

    async expand({ parentIds, relations, limitPerParent, relationFields, ...call }): Promise<EntityExpandResult> {
      if (parentIds.length === 0) {
        return { expandedByParentId: {}, sqlQueries: 0 };
      }

      // Every scope is checked before the first query, including the entity's own when no base row has to be read.
      const request = getScopeRequest(call);
      const rootScope = await resolveRootScope(request);
      const requestedRelations = await Promise.all(
        relations.map(async (relName) => {
          const rel = relationByName.get(relName);
          if (rel === undefined) {
            throw new TalvyError(
              "INVALID_INPUT",
              `Unknown relation "${relName}" for entity "${config.name}"`,
            );
          }
          return { rel, scope: await rel.resolveRawScope(request) };
        }),
      );

      const expandedByParentId: Record<string, Record<string, unknown>> = {};
      for (const parentId of parentIds) {
        expandedByParentId[String(parentId)] = {};
      }

      let sqlQueries = 0;

      const neededLocalKeys = new Set<string>();
      for (const { rel } of requestedRelations) {
        if (rel.localKey !== keyName) {
          neededLocalKeys.add(rel.localKey);
        }
      }

      const parentKeyLookup = new Map<string, Map<string, EntityId | null>>();
      if (neededLocalKeys.size > 0) {
        const fkProjection: Record<string, TColumn> = {
          __pk: baseKeyCol,
        };
        for (const localKey of neededLocalKeys) {
          const col = getOwnColumn(baseColumns, localKey);
          if (col !== undefined) {
            fkProjection[localKeyProjectionKey(localKey)] = col;
          }
          parentKeyLookup.set(localKey, new Map<string, EntityId | null>());
        }

        const fkRows = await driver
          .selectDynamic(asExecutor(config.db), fkProjection, config.table)
          .where(and(inArray(baseKeyCol, [...parentIds]), ...rootScope));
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

      for (const { rel, scope } of requestedRelations) {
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

        const requestedRelExpose =
          relationFields !== undefined &&
          Object.prototype.hasOwnProperty.call(relationFields, rel.name) &&
          (relationFields[rel.name]?.length ?? 0) > 0
            ? relationFields[rel.name]
            : rel.expose;
        const effectiveExpose = requestedRelExpose ?? rel.expose;
        for (const colName of effectiveExpose) {
          if (!rel.expose.includes(colName)) {
            throw new TalvyError(
              "INVALID_INPUT",
              `Unknown field "${colName}" on relation "${rel.name}" of entity "${config.name}"`,
            );
          }
        }
        const partitionCol = rel.through?.source ?? rel.rawTargetCol;
        const targetInExpose = !rel.through && effectiveExpose.includes(rel.targetKey);
        const fkProjKey = targetInExpose
          ? expandProjectionKey(rel.targetKey)
          : "__fk";
        const expandProjection: Record<string, TColumn> = {};
        if (!targetInExpose) {
          expandProjection["__fk"] = partitionCol;
        }
        for (const colName of effectiveExpose) {
          const col = getOwnColumn(rel.rawColumns, colName);
          if (col !== undefined) {
            expandProjection[expandProjectionKey(colName)] = col;
          }
        }

        const expandWhere =
          scope !== undefined
            ? and(inArray(partitionCol, lookupKeys), scope)!
            : inArray(partitionCol, lookupKeys);
        const effectiveExpandLimit =
          rel.cardinality === "many"
            ? Math.min(limitPerParent ?? rel.maxItemsPerParent, rel.maxItemsPerParent)
            : 1;

        const rawRows = await selectBoundedExpand({
          driver,
          db: asExecutor(config.db),
          table: rel.rawTable,
          projection: expandProjection,
          whereClause: expandWhere,
          ...(rel.through ? { join: rel.through } : {}),
          partitionCol,
          orderCol: rel.through ? rel.rawTargetCol : rel.cardinality === "many" ? rel.rawIdCol : undefined,
          limitPerParent: effectiveExpandLimit,
          singleParent: lookupKeys.length === 1,
        });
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
                for (const colName of effectiveExpose) {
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
              for (const colName of effectiveExpose) {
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

    async transaction<TResult>(
      fn: (tx: TTx) => Promise<TResult>,
      options?: EntityTransactionOptions,
    ) {
      return driver.transaction(config.db, fn, options);
    },
  };

  const baseEntityDefinition = {
    name: config.name,
    schema: completeEntitySchema({
      entityName: config.name,
      schema: config.schema,
      expose: config.expose,
      columns: baseColumns,
      relations: compiledRelations,
    }),
    expose: config.expose,
    ...(config.privateColumns ? { privateColumns: config.privateColumns } : {}),
    ...(config.key !== undefined ? { key: config.key } : {}),
    ...(config.computed !== undefined ? { computed: config.computed } : {}),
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
  };

  if (config.access === "public") {
    const publicAuthorizeRead: never | undefined = config.authorizeRead;
    compiled = defineEntity<z.ZodRawShape, Record<string, unknown>, TCtx, TTx>({
      ...baseEntityDefinition,
      access: "public",
      ...(publicAuthorizeRead !== undefined ? { authorizeRead: publicAuthorizeRead } : {}),
    });
  } else {
    compiled = defineEntity<z.ZodRawShape, Record<string, unknown>, TCtx, TTx>({
      ...baseEntityDefinition,
      ...(config.access !== undefined ? { access: config.access } : {}),
      ...(config.authorizeRead !== undefined ? { authorizeRead: config.authorizeRead } : {}),
    });
  }

  return Object.assign(compiled, {
    [sqlTarget]: { table: config.table, db: config.db, resolveScope: resolveRootScope },
  });
}

function normalizeRelationConfigs<
  TTable extends DrizzleTable,
  TColumn,
  TRelTables extends Readonly<Record<string, TTable>>,
  TCtx extends TalvyContext,
>(
  relations:
    | {
        readonly [K in keyof TRelTables]:
          | GenericRelationConfig<TRelTables[K]>
          | DrizzleManyToManyConfig<TTable, TRelTables[K], TCtx>;
      }
    | undefined,
  getColumns: (table: TTable) => Readonly<Record<string, TColumn>>,
): Readonly<Record<string, GenericRelationConfig<TTable> | DrizzleManyToManyConfig<TTable, TTable, TCtx>>> | undefined {
  if (relations === undefined) {
    return undefined;
  }
  const normalized: Record<string, GenericRelationConfig<TTable> | DrizzleManyToManyConfig<TTable, TTable, TCtx>> = {};
  for (const relName in relations) {
    if (!Object.prototype.hasOwnProperty.call(relations, relName)) {
      continue;
    }
    const rel: GenericRelationConfig<TRelTables[typeof relName]>
      | DrizzleManyToManyConfig<TTable, TRelTables[typeof relName], TCtx>
      | undefined = relations[relName];
    if (!rel) continue;
    if (rel.kind === "manyToMany") {
      if (rel.access === "public") {
        const { scope, ...link } = rel;
        normalized[relName] = {
          ...link,
          access: "public",
          ...(scope
            ? {
                scope: (ctx: TalvyContext | null, _table: TTable, request: ScopeRequest<TalvyContext | null>) =>
                  scope(ctx, rel.through, request),
              }
            : {}),
        };
      } else {
        const { scope, ...link } = rel;
        normalized[relName] = {
          ...link,
          ...(scope
            ? {
                scope: (ctx: TalvyContext, _table: TTable, request: ScopeRequest) =>
                  scope(ctx, rel.through, request),
              }
            : {}),
        };
      }
      continue;
    }
    if (rel.access === "public") {
      const { scope: relScope, ...direct } = rel;
      normalized[relName] = {
        ...direct,
        access: "public",
        ...(relScope !== undefined
          ? {
              scope: (
                ctx: TalvyContext | null,
                candidateTable: TTable,
                request: ScopeRequest<TalvyContext | null>,
              ): ScopeResult<SQL> => {
                if (!isRelationTableProxy(candidateTable, rel.table, getColumns)) {
                  throw new TalvyError(
                    "INTERNAL_ERROR",
                    `Relation "${relName}" scope received incompatible table proxy`,
                  );
                }
                return relScope(ctx, candidateTable, request);
              },
            }
          : {}),
      };
      continue;
    }
    const { scope: relScope, ...direct } = rel;
    normalized[relName] = {
      ...direct,
      ...(relScope !== undefined
        ? {
            scope: (ctx: TalvyContext, candidateTable: TTable, request: ScopeRequest): ScopeResult<SQL> => {
              if (!isRelationTableProxy(candidateTable, rel.table, getColumns)) {
                throw new TalvyError(
                  "INTERNAL_ERROR",
                  `Relation "${relName}" scope received incompatible table proxy`,
                );
              }
              return relScope(ctx, candidateTable, request);
            },
          }
        : {}),
    };
  }
  return normalized;
}

export function createDrizzlePgEntity<
  TTable extends PgTable,
  TShape extends z.ZodRawShape = Record<never, never>,
  TCtx extends TalvyContext = TalvyContext,
  TRelTables extends Readonly<Record<string, PgTable>> = Readonly<
    Record<string, PgTable>
  >,
>(
  config: DrizzlePgEntityConfig<TTable, TShape, TCtx, TRelTables>,
): CompiledEntity<Record<string, unknown>, TCtx, DrizzlePgTx> & DrizzleRelationTarget<PgTable, TCtx> {
  if (!isPgTable(config.table)) {
    throw new TalvyError(
      "INVALID_ENTITY",
      `Entity "${config.name}" requires a PostgreSQL pgTable when using PostgreSQL dialect`,
    );
  }
  const normalizedRelations = normalizeRelationConfigs(
    config.relations,
    pgDriver.getColumns,
  );
  const normalized: GenericEntityConfig<
    PgTable,
    DrizzlePgDb,
    DrizzlePgTx,
    TShape,
    TCtx,
    PgTable
  > =
    config.access === "public"
      ? (() => {
          const { scope: configScope, relations: _r, ...rest } = config;
          return {
            ...rest,
            access: "public" as const,
            ...(configScope !== undefined
              ? {
                  scope: (
                    ctx: TalvyContext | null,
                    _table: PgTable,
                    request: ScopeRequest<TalvyContext | null>,
                  ) => configScope(ctx, config.table, request),
                }
              : {}),
            ...(normalizedRelations !== undefined ? { relations: normalizedRelations } : {}),
          };
        })()
      : (() => {
          const { scope: configScope, relations: _r, ...rest } = config;
          return {
            ...rest,
            ...(configScope !== undefined
              ? {
                  scope: (ctx: TalvyContext, _table: PgTable, request: ScopeRequest) =>
                    configScope(ctx, config.table, request),
                }
              : {}),
            ...(normalizedRelations !== undefined ? { relations: normalizedRelations } : {}),
          };
        })();
  return compileDrizzleEntityWithDriver(pgDriver, normalized, (dbOrTx) => dbOrTx);
}

export function createDrizzleMysqlEntity<
  TTable extends MySqlTable,
  TShape extends z.ZodRawShape = Record<never, never>,
  TCtx extends TalvyContext = TalvyContext,
  TRelTables extends Readonly<Record<string, MySqlTable>> = Readonly<
    Record<string, MySqlTable>
  >,
>(
  config: DrizzleMysqlEntityConfig<TTable, TShape, TCtx, TRelTables>,
): CompiledEntity<Record<string, unknown>, TCtx, DrizzleMysqlTx> & DrizzleRelationTarget<MySqlTable, TCtx> {
  if (!isMysqlTable(config.table)) {
    throw new TalvyError(
      "INVALID_ENTITY",
      `Entity "${config.name}" requires a MySQL mysqlTable when using MySQL dialect`,
    );
  }
  const normalizedRelations = normalizeRelationConfigs(
    config.relations,
    mysqlDriver.getColumns,
  );
  const normalized: GenericEntityConfig<
    MySqlTable,
    DrizzleMysqlDb,
    DrizzleMysqlTx,
    TShape,
    TCtx,
    MySqlTable
  > =
    config.access === "public"
      ? (() => {
          const { scope: configScope, relations: _r, ...rest } = config;
          return {
            ...rest,
            access: "public" as const,
            ...(configScope !== undefined
              ? {
                  scope: (
                    ctx: TalvyContext | null,
                    _table: MySqlTable,
                    request: ScopeRequest<TalvyContext | null>,
                  ) => configScope(ctx, config.table, request),
                }
              : {}),
            ...(normalizedRelations !== undefined ? { relations: normalizedRelations } : {}),
          };
        })()
      : (() => {
          const { scope: configScope, relations: _r, ...rest } = config;
          return {
            ...rest,
            ...(configScope !== undefined
              ? {
                  scope: (ctx: TalvyContext, _table: MySqlTable, request: ScopeRequest) =>
                    configScope(ctx, config.table, request),
                }
              : {}),
            ...(normalizedRelations !== undefined ? { relations: normalizedRelations } : {}),
          };
        })();
  return compileDrizzleEntityWithDriver(mysqlDriver, normalized, (dbOrTx) => dbOrTx);
}

function createDrizzleSqliteEntity<
  TTable extends SQLiteTable,
  TShape extends z.ZodRawShape = Record<never, never>,
  TCtx extends TalvyContext = TalvyContext,
  TRelTables extends Readonly<Record<string, SQLiteTable>> = Readonly<
    Record<string, SQLiteTable>
  >,
>(
  config: DrizzleEntityConfig<TTable, TShape, TCtx, TRelTables>,
): CompiledEntity<Record<string, unknown>, TCtx, DrizzleSqliteTx> & DrizzleRelationTarget<SQLiteTable, TCtx> {
  if (!isSqliteTable(config.table)) {
    throw new TalvyError(
      "INVALID_ENTITY",
      `Entity "${config.name}" requires a SQLite sqliteTable when using SQLite dialect`,
    );
  }
  const normalizedRelations = normalizeRelationConfigs(
    config.relations,
    sqliteDriver.getColumns,
  );
  const normalized: GenericEntityConfig<
    SQLiteTable,
    DrizzleSqliteDb,
    DrizzleSqliteTx,
    TShape,
    TCtx,
    SQLiteTable
  > =
    config.access === "public"
      ? (() => {
          const { scope: configScope, relations: _r, ...rest } = config;
          return {
            ...rest,
            access: "public" as const,
            ...(configScope !== undefined
              ? {
                  scope: (
                    ctx: TalvyContext | null,
                    _table: SQLiteTable,
                    request: ScopeRequest<TalvyContext | null>,
                  ) => configScope(ctx, config.table, request),
                }
              : {}),
            ...(normalizedRelations !== undefined ? { relations: normalizedRelations } : {}),
          };
        })()
      : (() => {
          const { scope: configScope, relations: _r, ...rest } = config;
          return {
            ...rest,
            ...(configScope !== undefined
              ? {
                  scope: (ctx: TalvyContext, _table: SQLiteTable, request: ScopeRequest) =>
                    configScope(ctx, config.table, request),
                }
              : {}),
            ...(normalizedRelations !== undefined ? { relations: normalizedRelations } : {}),
          };
        })();
  return compileDrizzleEntityWithDriver(sqliteDriver, normalized, (dbOrTx) => dbOrTx);
}

type AnyCompiledDrizzleEntity<TCtx extends TalvyContext> =
  | CompiledEntity<Record<string, unknown>, TCtx, DrizzleSqliteTx>
  | CompiledEntity<Record<string, unknown>, TCtx, DrizzlePgTx>
  | CompiledEntity<Record<string, unknown>, TCtx, DrizzleMysqlTx>;

type DispatchEntityConfig<
  TTable extends DrizzleTable,
  TShape extends z.ZodRawShape,
  TCtx extends TalvyContext,
  TRelTables extends Readonly<Record<string, DrizzleTable>>,
> =
  | DrizzleEntityConfig<
      Extract<TTable, SQLiteTable>,
      TShape,
      TCtx,
      Record<keyof TRelTables & string, SQLiteTable>
    >
  | DrizzlePgEntityConfig<
      Extract<TTable, PgTable>,
      TShape,
      TCtx,
      Record<keyof TRelTables & string, PgTable>
    >
  | DrizzleMysqlEntityConfig<
      Extract<TTable, MySqlTable>,
      TShape,
      TCtx,
      Record<keyof TRelTables & string, MySqlTable>
    >;

function isSqliteDispatchConfig<
  TTable extends DrizzleTable,
  TShape extends z.ZodRawShape,
  TCtx extends TalvyContext,
  TRelTables extends Readonly<Record<string, DrizzleTable>>,
>(
  config:
    | DrizzleEntityConfig<SQLiteTable, TShape, TCtx, Readonly<Record<string, SQLiteTable>>>
    | DrizzlePgEntityConfig<PgTable, TShape, TCtx, Readonly<Record<string, PgTable>>>
    | DrizzleMysqlEntityConfig<
        MySqlTable,
        TShape,
        TCtx,
        Readonly<Record<string, MySqlTable>>
      >
    | DispatchEntityConfig<TTable, TShape, TCtx, TRelTables>,
): config is DrizzleEntityConfig<
  SQLiteTable,
  TShape,
  TCtx,
  Readonly<Record<string, SQLiteTable>>
> {
  return isSqliteTable(config.table);
}

function isPgDispatchConfig<
  TTable extends DrizzleTable,
  TShape extends z.ZodRawShape,
  TCtx extends TalvyContext,
  TRelTables extends Readonly<Record<string, DrizzleTable>>,
>(
  config:
    | DrizzleEntityConfig<SQLiteTable, TShape, TCtx, Readonly<Record<string, SQLiteTable>>>
    | DrizzlePgEntityConfig<PgTable, TShape, TCtx, Readonly<Record<string, PgTable>>>
    | DrizzleMysqlEntityConfig<
        MySqlTable,
        TShape,
        TCtx,
        Readonly<Record<string, MySqlTable>>
      >
    | DispatchEntityConfig<TTable, TShape, TCtx, TRelTables>,
): config is DrizzlePgEntityConfig<
  PgTable,
  TShape,
  TCtx,
  Readonly<Record<string, PgTable>>
> {
  return isPgTable(config.table);
}

function isMysqlDispatchConfig<
  TTable extends DrizzleTable,
  TShape extends z.ZodRawShape,
  TCtx extends TalvyContext,
  TRelTables extends Readonly<Record<string, DrizzleTable>>,
>(
  config:
    | DrizzleEntityConfig<SQLiteTable, TShape, TCtx, Readonly<Record<string, SQLiteTable>>>
    | DrizzlePgEntityConfig<PgTable, TShape, TCtx, Readonly<Record<string, PgTable>>>
    | DrizzleMysqlEntityConfig<
        MySqlTable,
        TShape,
        TCtx,
        Readonly<Record<string, MySqlTable>>
      >
    | DispatchEntityConfig<TTable, TShape, TCtx, TRelTables>,
): config is DrizzleMysqlEntityConfig<
  MySqlTable,
  TShape,
  TCtx,
  Readonly<Record<string, MySqlTable>>
> {
  return isMysqlTable(config.table);
}

export function drizzleEntity<
  TTable extends SQLiteTable,
  TShape extends z.ZodRawShape = Record<never, never>,
  TCtx extends TalvyContext = TalvyContext,
  TRelTables extends Readonly<Record<string, SQLiteTable>> = Readonly<
    Record<string, SQLiteTable>
  >,
>(
  config: DrizzleEntityConfig<TTable, TShape, TCtx, TRelTables>,
): CompiledEntity<Record<string, unknown>, TCtx, DrizzleSqliteTx> & DrizzleRelationTarget<SQLiteTable, TCtx>;
export function drizzleEntity<
  TTable extends PgTable,
  TShape extends z.ZodRawShape = Record<never, never>,
  TCtx extends TalvyContext = TalvyContext,
  TRelTables extends Readonly<Record<string, PgTable>> = Readonly<
    Record<string, PgTable>
  >,
>(
  config: DrizzlePgEntityConfig<TTable, TShape, TCtx, TRelTables>,
): CompiledEntity<Record<string, unknown>, TCtx, DrizzlePgTx> & DrizzleRelationTarget<PgTable, TCtx>;
export function drizzleEntity<
  TTable extends MySqlTable,
  TShape extends z.ZodRawShape = Record<never, never>,
  TCtx extends TalvyContext = TalvyContext,
  TRelTables extends Readonly<Record<string, MySqlTable>> = Readonly<
    Record<string, MySqlTable>
  >,
>(
  config: DrizzleMysqlEntityConfig<TTable, TShape, TCtx, TRelTables>,
): CompiledEntity<Record<string, unknown>, TCtx, DrizzleMysqlTx> & DrizzleRelationTarget<MySqlTable, TCtx>;
export function drizzleEntity<
  TTable extends DrizzleTable,
  TShape extends z.ZodRawShape = Record<never, never>,
  TCtx extends TalvyContext = TalvyContext,
  TRelTables extends Readonly<Record<string, DrizzleTable>> = Readonly<
    Record<string, DrizzleTable>
  >,
>(
  config: DispatchEntityConfig<TTable, TShape, TCtx, TRelTables>,
): AnyCompiledDrizzleEntity<TCtx> {
  const entityName = config.name;
  const detectedDialect = detectTableDialect(config.table);
  if (config.dialect !== undefined && config.dialect !== detectedDialect) {
    throw new TalvyError(
      "INVALID_ENTITY",
      `Entity "${entityName}" declared dialect "${config.dialect}" but table uses "${detectedDialect}"`,
    );
  }

  if (isSqliteDispatchConfig(config)) {
    return createDrizzleSqliteEntity(config);
  }
  if (isPgDispatchConfig(config)) {
    return createDrizzlePgEntity(config);
  }
  if (isMysqlDispatchConfig(config)) {
    return createDrizzleMysqlEntity(config);
  }

  throw new TalvyError(
    "INVALID_ENTITY",
    `Unsupported Drizzle table dialect for entity "${entityName}"`,
  );
}

export const createDrizzleEntity = drizzleEntity;
