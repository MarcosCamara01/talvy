import { createClient, type Client } from "@libsql/client";
import { PGlite } from "@electric-sql/pglite";
import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/libsql";
import { drizzle as drizzlePg } from "drizzle-orm/pglite";
import { integer, sqliteTable, text } from "drizzle-orm/sqlite-core";
import { afterEach, describe, expect, it } from "vitest";
import { z } from "zod";
import {
  createTalvyRuntime,
  defineAction,
  isTalvyError,
  type TalvyContext,
} from "@talvy/core";
import {
  createDrizzleSessionStore,
  drizzleEntity,
  ensureTalvySessionStoreSchema,
  talvyConfirmations,
  type DrizzleSessionStoreOptions,
  type DrizzleSqliteDb,
} from "../src/index.js";
import { createMockMysqlDb } from "./helpers/mock-mysql.js";

const ordersTable = sqliteTable("orders", {
  id: integer("id").primaryKey(),
  tenantId: text("tenant_id").notNull(),
  customerName: text("customer_name").notNull(),
  status: text("status").notNull(),
  totalCents: integer("total_cents").notNull(),
});

const orderSchema = z.object({
  id: z.number().int(),
  tenantId: z.string(),
  customerName: z.string(),
  status: z.enum(["draft", "tagged", "cancelled"]),
  totalCents: z.number().int(),
});

const sessionACtx: TalvyContext = {
  tenantId: "tenant_acme",
  userId: "user_alice",
  sessionId: "sess_shared_1",
  roles: ["operator"],
};

const sessionBCtx: TalvyContext = {
  tenantId: "tenant_acme",
  userId: "user_alice",
  sessionId: "sess_other_2",
  roles: ["operator"],
};

const otherUserCtx: TalvyContext = {
  tenantId: "tenant_acme",
  userId: "user_mallory",
  sessionId: "sess_shared_1",
  roles: ["operator"],
};

const otherTenantCtx: TalvyContext = {
  tenantId: "tenant_evil",
  userId: "user_alice",
  sessionId: "sess_shared_1",
  roles: ["operator"],
};

const openClients: Client[] = [];

afterEach(() => {
  while (openClients.length > 0) {
    openClients.pop()?.close();
  }
});

function buildRuntimeInstance(
  db: DrizzleSqliteDb,
  now: () => number,
  options?: { readonly compactionTurnInterval?: number },
) {
  const store = createDrizzleSessionStore(db, { now });

  const orders = drizzleEntity({
    name: "orders",
    db,
    table: ordersTable,
    schema: orderSchema,
    expose: ["id", "customerName", "status", "totalCents"],
    scope: (ctx, t) => eq(t.tenantId, ctx.tenantId),
    actions: {
      markTagged: defineAction({
        risk: "reversible",
        params: { note: z.string().min(1) },
        authorize: ({ ctx }) => ctx.roles.includes("operator"),
        execute: async ({ ids, params, tx }) => {
          for (const id of ids) {
            if (typeof id === "number") {
              await tx
                .update(ordersTable)
                .set({ status: "tagged" })
                .where(eq(ordersTable.id, id));
            }
          }
          return { taggedIds: ids, note: params.note };
        },
      }),
      cancelOrders: defineAction({
        risk: "irreversible",
        params: { reason: z.string().min(1) },
        authorize: ({ ctx }) => ctx.roles.includes("operator"),
        summarize: ({ rows, params }) =>
          `Cancel ${rows.length} order(s) for reason: ${params.reason}`,
        execute: async ({ ids, params, tx }) => {
          for (const id of ids) {
            if (typeof id === "number") {
              await tx
                .update(ordersTable)
                .set({ status: "cancelled" })
                .where(eq(ordersTable.id, id));
            }
          }
          return { cancelledIds: ids, reason: params.reason };
        },
      }),
    },
  });

  return createTalvyRuntime({
    entities: [orders],
    store,
    now,
    ...(options?.compactionTurnInterval !== undefined
      ? { ledger: { compactionTurnInterval: options.compactionTurnInterval, now } }
      : {}),
  });
}

