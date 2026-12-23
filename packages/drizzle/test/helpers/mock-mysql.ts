import type { Query } from "drizzle-orm";
import {
  MySqlDatabase,
  MySqlDialect,
  MySqlPreparedQuery,
  MySqlSession,
  MySqlTransaction,
  type MySqlPreparedQueryConfig,
  type MySqlQueryResultHKT,
  type PreparedQueryHKTBase,
  type SelectedFieldsOrdered,
} from "drizzle-orm/mysql-core";

export interface RecordedQuery {
  readonly sql: string;
  readonly params: readonly unknown[];
}

export type MockQueryResponder = (query: Query, fields: SelectedFieldsOrdered | undefined) => unknown;

class MockMysqlPreparedQuery<
  T extends MySqlPreparedQueryConfig,
> extends MySqlPreparedQuery<T> {
  private readonly queryObj: Query;
  private readonly fields: SelectedFieldsOrdered | undefined;
  private readonly onExecute: (
    query: Query,
    fields: SelectedFieldsOrdered | undefined,
  ) => unknown;

  constructor(
    query: Query,
    fields: SelectedFieldsOrdered | undefined,
    onExecute: (query: Query, fields: SelectedFieldsOrdered | undefined) => unknown,
  ) {
    super(undefined, undefined, undefined);
    this.queryObj = query;
    this.fields = fields;
    this.onExecute = onExecute;
  }

  async execute(): Promise<T["execute"]> {
    return this.onExecute(this.queryObj, this.fields) as T["execute"];
  }

  async *iterator(): AsyncGenerator<T["iterator"]> {
    return;
  }
}

class MockMysqlTransaction extends MySqlTransaction<
  MySqlQueryResultHKT,
  PreparedQueryHKTBase
> {
  async transaction<T>(
    txFn: (
      tx: MySqlTransaction<MySqlQueryResultHKT, PreparedQueryHKTBase>,
    ) => Promise<T>,
  ): Promise<T> {
    return txFn(this);
  }
}

class MockMysqlSession extends MySqlSession<MySqlQueryResultHKT, PreparedQueryHKTBase> {
  private readonly recorded: RecordedQuery[];
  private readonly responder: MockQueryResponder;

  constructor(
    dialect: MySqlDialect,
    recorded: RecordedQuery[],
    responder: MockQueryResponder,
  ) {
    super(dialect);
    this.recorded = recorded;
    this.responder = responder;
  }

  prepareQuery<T extends MySqlPreparedQueryConfig>(
    query: Query,
    fields: SelectedFieldsOrdered | undefined,
  ) {
    return new MockMysqlPreparedQuery<T>(query, fields, (q, f) => {
      this.recorded.push({ sql: q.sql, params: [...q.params] });
      return this.responder(q, f);
    }) as never;
  }

  async all<T = unknown>(): Promise<T[]> {
    return [];
  }

  async transaction<T>(
    transaction: (
      tx: MySqlTransaction<MySqlQueryResultHKT, PreparedQueryHKTBase>,
    ) => Promise<T>,
  ): Promise<T> {
    const tx = new MockMysqlTransaction(this.dialect, this, undefined, 0, "default");
    return transaction(tx);
  }
}

/** A real Drizzle MySQL dialect over a scripted session, so tests assert the exact SQL sent. */
export function createMockMysqlDb(responder: MockQueryResponder) {
  const dialect = new MySqlDialect();
  const recorded: RecordedQuery[] = [];
  const session = new MockMysqlSession(dialect, recorded, responder);
  const db = new MySqlDatabase(dialect, session, undefined, "default");
  return { db, recorded, dialect };
}
