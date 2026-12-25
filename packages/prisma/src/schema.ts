export const TALVY_PRISMA_SESSION_SCHEMA = `model TalvySession {
  tenantId       String  @map("tenant_id")
  userId         String  @map("user_id")
  sessionId      String  @map("session_id")
  currentTurn    Int     @default(0) @map("current_turn")
  currentEpoch   Int     @default(0) @map("current_epoch")
  epochStartTurn Int     @default(0) @map("epoch_start_turn")
  epochTokensEst Int     @default(0) @map("epoch_tokens_est")
  milestoneJson  String? @map("milestone_json")
  updatedAt      BigInt  @map("updated_at")

  @@id([tenantId, userId, sessionId])
  @@map("talvy_sessions")
}

model TalvyRef {
  refId       String  @id @map("ref_id")
  tenantId    String  @map("tenant_id")
  userId      String  @map("user_id")
  sessionId   String  @map("session_id")
  entity      String
  idsJson     String  @map("ids_json")
  queryJson   String  @map("query_json")
  stale       Boolean @default(false)
  createdTurn Int     @map("created_turn")
  expiresAt   BigInt  @map("expires_at")
  createdAt   BigInt  @map("created_at")

  @@index([tenantId, userId, sessionId, entity], map: "idx_talvy_refs_session_entity")
  @@map("talvy_refs")
}

model TalvyLedgerEntry {
  seq         Int    @id @default(autoincrement())
  id          String @unique
  tenantId    String @map("tenant_id")
  userId      String @map("user_id")
  sessionId   String @map("session_id")
  epoch       Int
  turn        Int
  kind        String
  payloadJson String @map("payload_json")
  createdAt   BigInt @map("created_at")

  @@index([tenantId, userId, sessionId, epoch, kind, seq], map: "idx_talvy_ledger_session_epoch_kind")
  @@map("talvy_ledger_entries")
}

model TalvyUiEvent {
  seq            Int    @id @default(autoincrement())
  id             String @unique
  tenantId       String @map("tenant_id")
  userId         String @map("user_id")
  sessionId      String @map("session_id")
  entity         String
  eventType      String @map("event_type")
  summaryJson    String @map("summary_json")
  consumedAtTurn Int?   @map("consumed_at_turn")
  createdAt      BigInt @map("created_at")

  @@index([tenantId, userId, sessionId, consumedAtTurn, seq], map: "idx_talvy_ui_events_session_pending")
  @@map("talvy_ui_events")
}

model TalvyConfirmation {
  confirmationId String  @id @map("confirmation_id")
  tenantId       String  @map("tenant_id")
  userId         String  @map("user_id")
  sessionId      String  @map("session_id")
  entity         String
  action         String
  idsJson        String  @map("ids_json")
  paramsJson     String  @map("params_json")
  payloadHash    String  @map("payload_hash")
  summary        String
  status         String  @default("pending")
  expiresAt      BigInt  @map("expires_at")
  consumedAt     BigInt? @map("consumed_at")
  createdAt      BigInt  @map("created_at")

  @@index([tenantId, userId, sessionId, status], map: "idx_talvy_confirmations_session_status")
  @@map("talvy_confirmations")
}

model TalvyUiState {
  tenantId  String @map("tenant_id")
  userId    String @map("user_id")
  sessionId String @map("session_id")
  stateKey  String @map("state_key")
  valueJson String @map("value_json")
  updatedAt BigInt @map("updated_at")

  @@id([tenantId, userId, sessionId, stateKey])
  @@map("talvy_ui_state")
}
`;