async function createSharedDb() {
  const client = createClient({ url: ":memory:" });
  openClients.push(client);

  await client.execute(`
    CREATE TABLE orders (
      id INTEGER PRIMARY KEY,
      tenant_id TEXT NOT NULL,
      customer_name TEXT NOT NULL,
      status TEXT NOT NULL,
      total_cents INTEGER NOT NULL
    )
  `);
  await ensureTalvySessionStoreSchema(client);

  const db = drizzle(client);
  await db.insert(ordersTable).values([
    {
      id: 101,
      tenantId: "tenant_acme",
      customerName: "Ada Lovelace",
      status: "draft",
      totalCents: 4500,
    },
    {
      id: 102,
      tenantId: "tenant_acme",
      customerName: "Grace Hopper",
      status: "draft",
      totalCents: 8900,
    },
  ]);

  return { client, db };
}

describe("createDrizzleSessionStore cross-instance persistence", () => {
  it("persists refs, UI events, ledger entries, and atomic confirmations across two separate TalvyRuntime instances", async () => {
    const { db } = await createSharedDb();
    let currentTime = 1_700_000_000_000;
    const now = () => currentTime;

    const runtime1 = buildRuntimeInstance(db, now);

    const queryResult = await runtime1.query(
      sessionACtx,
      "orders",
      { status: "draft", orderBy: "id:asc" },
      { actor: "human" },
    );
    expect(queryResult.ref).toBeDefined();
    const savedRef = queryResult.ref;
    if (savedRef === undefined) {
      throw new Error("Expected saved selection ref");
    }

    const staged = await runtime1.executeAction(
      sessionACtx,
      "orders",
      "cancelOrders",
      {
        ids: [102],
        params: { reason: "Customer requested cancellation" },
      },
      { actor: "agent" },
    );
    expect(staged.status).toBe("awaiting_human_confirmation");
    if (staged.status !== "awaiting_human_confirmation") {
      throw new Error("Expected awaiting_human_confirmation");
    }
    const confirmationId = staged.confirmation.confirmationId;

    const runtime2 = buildRuntimeInstance(db, now);

    const prompt1 = await runtime2.ledger.buildPrompt({
      key: sessionACtx,
      systemPrompt: "You are a helpful operations assistant.",
      userMessage: "What did I just filter?",
    });
    expect(prompt1.uiEventsIncluded).toBe(1);
    const lastMessage1 = prompt1.messages[prompt1.messages.length - 1];
    expect(lastMessage1?.content).toContain('<talvy_ui_events untrusted="true">');
    expect(lastMessage1?.content).toContain('"entity":"orders"');

    await runtime2.ledger.recordTurn({
      key: sessionACtx,
      userMessage: "What did I just filter?",
      assistantText: "You filtered draft orders.",
    });

    // Subsequent prompt must NOT re-emit already consumed UI event
    const prompt2 = await runtime2.ledger.buildPrompt({
      key: sessionACtx,
      systemPrompt: "You are a helpful operations assistant.",
      userMessage: "Next question",
    });
    expect(prompt2.uiEventsIncluded).toBe(0);

    const tagResult = await runtime2.executeAction(
      sessionACtx,
      "orders",
      "markTagged",
      {
        ref: savedRef,
        params: { note: "Reviewed on second worker" },
      },
      { actor: "agent" },
    );
    expect(tagResult.status).toBe("executed");
    if (tagResult.status === "executed") {
      expect(tagResult.ids).toEqual([101, 102]);
    }

    // Because markTagged changed order 102 after cancelOrders was staged, confirming the old confirmation fails integrity check.
    await expect(
      runtime2.confirmAction(sessionACtx, confirmationId),
    ).rejects.toSatisfy(
      (err: unknown) => isTalvyError(err) && err.code === "CONFIRMATION_INVALID",
    );

    // Stage a fresh confirmation on runtime1 against the current row state, then confirm it on runtime2.
    const freshStaged = await runtime1.executeAction(
      sessionACtx,
      "orders",
      "cancelOrders",
      {
        ids: [102],
        params: { reason: "Customer requested cancellation after review" },
      },
      { actor: "agent" },
    );
    if (freshStaged.status !== "awaiting_human_confirmation") {
      throw new Error("Expected fresh awaiting_human_confirmation");
    }
    const freshConfirmationId = freshStaged.confirmation.confirmationId;

    // Because markTagged invalidated refs for "orders", reusing savedRef fails with STALE_REF
    await expect(
      runtime2.executeAction(
        sessionACtx,
        "orders",
        "markTagged",
        { ref: savedRef, params: { note: "Retry stale ref" } },
        { actor: "agent" },
      ),
    ).rejects.toSatisfy((err: unknown) => isTalvyError(err) && err.code === "STALE_REF");

    for (const foreignCtx of [sessionBCtx, otherUserCtx, otherTenantCtx]) {
      await expect(
        runtime2.confirmAction(foreignCtx, freshConfirmationId),
      ).rejects.toSatisfy((err: unknown) => isTalvyError(err) && err.code === "NOT_FOUND");
    }

    const confirmed = await runtime2.confirmAction(sessionACtx, freshConfirmationId);
    expect(confirmed.status).toBe("executed");
    if (confirmed.status === "executed") {
      expect(confirmed.ids).toEqual([102]);
      expect(confirmed.action).toBe("cancelOrders");
    }

    const row102 = await db
      .select()
      .from(ordersTable)
      .where(eq(ordersTable.id, 102));
    expect(row102[0]?.status).toBe("cancelled");

    await expect(
      runtime2.confirmAction(sessionACtx, freshConfirmationId),
    ).rejects.toSatisfy(
      (err: unknown) => isTalvyError(err) && err.code === "CONFIRMATION_CONSUMED",
    );
  });

  it("handles expired and cancelled confirmations and persists ledger compaction milestones", async () => {
    const { db } = await createSharedDb();
    let currentTime = 1_700_000_000_000;
    const now = () => currentTime;

    const runtime1 = buildRuntimeInstance(db, now, { compactionTurnInterval: 2 });

    // Stage two confirmations
    const expStaged = await runtime1.executeAction(
      sessionACtx,
      "orders",
      "cancelOrders",
      { ids: [101], params: { reason: "Expire me" } },
      { actor: "agent" },
    );
    const cancelStaged = await runtime1.executeAction(
      sessionACtx,
      "orders",
      "cancelOrders",
      { ids: [102], params: { reason: "Cancel me" } },
      { actor: "agent" },
    );

    if (
      expStaged.status !== "awaiting_human_confirmation" ||
      cancelStaged.status !== "awaiting_human_confirmation"
    ) {
      throw new Error("Expected staged confirmations");
    }

    // Mark second confirmation cancelled directly in DB
    await db
      .update(talvyConfirmations)
      .set({ status: "cancelled" })
      .where(
        eq(
          talvyConfirmations.confirmationId,
          cancelStaged.confirmation.confirmationId,
        ),
      );

    // Advance clock past TTL (default 5 minutes)
    currentTime += 10 * 60 * 1000;

    const runtime2 = buildRuntimeInstance(db, now, { compactionTurnInterval: 2 });

    await expect(
      runtime2.confirmAction(sessionACtx, expStaged.confirmation.confirmationId),
    ).rejects.toSatisfy(
      (err: unknown) => isTalvyError(err) && err.code === "CONFIRMATION_EXPIRED",
    );

    const expiredRow = await db
      .select()
      .from(talvyConfirmations)
      .where(
        eq(talvyConfirmations.confirmationId, expStaged.confirmation.confirmationId),
      );
    expect(expiredRow[0]?.status).toBe("expired");

    await expect(
      runtime2.confirmAction(sessionACtx, cancelStaged.confirmation.confirmationId),
    ).rejects.toSatisfy(
      (err: unknown) => isTalvyError(err) && err.code === "CONFIRMATION_INVALID",
    );

    // Record 2 turns on runtime1 to trigger compaction on runtime2
    await runtime1.ledger.recordTurn({
      key: sessionACtx,
      userMessage: "Turn 1",
      assistantText: "Ack 1",
    });
    await runtime1.ledger.recordTurn({
      key: sessionACtx,
      userMessage: "Turn 2",
      assistantText: "Ack 2",
    });

    const compactedPrompt = await runtime2.ledger.buildPrompt({
      key: sessionACtx,
      systemPrompt: "System prompt",
      userMessage: "Turn 3",
    });
    expect(compactedPrompt.compacted).toBe(true);
    expect(compactedPrompt.epoch).toBe(1);
    expect(compactedPrompt.messages[1]?.content).toContain(
      '<talvy_session_ledger untrusted="true">',
    );

    // A third completely fresh instance reads the persisted milestone without re-compacting
    const runtime3 = buildRuntimeInstance(db, now, { compactionTurnInterval: 2 });
    const nextPrompt = await runtime3.ledger.buildPrompt({
      key: sessionACtx,
      systemPrompt: "System prompt",
      userMessage: "Turn 3 again",
    });
    expect(nextPrompt.compacted).toBe(false);
    expect(nextPrompt.epoch).toBe(1);
    expect(nextPrompt.messages[1]?.content).toContain(
      '<talvy_session_ledger untrusted="true">',
    );
  });

  it("allows only one winner when two concurrent confirmAction calls race", async () => {
    const { db } = await createSharedDb();
    const runtime = buildRuntimeInstance(db, () => Date.now());

    const staged = await runtime.executeAction(
      sessionACtx,
      "orders",
      "cancelOrders",
      { ids: [101], params: { reason: "Concurrent race check" } },
      { actor: "agent" },
    );
    if (staged.status !== "awaiting_human_confirmation") {
      throw new Error("Expected staged confirmation");
    }

    const confirmationId = staged.confirmation.confirmationId;
    const outcomes = await Promise.allSettled([
      runtime.confirmAction(sessionACtx, confirmationId),
      runtime.confirmAction(sessionACtx, confirmationId),
    ]);

    const fulfilled = outcomes.filter((o) => o.status === "fulfilled");
    const rejected = outcomes.filter((o) => o.status === "rejected");

    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    if (rejected[0]?.status === "rejected") {
      const reason = rejected[0].reason;
      const code = isTalvyError(reason) ? reason.code : String(reason);
      expect(["CONFIRMATION_CONSUMED", "CONFIRMATION_INVALID"]).toContain(code);
    }

    const mutations = await runtime.store.listLedgerEntries(sessionACtx, {
      kind: "mutation",
    });
    expect(mutations).toHaveLength(1);
  });

  it("prunes idle sessions whose refs and confirmations expire at the exact cutoff boundary", async () => {
    const { db } = await createSharedDb();
    let currentTime = 1_700_000_000_000;
    const store = createDrizzleSessionStore(db, { now: () => currentTime });

    await store.getOrCreateSession(sessionACtx);
    await store.updateSession(sessionACtx, { currentTurn: 5 });
    const ref = await store.saveRef(sessionACtx, {
      entity: "orders",
      ids: [101],
      query: {},
      createdTurn: 5,
      ttlMs: 1_000,
    });
    const conf = await store.createConfirmation(sessionACtx, {
      entity: "orders",
      action: "cancelOrders",
      ids: [101],
      params: { reason: "boundary" },
      payloadHash: "hash",
      summary: "Cancel 101",
      ttlMs: 1_000,
    });

    // Advance exactly to the expiry boundary: expiresAt === cutoff, updatedAt < cutoff.
    currentTime += 1_000;
    await store.pruneExpired({ olderThanMs: 0 });

    expect(await store.getRef(sessionACtx, ref.refId)).toBeNull();
    expect(await store.getConfirmation(sessionACtx, conf.confirmationId)).toBeNull();
    // Session was pruned rather than kept alive by the scrubbed ref tombstone at expiresAt === cutoff.
    expect((await store.getOrCreateSession(sessionACtx)).currentTurn).toBe(0);
    // Ref sequence is still preserved so r1 is never recycled.
    const nextRef = await store.saveRef(sessionACtx, {
      entity: "orders",
      ids: [102],
      query: {},
      createdTurn: 0,
      ttlMs: 1_000,
    });
    expect(nextRef.refId).toBe("r2");
  });

  it("rejects mismatched Drizzle dialect instances across SQLite, PostgreSQL, and MySQL", async () => {
    const { db: sqliteDb } = await createSharedDb();
    const pglite = new PGlite();
    const pgDb = drizzlePg(pglite);
    const { db: mysqlDb } = createMockMysqlDb(() => []);
    const asSessionDb = (instance: unknown) =>
      instance as Parameters<typeof createDrizzleSessionStore>[0];
    const expectMismatch = (
      instance: unknown,
      dialect: NonNullable<DrizzleSessionStoreOptions["dialect"]>,
      pattern: RegExp,
    ) => {
      expect(() => createDrizzleSessionStore(asSessionDb(instance), { dialect })).toThrowError(
        expect.objectContaining({
          code: "INVALID_INPUT",
          message: expect.stringMatching(pattern),
        }),
      );
    };

    try {
      expectMismatch(sqliteDb, "postgresql", /PostgreSQL session store requires/);
      expectMismatch(sqliteDb, "mysql", /MySQL session store requires/);
      // Both PgDatabase and MySqlDatabase expose `.execute()`; guards must distinguish them.
      expectMismatch(pgDb, "mysql", /MySQL session store requires/);
      expectMismatch(pgDb, "sqlite", /SQLite session store requires/);
      expectMismatch(mysqlDb, "postgresql", /PostgreSQL session store requires/);
      expectMismatch(mysqlDb, "sqlite", /SQLite session store requires/);
    } finally {
      await pglite.close();
    }
  });
});
