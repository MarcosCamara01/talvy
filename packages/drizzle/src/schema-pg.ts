import { TalvyError } from "@talvy/core";
import { sql, type SQLWrapper } from "drizzle-orm";
import {
  bigint,
  boolean,
  index,
  integer,
  pgSchema,
  pgTable,
  primaryKey,
  serial,
  text,
  type PgSchema,
  type PgTableFn,
} from "drizzle-orm/pg-core";

const CONTROL_CHAR_PATTERN = /[\u0000-\u001f\u007f]/;

export interface TalvyPgSessionSchemaOptions {
  /**
   * Optional PostgreSQL schema (`pgSchema("app_private")` or schema name string such as `"app_private"`).
   * Defaults to the database default schema (`public`).
   */
  readonly schema?: PgSchema | string;
}

function resolvePgSchemaName(schema: PgSchema | string | undefined): string | undefined {
  if (schema === undefined) {
    return undefined;
  }
  const name = typeof schema === "string" ? schema : schema.schemaName;
  if (
    typeof name !== "string" ||
    name.length === 0 ||
    name !== name.trim() ||
    CONTROL_CHAR_PATTERN.test(name)
  ) {
    throw new TalvyError(
      "INVALID_INPUT",
      "PostgreSQL schema name must be a non-empty string without leading or trailing whitespace or control characters",
    );
  }
  return name;
}

function quotePgIdent(ident: string): string {
  return `"${ident.replace(/"/g, '""')}"`;
}

function buildSessionsTable<TSchema extends string | undefined>(
  defineTable: PgTableFn<TSchema>,
) {
  return defineTable(
    "talvy_sessions",
    {
      tenantId: text("tenant_id").notNull(),
      userId: text("user_id").notNull(),
      sessionId: text("session_id").notNull(),
      currentTurn: integer("current_turn").notNull().default(0),
      currentEpoch: integer("current_epoch").notNull().default(0),
      epochStartTurn: integer("epoch_start_turn").notNull().default(0),
      epochTokensEst: integer("epoch_tokens_est").notNull().default(0),
      milestoneJson: text("milestone_json"),
      updatedAt: bigint("updated_at", { mode: "number" }).notNull(),
    },
    (table) => [
      primaryKey({ columns: [table.tenantId, table.userId, table.sessionId] }),
    ],
  );
}

function buildRefsTable<TSchema extends string | undefined>(
  defineTable: PgTableFn<TSchema>,
) {
  return defineTable(
    "talvy_refs",
    {
      refId: text("ref_id").primaryKey(),
      tenantId: text("tenant_id").notNull(),
      userId: text("user_id").notNull(),
      sessionId: text("session_id").notNull(),
      entity: text("entity").notNull(),
      idsJson: text("ids_json").notNull(),
      queryJson: text("query_json").notNull(),
      stale: boolean("stale").notNull().default(false),
      createdTurn: integer("created_turn").notNull(),
      expiresAt: bigint("expires_at", { mode: "number" }).notNull(),
      createdAt: bigint("created_at", { mode: "number" }).notNull(),
    },
    (table) => [
      index("idx_talvy_refs_session_entity").on(
        table.tenantId,
        table.userId,
        table.sessionId,
        table.entity,
      ),
    ],
  );
}

function buildLedgerEntriesTable<TSchema extends string | undefined>(
  defineTable: PgTableFn<TSchema>,
) {
  return defineTable(
    "talvy_ledger_entries",
    {
      seq: serial("seq").primaryKey(),
      id: text("id").notNull().unique(),
      tenantId: text("tenant_id").notNull(),
      userId: text("user_id").notNull(),
      sessionId: text("session_id").notNull(),
      epoch: integer("epoch").notNull(),
      turn: integer("turn").notNull(),
      kind: text("kind").notNull(),
      payloadJson: text("payload_json").notNull(),
      createdAt: bigint("created_at", { mode: "number" }).notNull(),
    },
    (table) => [
      index("idx_talvy_ledger_session_epoch_kind").on(
        table.tenantId,
        table.userId,
        table.sessionId,
        table.epoch,
        table.kind,
        table.seq,
      ),
    ],
  );
}

function buildUiEventsTable<TSchema extends string | undefined>(
  defineTable: PgTableFn<TSchema>,
) {
  return defineTable(
    "talvy_ui_events",
    {
      seq: serial("seq").primaryKey(),
      id: text("id").notNull().unique(),
      tenantId: text("tenant_id").notNull(),
      userId: text("user_id").notNull(),
      sessionId: text("session_id").notNull(),
      entity: text("entity").notNull(),
      eventType: text("event_type").notNull(),
      summaryJson: text("summary_json").notNull(),
      consumedAtTurn: integer("consumed_at_turn"),
      createdAt: bigint("created_at", { mode: "number" }).notNull(),
    },
    (table) => [
      index("idx_talvy_ui_events_session_pending").on(
        table.tenantId,
        table.userId,
        table.sessionId,
        table.consumedAtTurn,
        table.seq,
      ),
    ],
  );
}

