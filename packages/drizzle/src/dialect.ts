import { sql, type SQL, type SQLWrapper } from "drizzle-orm";
import type {
  SQLiteColumn,
  SQLiteDeleteBase,
  SQLiteInsertBuilder,
  SQLiteSelectBuilder,
  SQLiteTable,
  SQLiteTransactionConfig,
  SQLiteUpdateBuilder,
  SelectedFields,
} from "drizzle-orm/sqlite-core";

export type TalvySqlDialect = "sqlite" | "postgresql" | "mysql";

export interface DrizzleSqliteExecutor {
  select(): SQLiteSelectBuilder<undefined, "async", unknown>;
  select<TSelection extends SelectedFields>(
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

export function escapeLikePattern(value: string): string {
  return value.replaceAll("\\", "\\\\").replaceAll("%", "\\%").replaceAll("_", "\\_");
}

export function buildContainsCondition(column: SQLiteColumn, value: string): SQL {
  const pattern = `%${escapeLikePattern(value)}%`;
  return sql`lower(${column}) like lower(${pattern}) escape '\\'`;
}
