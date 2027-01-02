import { is, sql, type SQL, type SQLWrapper } from "drizzle-orm";
import {
  BaseSQLiteDatabase,
  SQLiteTable,
  type SQLiteColumn,
  type SQLiteDeleteBase,
  type SQLiteInsertBuilder,
  type SQLiteSelectBuilder,
  type SQLiteTransactionConfig,
  type SQLiteUpdateBuilder,
  type SelectedFields as SQLiteSelectedFields,
} from "drizzle-orm/sqlite-core";
import {
  PgDatabase,
  PgTable,
  type PgColumn,
  type PgDeleteBase,
  type PgInsertBuilder,
  type PgQueryResultHKT,
  type PgSelectBuilder,
  type PgTransactionConfig,
  type PgUpdateBuilder,
  type SelectedFields as PgSelectedFields,
} from "drizzle-orm/pg-core";
import {
  MySqlDatabase,
  MySqlTable,
  type MySqlColumn,
  type MySqlDeleteBase,
  type MySqlInsertBuilder,
  type MySqlQueryResultHKT,
  type MySqlSelectBuilder,
  type MySqlTransactionConfig,
  type MySqlUpdateBuilder,
  type PreparedQueryHKTBase,
  type SelectedFields as MySqlSelectedFields,
} from "drizzle-orm/mysql-core";
import { TalvyError } from "@talvy/core";

export type TalvySqlDialect = "sqlite" | "postgresql" | "mysql";

export interface DrizzleSqliteExecutor {
  select(): SQLiteSelectBuilder<undefined, "async", unknown>;
  select<TSelection extends SQLiteSelectedFields>(
    fields: TSelection,
  ): SQLiteSelectBuilder<TSelection, "async", unknown>;
  insert<TTable extends SQLiteTable>(
    into: TTable,
  ): SQLiteInsertBuilder<TTable, "async", unknown>;
  update<TTable extends SQLiteTable>(
    table: TTable,
  ): SQLiteUpdateBuilder<TTable, "async", unknown>;
  delete<TTable extends SQLiteTable>(
    from: TTable,
  ): SQLiteDeleteBase<TTable, "async", unknown>;
  run(query: SQLWrapper | string): PromiseLike<unknown>;
}

export interface DrizzleSqliteTx extends DrizzleSqliteExecutor {
  rollback(): never;
}

export interface DrizzleSqliteDb extends DrizzleSqliteExecutor {
  transaction<T>(
    transaction: (tx: DrizzleSqliteTx) => Promise<T>,
    config?: SQLiteTransactionConfig,
  ): Promise<T>;
}

export interface DrizzlePgExecutor {
  select(): PgSelectBuilder<undefined>;
  select<TSelection extends PgSelectedFields>(
    fields: TSelection,
  ): PgSelectBuilder<TSelection>;
  insert<TTable extends PgTable>(
    into: TTable,
  ): PgInsertBuilder<TTable, PgQueryResultHKT>;
  update<TTable extends PgTable>(
    table: TTable,
  ): PgUpdateBuilder<TTable, PgQueryResultHKT>;
  delete<TTable extends PgTable>(
    from: TTable,
  ): PgDeleteBase<TTable, PgQueryResultHKT>;
  execute(query: SQLWrapper | string): PromiseLike<unknown>;
}

export interface DrizzlePgTx extends DrizzlePgExecutor {
  rollback(): never;
}

export interface DrizzlePgDb extends DrizzlePgExecutor {
  transaction<T>(
    transaction: (tx: DrizzlePgTx) => Promise<T>,
    config?: PgTransactionConfig,
  ): Promise<T>;
}

export interface DrizzleMysqlExecutor {
  select(): MySqlSelectBuilder<undefined, PreparedQueryHKTBase>;
  select<TSelection extends MySqlSelectedFields>(
    fields: TSelection,
  ): MySqlSelectBuilder<TSelection, PreparedQueryHKTBase>;
  insert<TTable extends MySqlTable>(
    into: TTable,
  ): MySqlInsertBuilder<TTable, MySqlQueryResultHKT, PreparedQueryHKTBase>;
  update<TTable extends MySqlTable>(
    table: TTable,
  ): MySqlUpdateBuilder<TTable, MySqlQueryResultHKT, PreparedQueryHKTBase>;
  delete<TTable extends MySqlTable>(
    from: TTable,
  ): MySqlDeleteBase<TTable, MySqlQueryResultHKT, PreparedQueryHKTBase>;
  execute(query: SQLWrapper | string): PromiseLike<unknown>;
}

