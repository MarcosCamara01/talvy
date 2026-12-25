import { sql, type SQLWrapper } from "drizzle-orm";
import {
  bigint,
  boolean,
  index,
  int,
  mediumtext,
  mysqlTable,
  primaryKey,
  varchar,
} from "drizzle-orm/mysql-core";

export const talvyMysqlSessions = mysqlTable(
  "talvy_sessions",
  {
    tenantId: varchar("tenant_id", { length: 191 }).notNull(),
    userId: varchar("user_id", { length: 191 }).notNull(),
    sessionId: varchar("session_id", { length: 191 }).notNull(),
    currentTurn: int("current_turn").notNull().default(0),
    currentEpoch: int("current_epoch").notNull().default(0),
    epochStartTurn: int("epoch_start_turn").notNull().default(0),
    epochTokensEst: int("epoch_tokens_est").notNull().default(0),
    milestoneJson: mediumtext("milestone_json"),
    updatedAt: bigint("updated_at", { mode: "number" }).notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.tenantId, table.userId, table.sessionId] }),
  ],
);

export const talvyMysqlRefs = mysqlTable(
  "talvy_refs",
  {
    refId: varchar("ref_id", { length: 191 }).primaryKey(),
    tenantId: varchar("tenant_id", { length: 191 }).notNull(),
    userId: varchar("user_id", { length: 191 }).notNull(),
    sessionId: varchar("session_id", { length: 191 }).notNull(),
    entity: varchar("entity", { length: 191 }).notNull(),
    idsJson: mediumtext("ids_json").notNull(),
    queryJson: mediumtext("query_json").notNull(),
    stale: boolean("stale").notNull().default(false),
    createdTurn: int("created_turn").notNull(),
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

export const talvyMysqlLedgerEntries = mysqlTable(
  "talvy_ledger_entries",
  {
    seq: bigint("seq", { mode: "number" }).autoincrement().primaryKey(),
    id: varchar("id", { length: 191 }).notNull().unique(),
    tenantId: varchar("tenant_id", { length: 191 }).notNull(),
    userId: varchar("user_id", { length: 191 }).notNull(),
    sessionId: varchar("session_id", { length: 191 }).notNull(),
    epoch: int("epoch").notNull(),
    turn: int("turn").notNull(),
    kind: varchar("kind", { length: 64 }).notNull(),
    payloadJson: mediumtext("payload_json").notNull(),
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

export const talvyMysqlUiEvents = mysqlTable(
  "talvy_ui_events",
  {
    seq: bigint("seq", { mode: "number" }).autoincrement().primaryKey(),
    id: varchar("id", { length: 191 }).notNull().unique(),
    tenantId: varchar("tenant_id", { length: 191 }).notNull(),
    userId: varchar("user_id", { length: 191 }).notNull(),
    sessionId: varchar("session_id", { length: 191 }).notNull(),
    entity: varchar("entity", { length: 191 }).notNull(),
    eventType: varchar("event_type", { length: 64 }).notNull(),
    summaryJson: mediumtext("summary_json").notNull(),
    consumedAtTurn: int("consumed_at_turn"),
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

export const talvyMysqlConfirmations = mysqlTable(
  "talvy_confirmations",
  {
    confirmationId: varchar("confirmation_id", { length: 191 }).primaryKey(),
    tenantId: varchar("tenant_id", { length: 191 }).notNull(),
    userId: varchar("user_id", { length: 191 }).notNull(),
    sessionId: varchar("session_id", { length: 191 }).notNull(),
    entity: varchar("entity", { length: 191 }).notNull(),
    action: varchar("action", { length: 191 }).notNull(),
    idsJson: mediumtext("ids_json").notNull(),
    paramsJson: mediumtext("params_json").notNull(),
    payloadHash: varchar("payload_hash", { length: 191 }).notNull(),
    summary: mediumtext("summary").notNull(),
    status: varchar("status", { length: 32 }).notNull().default("pending"),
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

export const talvyMysqlUiState = mysqlTable(
  "talvy_ui_state",
  {
    tenantId: varchar("tenant_id", { length: 191 }).notNull(),
    userId: varchar("user_id", { length: 191 }).notNull(),
    sessionId: varchar("session_id", { length: 191 }).notNull(),
    stateKey: varchar("state_key", { length: 64 }).notNull(),
    valueJson: mediumtext("value_json").notNull(),
    updatedAt: bigint("updated_at", { mode: "number" }).notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.tenantId, table.userId, table.sessionId, table.stateKey] }),
  ],
);

export const TALVY_MYSQL_SESSION_STORE_DDL: readonly string[] = [
  `CREATE TABLE IF NOT EXISTS talvy_sessions (
    tenant_id VARCHAR(191) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin NOT NULL,
    user_id VARCHAR(191) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin NOT NULL,
    session_id VARCHAR(191) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin NOT NULL,
    current_turn INT NOT NULL DEFAULT 0,
    current_epoch INT NOT NULL DEFAULT 0,
    epoch_start_turn INT NOT NULL DEFAULT 0,
    epoch_tokens_est INT NOT NULL DEFAULT 0,
    milestone_json MEDIUMTEXT,
    updated_at BIGINT NOT NULL,
    PRIMARY KEY (tenant_id, user_id, session_id)
  )`,
  `CREATE TABLE IF NOT EXISTS talvy_refs (
    ref_id VARCHAR(191) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin PRIMARY KEY NOT NULL,
    tenant_id VARCHAR(191) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin NOT NULL,
    user_id VARCHAR(191) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin NOT NULL,
    session_id VARCHAR(191) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin NOT NULL,
    entity VARCHAR(191) NOT NULL,
    ids_json MEDIUMTEXT NOT NULL,
    query_json MEDIUMTEXT NOT NULL,
    stale BOOLEAN NOT NULL DEFAULT FALSE,
    created_turn INT NOT NULL,
    expires_at BIGINT NOT NULL,
    created_at BIGINT NOT NULL,
    INDEX idx_talvy_refs_session_entity (tenant_id, user_id, session_id, entity)
  )`,
  `CREATE TABLE IF NOT EXISTS talvy_ledger_entries (
    seq BIGINT AUTO_INCREMENT PRIMARY KEY,
    id VARCHAR(191) NOT NULL UNIQUE,
    tenant_id VARCHAR(191) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin NOT NULL,
    user_id VARCHAR(191) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin NOT NULL,
    session_id VARCHAR(191) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin NOT NULL,
    epoch INT NOT NULL,
    turn INT NOT NULL,
    kind VARCHAR(64) NOT NULL,
    payload_json MEDIUMTEXT NOT NULL,
    created_at BIGINT NOT NULL,
    INDEX idx_talvy_ledger_session_epoch_kind (tenant_id, user_id, session_id, epoch, kind, seq)
  )`,
  `CREATE TABLE IF NOT EXISTS talvy_ui_events (
    seq BIGINT AUTO_INCREMENT PRIMARY KEY,
    id VARCHAR(191) NOT NULL UNIQUE,
    tenant_id VARCHAR(191) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin NOT NULL,
    user_id VARCHAR(191) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin NOT NULL,
    session_id VARCHAR(191) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin NOT NULL,
    entity VARCHAR(191) NOT NULL,
    event_type VARCHAR(64) NOT NULL,
    summary_json MEDIUMTEXT NOT NULL,
    consumed_at_turn INT,
    created_at BIGINT NOT NULL,
    INDEX idx_talvy_ui_events_session_pending (tenant_id, user_id, session_id, consumed_at_turn, seq)
  )`,
  `CREATE TABLE IF NOT EXISTS talvy_confirmations (
    confirmation_id VARCHAR(191) PRIMARY KEY NOT NULL,
    tenant_id VARCHAR(191) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin NOT NULL,
    user_id VARCHAR(191) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin NOT NULL,
    session_id VARCHAR(191) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin NOT NULL,
    entity VARCHAR(191) NOT NULL,
    action VARCHAR(191) NOT NULL,
    ids_json MEDIUMTEXT NOT NULL,
    params_json MEDIUMTEXT NOT NULL,
    payload_hash VARCHAR(191) NOT NULL,
    summary MEDIUMTEXT NOT NULL,
    status VARCHAR(32) NOT NULL DEFAULT 'pending',
    expires_at BIGINT NOT NULL,
    consumed_at BIGINT,
    created_at BIGINT NOT NULL,
    INDEX idx_talvy_confirmations_session_status (tenant_id, user_id, session_id, status)
  )`,
  `CREATE TABLE IF NOT EXISTS talvy_ui_state (
    tenant_id VARCHAR(191) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin NOT NULL,
    user_id VARCHAR(191) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin NOT NULL,
    session_id VARCHAR(191) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin NOT NULL,
    state_key VARCHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
    value_json MEDIUMTEXT NOT NULL,
    updated_at BIGINT NOT NULL,
    PRIMARY KEY (tenant_id, user_id, session_id, state_key)
  )`,
];

export type MysqlSqlExecutableClient =
  | { query(query: string): PromiseLike<unknown> }
  | { execute(query: SQLWrapper | string): PromiseLike<unknown> };

export async function ensureTalvyMysqlSessionStoreSchema(
  client: MysqlSqlExecutableClient,
): Promise<void> {
  for (const statement of TALVY_MYSQL_SESSION_STORE_DDL) {
    if ("query" in client && typeof client.query === "function") {
      await client.query(statement);
    } else if ("execute" in client && typeof client.execute === "function") {
      await client.execute(sql.raw(statement));
    }
  }
}
