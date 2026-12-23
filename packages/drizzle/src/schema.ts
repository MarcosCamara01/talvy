import {
  index,
  integer,
  primaryKey,
  sqliteTable,
  text,
} from "drizzle-orm/sqlite-core";

export const talvySessions = sqliteTable(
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
    updatedAt: integer("updated_at").notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.tenantId, table.userId, table.sessionId] }),
  ],
);

export const talvyRefs = sqliteTable(
  "talvy_refs",
  {
    refId: text("ref_id").primaryKey(),
    tenantId: text("tenant_id").notNull(),
    userId: text("user_id").notNull(),
    sessionId: text("session_id").notNull(),
    entity: text("entity").notNull(),
    idsJson: text("ids_json").notNull(),
    queryJson: text("query_json").notNull(),
    stale: integer("stale", { mode: "boolean" }).notNull().default(false),
    createdTurn: integer("created_turn").notNull(),
    expiresAt: integer("expires_at").notNull(),
    createdAt: integer("created_at").notNull(),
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

export const talvyLedgerEntries = sqliteTable(
  "talvy_ledger_entries",
  {
    seq: integer("seq").primaryKey({ autoIncrement: true }),
    id: text("id").notNull().unique(),
    tenantId: text("tenant_id").notNull(),
    userId: text("user_id").notNull(),
    sessionId: text("session_id").notNull(),
    epoch: integer("epoch").notNull(),
    turn: integer("turn").notNull(),
    kind: text("kind").notNull(),
    payloadJson: text("payload_json").notNull(),
    createdAt: integer("created_at").notNull(),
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

export const talvyUiEvents = sqliteTable(
  "talvy_ui_events",
  {
    seq: integer("seq").primaryKey({ autoIncrement: true }),
    id: text("id").notNull().unique(),
    tenantId: text("tenant_id").notNull(),
    userId: text("user_id").notNull(),
    sessionId: text("session_id").notNull(),
    entity: text("entity").notNull(),
    eventType: text("event_type").notNull(),
    summaryJson: text("summary_json").notNull(),
    consumedAtTurn: integer("consumed_at_turn"),
    createdAt: integer("created_at").notNull(),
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

export const talvyConfirmations = sqliteTable(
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
    expiresAt: integer("expires_at").notNull(),
    consumedAt: integer("consumed_at"),
    createdAt: integer("created_at").notNull(),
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

export const talvyUiState = sqliteTable(
  "talvy_ui_state",
  {
    tenantId: text("tenant_id").notNull(),
    userId: text("user_id").notNull(),
    sessionId: text("session_id").notNull(),
    stateKey: text("state_key").notNull(),
    valueJson: text("value_json").notNull(),
    updatedAt: integer("updated_at").notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.tenantId, table.userId, table.sessionId, table.stateKey] }),
  ],
);

export const TALVY_SESSION_STORE_DDL: readonly string[] = [
  `CREATE TABLE IF NOT EXISTS talvy_sessions (
    tenant_id TEXT NOT NULL,
    user_id TEXT NOT NULL,
    session_id TEXT NOT NULL,
    current_turn INTEGER NOT NULL DEFAULT 0,
    current_epoch INTEGER NOT NULL DEFAULT 0,
    epoch_start_turn INTEGER NOT NULL DEFAULT 0,
    epoch_tokens_est INTEGER NOT NULL DEFAULT 0,
    milestone_json TEXT,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (tenant_id, user_id, session_id)
  )`,
  `CREATE TABLE IF NOT EXISTS talvy_refs (
    ref_id TEXT PRIMARY KEY NOT NULL,
    tenant_id TEXT NOT NULL,
    user_id TEXT NOT NULL,
    session_id TEXT NOT NULL,
    entity TEXT NOT NULL,
    ids_json TEXT NOT NULL,
    query_json TEXT NOT NULL,
    stale INTEGER NOT NULL DEFAULT 0,
    created_turn INTEGER NOT NULL,
    expires_at INTEGER NOT NULL,
    created_at INTEGER NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_talvy_refs_session_entity
    ON talvy_refs (tenant_id, user_id, session_id, entity)`,
  `CREATE TABLE IF NOT EXISTS talvy_ledger_entries (
    seq INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
    id TEXT NOT NULL UNIQUE,
    tenant_id TEXT NOT NULL,
    user_id TEXT NOT NULL,
    session_id TEXT NOT NULL,
    epoch INTEGER NOT NULL,
    turn INTEGER NOT NULL,
    kind TEXT NOT NULL,
    payload_json TEXT NOT NULL,
    created_at INTEGER NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_talvy_ledger_session_epoch_kind
    ON talvy_ledger_entries (tenant_id, user_id, session_id, epoch, kind, seq)`,
  `CREATE TABLE IF NOT EXISTS talvy_ui_events (
    seq INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
    id TEXT NOT NULL UNIQUE,
    tenant_id TEXT NOT NULL,
    user_id TEXT NOT NULL,
    session_id TEXT NOT NULL,
    entity TEXT NOT NULL,
    event_type TEXT NOT NULL,
    summary_json TEXT NOT NULL,
    consumed_at_turn INTEGER,
    created_at INTEGER NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_talvy_ui_events_session_pending
    ON talvy_ui_events (tenant_id, user_id, session_id, consumed_at_turn, seq)`,
  `CREATE TABLE IF NOT EXISTS talvy_confirmations (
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
    expires_at INTEGER NOT NULL,
    consumed_at INTEGER,
    created_at INTEGER NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_talvy_confirmations_session_status
    ON talvy_confirmations (tenant_id, user_id, session_id, status)`,
  `CREATE TABLE IF NOT EXISTS talvy_ui_state (
    tenant_id TEXT NOT NULL,
    user_id TEXT NOT NULL,
    session_id TEXT NOT NULL,
    state_key TEXT NOT NULL,
    value_json TEXT NOT NULL,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (tenant_id, user_id, session_id, state_key)
  )`,
];

export interface SqlExecutableClient {
  execute(sql: string): Promise<unknown>;
}

export async function ensureTalvySessionStoreSchema(
  client: SqlExecutableClient,
): Promise<void> {
  for (const statement of TALVY_SESSION_STORE_DDL) {
    await client.execute(statement);
  }
}

export * from "./schema-pg.js";
export * from "./schema-mysql.js";