function buildConfirmationsTable<TSchema extends string | undefined>(
  defineTable: PgTableFn<TSchema>,
) {
  return defineTable(
    "talvy_confirmations",
    {
      confirmationId: text("confirmation_id").primaryKey(),
      tenantId: text("tenant_id").notNull(),
      userId: text("user_id").notNull(),
      sessionId: text("session_id").notNull(),
      entity: text("entity").notNull(),
      action: text("action").notNull(),
      idsJson: text("ids_json").notNull(),
      paramsJson: text("params_json").notNull(),
      payloadHash: text("payload_hash").notNull(),
      summary: text("summary").notNull(),
      status: text("status").notNull().default("pending"),
      expiresAt: bigint("expires_at", { mode: "number" }).notNull(),
      consumedAt: bigint("consumed_at", { mode: "number" }),
      createdAt: bigint("created_at", { mode: "number" }).notNull(),
    },
    (table) => [
      index("idx_talvy_confirmations_session_status").on(
        table.tenantId,
        table.userId,
        table.sessionId,
        table.status,
      ),
    ],
  );
}

function buildUiStateTable<TSchema extends string | undefined>(
  defineTable: PgTableFn<TSchema>,
) {
  return defineTable(
    "talvy_ui_state",
    {
      tenantId: text("tenant_id").notNull(),
      userId: text("user_id").notNull(),
      sessionId: text("session_id").notNull(),
      stateKey: text("state_key").notNull(),
      valueJson: text("value_json").notNull(),
      updatedAt: bigint("updated_at", { mode: "number" }).notNull(),
    },
    (table) => [
      primaryKey({ columns: [table.tenantId, table.userId, table.sessionId, table.stateKey] }),
    ],
  );
}

export const talvyPgSessions = buildSessionsTable(pgTable);
export const talvyPgRefs = buildRefsTable(pgTable);
export const talvyPgLedgerEntries = buildLedgerEntriesTable(pgTable);
export const talvyPgUiEvents = buildUiEventsTable(pgTable);
export const talvyPgConfirmations = buildConfirmationsTable(pgTable);
export const talvyPgUiState = buildUiStateTable(pgTable);

/**
 * Builds Drizzle table definitions for the 6 Talvy PostgreSQL session store tables,
 * optionally bound to a custom PostgreSQL schema (for example `pgSchema("app_private")` or `"app_private"`).
 */
export function createTalvyPgSessionTables(options?: TalvyPgSessionSchemaOptions) {
  const schemaName = resolvePgSchemaName(options?.schema);
  const resolvedSchema =
    options?.schema === undefined
      ? undefined
      : typeof options.schema === "string"
        ? pgSchema(schemaName!)
        : options.schema;

  if (resolvedSchema === undefined) {
    return {
      sessions: talvyPgSessions as ReturnType<typeof buildSessionsTable<string | undefined>>,
      refs: talvyPgRefs as ReturnType<typeof buildRefsTable<string | undefined>>,
      ledgerEntries: talvyPgLedgerEntries as ReturnType<typeof buildLedgerEntriesTable<string | undefined>>,
      uiEvents: talvyPgUiEvents as ReturnType<typeof buildUiEventsTable<string | undefined>>,
      confirmations: talvyPgConfirmations as ReturnType<typeof buildConfirmationsTable<string | undefined>>,
      uiState: talvyPgUiState as ReturnType<typeof buildUiStateTable<string | undefined>>,
    } as const;
  }

  const defineTable: PgTableFn<string | undefined> = resolvedSchema.table;
  return {
    sessions: buildSessionsTable(defineTable),
    refs: buildRefsTable(defineTable),
    ledgerEntries: buildLedgerEntriesTable(defineTable),
    uiEvents: buildUiEventsTable(defineTable),
    confirmations: buildConfirmationsTable(defineTable),
    uiState: buildUiStateTable(defineTable),
  } as const;
}

export type TalvyPgSessionTables = ReturnType<typeof createTalvyPgSessionTables>;

/**
 * Builds idempotent PostgreSQL DDL statements for the Talvy session store tables,
 * optionally creating and qualifying a custom PostgreSQL schema.
 */