export const TALVY_PRISMA_MYSQL_SESSION_SCHEMA = `model TalvySession {
  tenantId       String  @db.VarChar(191) @map("tenant_id")
  userId         String  @db.VarChar(191) @map("user_id")
  sessionId      String  @db.VarChar(191) @map("session_id")
  currentTurn    Int     @default(0) @map("current_turn")
  currentEpoch   Int     @default(0) @map("current_epoch")
  epochStartTurn Int     @default(0) @map("epoch_start_turn")
  epochTokensEst Int     @default(0) @map("epoch_tokens_est")
  milestoneJson  String? @db.MediumText @map("milestone_json")
  updatedAt      BigInt  @map("updated_at")

  @@id([tenantId, userId, sessionId])
  @@map("talvy_sessions")
}

model TalvyRef {
  refId       String  @id @db.VarChar(191) @map("ref_id")
  tenantId    String  @db.VarChar(191) @map("tenant_id")
  userId      String  @db.VarChar(191) @map("user_id")
  sessionId   String  @db.VarChar(191) @map("session_id")
  entity      String  @db.VarChar(191)
  idsJson     String  @db.MediumText @map("ids_json")
  queryJson   String  @db.MediumText @map("query_json")
  stale       Boolean @default(false)
  createdTurn Int     @map("created_turn")
  expiresAt   BigInt  @map("expires_at")
  createdAt   BigInt  @map("created_at")

  @@index([tenantId, userId, sessionId, entity], map: "idx_talvy_refs_session_entity")
  @@map("talvy_refs")
}

model TalvyLedgerEntry {
  seq         Int    @id @default(autoincrement())
  id          String @unique @db.VarChar(191)
  tenantId    String @db.VarChar(191) @map("tenant_id")
  userId      String @db.VarChar(191) @map("user_id")
  sessionId   String @db.VarChar(191) @map("session_id")
  epoch       Int
  turn        Int
  kind        String @db.VarChar(64)
  payloadJson String @db.MediumText @map("payload_json")
  createdAt   BigInt @map("created_at")

  @@index([tenantId, userId, sessionId, epoch, kind, seq], map: "idx_talvy_ledger_session_epoch_kind")
  @@map("talvy_ledger_entries")
}

model TalvyUiEvent {
  seq            Int    @id @default(autoincrement())
  id             String @unique @db.VarChar(191)
  tenantId       String @db.VarChar(191) @map("tenant_id")
  userId         String @db.VarChar(191) @map("user_id")
  sessionId      String @db.VarChar(191) @map("session_id")
  entity         String @db.VarChar(191)
  eventType      String @db.VarChar(64) @map("event_type")
  summaryJson    String @db.MediumText @map("summary_json")
  consumedAtTurn Int?   @map("consumed_at_turn")
  createdAt      BigInt @map("created_at")

  @@index([tenantId, userId, sessionId, consumedAtTurn, seq], map: "idx_talvy_ui_events_session_pending")
  @@map("talvy_ui_events")
}

model TalvyConfirmation {
  confirmationId String  @id @db.VarChar(191) @map("confirmation_id")
  tenantId       String  @db.VarChar(191) @map("tenant_id")
  userId         String  @db.VarChar(191) @map("user_id")
  sessionId      String  @db.VarChar(191) @map("session_id")
  entity         String  @db.VarChar(191)
  action         String  @db.VarChar(191)
  idsJson        String  @db.MediumText @map("ids_json")
  paramsJson     String  @db.MediumText @map("params_json")
  payloadHash    String  @db.VarChar(191) @map("payload_hash")
  summary        String  @db.MediumText
  status         String  @default("pending") @db.VarChar(32)
  expiresAt      BigInt  @map("expires_at")
  consumedAt     BigInt? @map("consumed_at")
  createdAt      BigInt  @map("created_at")

  @@index([tenantId, userId, sessionId, status], map: "idx_talvy_confirmations_session_status")
  @@map("talvy_confirmations")
}

model TalvyUiState {
  tenantId  String @db.VarChar(191) @map("tenant_id")
  userId    String @db.VarChar(191) @map("user_id")
  sessionId String @db.VarChar(191) @map("session_id")
  stateKey  String @db.VarChar(64) @map("state_key")
  valueJson String @db.MediumText @map("value_json")
  updatedAt BigInt @map("updated_at")

  @@id([tenantId, userId, sessionId, stateKey])
  @@map("talvy_ui_state")
}
`;