export interface DrizzleMysqlTx extends DrizzleMysqlExecutor {
  rollback(): never;
}

export interface DrizzleMysqlDb extends DrizzleMysqlExecutor {
  transaction<T>(
    transaction: (tx: DrizzleMysqlTx) => Promise<T>,
    config?: MySqlTransactionConfig,
  ): Promise<T>;
}

export type DrizzleDb = DrizzleSqliteDb | DrizzlePgDb | DrizzleMysqlDb;
export type DrizzleTx = DrizzleSqliteTx | DrizzlePgTx | DrizzleMysqlTx;
export type DrizzleTable = SQLiteTable | PgTable | MySqlTable;
export type DrizzleColumn = SQLiteColumn | PgColumn | MySqlColumn;

export function escapeLikePattern(value: string): string {
  return value.replaceAll("\\", "\\\\").replaceAll("%", "\\%").replaceAll("_", "\\_");
}

const PG_TEXT_COLUMN_TYPES: ReadonlySet<string> = new Set(["PgText", "PgVarchar", "PgChar"]);

/** PostgreSQL has no ILIKE for enums, uuids, numerics or dates. Text columns stay uncast so their indexes apply. */
function asPgText(column: DrizzleColumn): SQL {
  return PG_TEXT_COLUMN_TYPES.has(column.columnType) ? sql`${column}` : sql`${column}::text`;
}

export function buildContainsCondition(
  column: DrizzleColumn,
  value: string,
  dialect: TalvySqlDialect = "sqlite",
): SQL {
  // SQLite LIKE stops at NUL in either operand. instr compares the full strings.
  if (dialect === "sqlite") {
    return sql`instr(lower(${column}), lower(${value})) > 0`;
  }
  const pattern = `%${escapeLikePattern(value)}%`;
  switch (dialect) {
    case "postgresql":
      return sql`${asPgText(column)} ilike ${pattern} escape '\\'`;
    case "mysql":
      return sql`lower(${column}) like lower(${pattern}) escape '\\\\'`;
    default: {
      const _exhaustive: never = dialect;
      return _exhaustive;
    }
  }
}

export function buildPgContainsCondition(column: PgColumn, value: string): SQL {
  return buildContainsCondition(column, value, "postgresql");
}

export function buildMysqlContainsCondition(column: MySqlColumn, value: string): SQL {
  return buildContainsCondition(column, value, "mysql");
}

export function isSqliteTable(table: unknown): table is SQLiteTable {
  return is(table, SQLiteTable);
}

export function isPgTable(table: unknown): table is PgTable {
  return is(table, PgTable);
}

export function isMysqlTable(table: unknown): table is MySqlTable {
  return is(table, MySqlTable);
}

export function detectTableDialect(table: DrizzleTable): TalvySqlDialect {
  if (isSqliteTable(table)) {
    return "sqlite";
  }
  if (isPgTable(table)) {
    return "postgresql";
  }
  if (isMysqlTable(table)) {
    return "mysql";
  }
  throw new TalvyError(
    "INVALID_ENTITY",
    "Unable to detect Drizzle SQL dialect from table; pass sqliteTable, pgTable, or mysqlTable",
  );
}

export function isSqliteDb(db: DrizzleDb): db is DrizzleSqliteDb {
  if (is(db, PgDatabase) || is(db, MySqlDatabase)) {
    return false;
  }
  return is(db, BaseSQLiteDatabase) || ("run" in db && typeof db.run === "function");
}

export function isPgDb(db: DrizzleDb): db is DrizzlePgDb {
  if (is(db, MySqlDatabase) || is(db, BaseSQLiteDatabase)) {
    return false;
  }
  return is(db, PgDatabase) || ("execute" in db && typeof db.execute === "function");
}

export function isMysqlDb(db: DrizzleDb): db is DrizzleMysqlDb {
  if (is(db, PgDatabase) || is(db, BaseSQLiteDatabase)) {
    return false;
  }
  return is(db, MySqlDatabase) || ("execute" in db && typeof db.execute === "function");
}

export function detectDbDialect(db: DrizzleDb): TalvySqlDialect {
  if (is(db, PgDatabase)) {
    return "postgresql";
  }
  if (is(db, MySqlDatabase)) {
    return "mysql";
  }
  if (is(db, BaseSQLiteDatabase)) {
    return "sqlite";
  }
  if ("run" in db && typeof db.run === "function") {
    return "sqlite";
  }
  throw new TalvyError(
    "INVALID_INPUT",
    'Unable to detect Drizzle database dialect; specify { dialect: "sqlite" | "postgresql" | "mysql" } explicitly',
  );
}