export function buildTalvyPgSessionStoreDdl(
  options?: TalvyPgSessionSchemaOptions,
): readonly string[] {
  const schemaName = resolvePgSchemaName(options?.schema);
  const qualify = (tableName: string): string =>
    schemaName === undefined ? tableName : `${quotePgIdent(schemaName)}.${quotePgIdent(tableName)}`;

  const statements: string[] = [];
  if (schemaName !== undefined) {
    statements.push(`CREATE SCHEMA IF NOT EXISTS ${quotePgIdent(schemaName)}`);
  }

  statements.push(
    `CREATE TABLE IF NOT EXISTS ${qualify("talvy_sessions")} (
    tenant_id TEXT NOT NULL,
    user_id TEXT NOT NULL,
    session_id TEXT NOT NULL,
    current_turn INTEGER NOT NULL DEFAULT 0,
    current_epoch INTEGER NOT NULL DEFAULT 0,
    epoch_start_turn INTEGER NOT NULL DEFAULT 0,
    epoch_tokens_est INTEGER NOT NULL DEFAULT 0,
    milestone_json TEXT,
    updated_at BIGINT NOT NULL,
    PRIMARY KEY (tenant_id, user_id, session_id)
  )`,
    `CREATE TABLE IF NOT EXISTS ${qualify("talvy_refs")} (
    ref_id TEXT PRIMARY KEY NOT NULL,
    tenant_id TEXT NOT NULL,
    user_id TEXT NOT NULL,
    session_id TEXT NOT NULL,
    entity TEXT NOT NULL,
    ids_json TEXT NOT NULL,
    query_json TEXT NOT NULL,
    stale BOOLEAN NOT NULL DEFAULT FALSE,
    created_turn INTEGER NOT NULL,
    expires_at BIGINT NOT NULL,
    created_at BIGINT NOT NULL
  )`,
    `CREATE INDEX IF NOT EXISTS idx_talvy_refs_session_entity
    ON ${qualify("talvy_refs")} (tenant_id, user_id, session_id, entity)`,
    `CREATE TABLE IF NOT EXISTS ${qualify("talvy_ledger_entries")} (
    seq SERIAL PRIMARY KEY,
    id TEXT NOT NULL UNIQUE,
    tenant_id TEXT NOT NULL,
    user_id TEXT NOT NULL,
    session_id TEXT NOT NULL,
    epoch INTEGER NOT NULL,
    turn INTEGER NOT NULL,
    kind TEXT NOT NULL,
    payload_json TEXT NOT NULL,
    created_at BIGINT NOT NULL
  )`,
    `CREATE INDEX IF NOT EXISTS idx_talvy_ledger_session_epoch_kind
    ON ${qualify("talvy_ledger_entries")} (tenant_id, user_id, session_id, epoch, kind, seq)`,
    `CREATE TABLE IF NOT EXISTS ${qualify("talvy_ui_events")} (
    seq SERIAL PRIMARY KEY,
    id TEXT NOT NULL UNIQUE,
    tenant_id TEXT NOT NULL,
    user_id TEXT NOT NULL,
    session_id TEXT NOT NULL,
    entity TEXT NOT NULL,
    event_type TEXT NOT NULL,
    summary_json TEXT NOT NULL,
    consumed_at_turn INTEGER,
    created_at BIGINT NOT NULL
  )`,
    `CREATE INDEX IF NOT EXISTS idx_talvy_ui_events_session_pending
    ON ${qualify("talvy_ui_events")} (tenant_id, user_id, session_id, consumed_at_turn, seq)`,
    `CREATE TABLE IF NOT EXISTS ${qualify("talvy_confirmations")} (
    confirmation_id TEXT PRIMARY KEY NOT NULL,
    tenant_id TEXT NOT NULL,
    user_id TEXT NOT NULL,
    session_id TEXT NOT NULL,
    entity TEXT NOT NULL,
    action TEXT NOT NULL,
    ids_json TEXT NOT NULL,
    params_json TEXT NOT NULL,
    payload_hash TEXT NOT NULL,
    summary TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending',
    expires_at BIGINT NOT NULL,
    consumed_at BIGINT,
    created_at BIGINT NOT NULL
  )`,
    `CREATE INDEX IF NOT EXISTS idx_talvy_confirmations_session_status
    ON ${qualify("talvy_confirmations")} (tenant_id, user_id, session_id, status)`,
    `CREATE TABLE IF NOT EXISTS ${qualify("talvy_ui_state")} (
    tenant_id TEXT NOT NULL,
    user_id TEXT NOT NULL,
    session_id TEXT NOT NULL,
    state_key TEXT NOT NULL,
    value_json TEXT NOT NULL,
    updated_at BIGINT NOT NULL,
    PRIMARY KEY (tenant_id, user_id, session_id, state_key)
  )`,
  );

  return statements;
}

export const TALVY_PG_SESSION_STORE_DDL: readonly string[] = buildTalvyPgSessionStoreDdl();

export type PgSqlExecutableClient =
  | { exec(query: string): PromiseLike<unknown> }
  | { query(query: string): PromiseLike<unknown> }
  | { execute(query: SQLWrapper | string): PromiseLike<unknown> };

export async function ensureTalvyPgSessionStoreSchema(
  client: PgSqlExecutableClient,
  options?: TalvyPgSessionSchemaOptions,
): Promise<void> {
  const statements =
    options?.schema !== undefined
      ? buildTalvyPgSessionStoreDdl(options)
      : TALVY_PG_SESSION_STORE_DDL;
  for (const statement of statements) {
    if ("exec" in client && typeof client.exec === "function") {
      await client.exec(statement);
    } else if ("query" in client && typeof client.query === "function") {
      await client.query(statement);
    } else if ("execute" in client && typeof client.execute === "function") {
      await client.execute(sql.raw(statement));
    }
  }
}
