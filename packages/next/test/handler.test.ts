import { createClient, type Client } from "@libsql/client";
import {
  TALVY_SOURCE_HEADER,
  TALVY_WEBMCP_SOURCE,
  talvyActionResponseSchema,
  talvyErrorEnvelopeSchema,
  talvyQueryResponseSchema,
  talvyStateResponseSchema,
} from "@talvy/client/protocol";
import { createTalvyRuntime, defineAction, type TalvyContext } from "@talvy/core";
import {
  createDrizzleSessionStore,
  drizzleEntity,
  ensureTalvySessionStoreSchema,
  type DrizzleSqliteDb,
} from "@talvy/drizzle";
import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/libsql";
import { integer, sqliteTable, text } from "drizzle-orm/sqlite-core";
import { NextRequest } from "next/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { createNextTalvyClient } from "../src/client.js";
import {
  createTalvyHandler,
  toErrorResponse,
  validateOrigin,
  type TalvyNextHandler,
  type TalvyNextRouteContext,
} from "../src/index.js";

const invoicesTable = sqliteTable("invoices", {
  id: integer("id").primaryKey(),
  tenantId: text("tenant_id").notNull(),
  customerName: text("customer_name").notNull(),
  status: text("status").notNull(),
  amountCents: integer("amount_cents").notNull(),
  internalCostCents: integer("internal_cost_cents").notNull(),
});

const invoiceSchema = z.object({
  id: z.number().int(),
  tenantId: z.string(),
  customerName: z.string(),
  status: z.enum(["open", "flagged", "voided"]),
  amountCents: z.number().int(),
  internalCostCents: z.number().int(),
});

const acmeAliceCtx: TalvyContext = {
  tenantId: "tenant_acme",
  userId: "user_alice",
  sessionId: "sess_alice_1",
  roles: ["operator"],
};

const acmeBobCtx: TalvyContext = {
  tenantId: "tenant_acme",
  userId: "user_bob",
  sessionId: "sess_bob_1",
  roles: ["operator"],
};

const openClients: Client[] = [];

afterEach(() => {
  while (openClients.length > 0) {
    openClients.pop()?.close();
  }
});

function routeCtx(...segments: string[]): TalvyNextRouteContext {
  return { params: Promise.resolve({ talvy: segments }) };
}

function makePostRequest(
  segment: string,
  body: unknown,
  headers?: Record<string, string>,
  baseUrl = "http://localhost:3000",
): NextRequest {
  return new NextRequest(`${baseUrl}/api/talvy/${segment}`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...headers,
    },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
}

function makeGetRequest(
  segment: string,
  headers?: Record<string, string>,
  baseUrl = "http://localhost:3000",
): NextRequest {
  return new NextRequest(`${baseUrl}/api/talvy/${segment}`, {
    method: "GET",
    ...(headers !== undefined ? { headers } : {}),
  });
}

async function createFixture(options?: {
  readonly getContext?: (req: NextRequest) => TalvyContext | null;
  readonly allowedOrigins?: readonly string[];
  readonly requireOrigin?: boolean;
  readonly includeAfterActionCard?: boolean;
}) {
  const client = createClient({ url: ":memory:" });
  openClients.push(client);

  await client.execute(`
    CREATE TABLE invoices (
      id INTEGER PRIMARY KEY,
      tenant_id TEXT NOT NULL,
      customer_name TEXT NOT NULL,
      status TEXT NOT NULL,
      amount_cents INTEGER NOT NULL,
      internal_cost_cents INTEGER NOT NULL
    )
  `);

  await ensureTalvySessionStoreSchema(client);

  const db: DrizzleSqliteDb = drizzle(client);

  await db.insert(invoicesTable).values([
    {
      id: 1,
      tenantId: "tenant_acme",
      customerName: "Northwind Co",
      status: "open",
      amountCents: 12000,
      internalCostCents: 4500,
    },
    {
      id: 2,
      tenantId: "tenant_acme",
      customerName: "Contoso Ltd",
      status: "open",
      amountCents: 8500,
      internalCostCents: 3100,
    },
    {
      id: 3,
      tenantId: "tenant_globex",
      customerName: "Globex Corp",
      status: "open",
      amountCents: 99000,
      internalCostCents: 20000,
    },
  ]);

  let currentTime = 1_700_000_000_000;
  const store = createDrizzleSessionStore(db, { now: () => currentTime });

  const invoices = drizzleEntity({
    name: "invoices",
    db,
    table: invoicesTable,
    schema: invoiceSchema,
    expose: ["id", "customerName", "status", "amountCents"],
    filters: {
      status: ["eq"],
    },
    scope: (ctx, t) => eq(t.tenantId, ctx.tenantId),
    actions: {
      flagInvoices: defineAction({
        risk: "reversible",
        params: { note: z.string().min(1) },
        authorize: ({ ctx }) => ctx.roles.includes("operator"),
        execute: async ({ ids, params, tx }) => {
          for (const id of ids) {
            if (typeof id === "number") {
              await tx
                .update(invoicesTable)
                .set({ status: "flagged" })
                .where(eq(invoicesTable.id, id));
            }
          }
          return { flaggedIds: ids, note: params.note };
        },
      }),
      voidInvoices: defineAction({
        risk: "irreversible",
        params: { reason: z.string().min(1) },
        authorize: ({ ctx }) => ctx.roles.includes("operator"),
        summarize: ({ rows, params }) =>
          `Void ${rows.length} invoice(s): ${params.reason}`,
        execute: async ({ ids, params, tx }) => {
          for (const id of ids) {
            if (typeof id === "number") {
              await tx
                .update(invoicesTable)
                .set({ status: "voided" })
                .where(eq(invoicesTable.id, id));
            }
          }
          return { voidedIds: ids, reason: params.reason };
        },
      }),
    },
  });

  const runtime = createTalvyRuntime({
    entities: [invoices],
    store,
    now: () => currentTime,
  });

  const handler = createTalvyHandler({
    runtime,
    getContext: options?.getContext ?? (() => acmeAliceCtx),
    ...(options?.allowedOrigins !== undefined
      ? { allowedOrigins: options.allowedOrigins }
      : {}),
    ...(options?.requireOrigin !== undefined
      ? { requireOrigin: options.requireOrigin }
      : {}),
    getLiveState: async (ctx) => {
      const rows = await db
        .select()
        .from(invoicesTable)
        .where(eq(invoicesTable.tenantId, ctx.tenantId));
      return {
        tenantId: ctx.tenantId,
        openCount: rows.filter((row) => row.status === "open").length,
        totalCount: rows.length,
      };
    },
    ...(options?.includeAfterActionCard === true
      ? {
          afterActionCard: async (ctx, entity) => {
            const refreshed = await runtime.query(ctx, entity, undefined, {
              actor: "human",
              recordUiEvent: false,
            });
            return refreshed.card;
          },
        }
      : {}),
  });

  return {
    db,
    store,
    runtime,
    handler,
    advanceTime: (ms: number) => {
      currentTime += ms;
    },
  };
}

/** A `fetch` that calls the handler directly, so a client runs against it without a server. */
function fetchInto(handler: TalvyNextHandler): typeof globalThis.fetch {
  return async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : input, "http://localhost:3000");
    const segment = url.pathname.replace(/^\/api\/talvy\//, "");
    const method = (init?.method ?? "GET").toUpperCase();
    const request = new NextRequest(url, {
      method,
      ...(init?.headers !== undefined ? { headers: init.headers } : {}),
      ...(typeof init?.body === "string" ? { body: init.body } : {}),
    });
    return method === "GET"
      ? handler.GET(request, routeCtx(segment))
      : handler.POST(request, routeCtx(segment));
  };
}

describe("@talvy/next handler", () => {
  it("returns 401 UNAUTHORIZED when getContext returns null", async () => {
    const { handler } = await createFixture({ getContext: () => null });

    const queryRes = await handler.POST(
      makePostRequest("query", { entity: "invoices" }),
      routeCtx("query"),
    );
    expect(queryRes.status).toBe(401);
    const queryErr = talvyErrorEnvelopeSchema.parse(await queryRes.json());
    expect(queryErr.error.code).toBe("UNAUTHORIZED");

    const stateRes = await handler.GET(makeGetRequest("state"), routeCtx("state"));
    expect(stateRes.status).toBe(401);
    const stateErr = talvyErrorEnvelopeSchema.parse(await stateRes.json());
    expect(stateErr.error.code).toBe("UNAUTHORIZED");
  });

  it("returns 403 FORBIDDEN when POST arrives with a foreign Origin header", async () => {
    const { handler } = await createFixture();

    const foreignRes = await handler.POST(
      makePostRequest(
        "query",
        { entity: "invoices" },
        { origin: "https://evil.example" },
      ),
      routeCtx("query"),
    );
    expect(foreignRes.status).toBe(403);
    const errBody = talvyErrorEnvelopeSchema.parse(await foreignRes.json());
    expect(errBody.error.code).toBe("FORBIDDEN");

    const sameOriginRes = await handler.POST(
      makePostRequest(
        "query",
        { entity: "invoices" },
        { origin: "http://localhost:3000" },
      ),
      routeCtx("query"),
    );
    expect(sameOriginRes.status).toBe(200);
  });

  it("supports explicit allowedOrigins and requireOrigin in validateOrigin", async () => {
    const reqAllowed = makePostRequest(
      "query",
      { entity: "invoices" },
      { origin: "https://app.talvy.dev" },
    );
    expect(validateOrigin(reqAllowed, ["https://app.talvy.dev"])).toBe(true);

    const reqForeign = makePostRequest(
      "query",
      { entity: "invoices" },
      { origin: "https://evil.example" },
    );
    expect(validateOrigin(reqForeign, ["https://app.talvy.dev"])).toBe(false);

    const reqNoOrigin = makePostRequest("query", { entity: "invoices" });
    expect(validateOrigin(reqNoOrigin)).toBe(true);
    expect(validateOrigin(reqNoOrigin, undefined, { requireOrigin: true })).toBe(false);

    const reqNullOrigin = makePostRequest(
      "query",
      { entity: "invoices" },
      { origin: "null" },
    );
    expect(validateOrigin(reqNullOrigin)).toBe(false);
  });

  it("rejects forged tenantId/userId in JSON body with 400 INVALID_INPUT and never overrides server ctx", async () => {
    const { handler } = await createFixture();

    const forgedQueryRes = await handler.POST(
      makePostRequest("query", {
        entity: "invoices",
        tenantId: "tenant_globex",
        userId: "user_admin",
      }),
      routeCtx("query"),
    );
    expect(forgedQueryRes.status).toBe(400);
    const forgedErr = talvyErrorEnvelopeSchema.parse(await forgedQueryRes.json());
    expect(forgedErr.error.code).toBe("INVALID_INPUT");

    const forgedActionRes = await handler.POST(
      makePostRequest("action", {
        entity: "invoices",
        action: "flagInvoices",
        ids: [3],
        params: { note: "hijack" },
        tenantId: "tenant_globex",
      }),
      routeCtx("action"),
    );
    expect(forgedActionRes.status).toBe(400);

    // Valid request attempting to target another tenant's row ID is blocked by server ctx scope.
    const crossTenantActionRes = await handler.POST(
      makePostRequest("action", {
        entity: "invoices",
        action: "flagInvoices",
        ids: [3],
        params: { note: "cross-tenant" },
      }),
      routeCtx("action"),
    );
    expect(crossTenantActionRes.status).toBe(404);
    const crossTenantErr = talvyErrorEnvelopeSchema.parse(
      await crossTenantActionRes.json(),
    );
    expect(crossTenantErr.error.code).toBe("NOT_FOUND");
  });

  it("handles POST /query, validates response schema, excludes unexposed columns, and writes a query UI event", async () => {
    const { handler, store } = await createFixture();

    const res = await handler.POST(
      makePostRequest("query", { entity: "invoices", params: { status: "open" } }),
      routeCtx("query"),
    );
    expect(res.status).toBe(200);

    const parsed = talvyQueryResponseSchema.parse(await res.json());
    expect(parsed.card.entity).toBe("invoices");
    expect(parsed.card.count).toBe(2);
    expect(parsed.card.ids).toEqual([1, 2]);
    expect(parsed.sqlQueries).toBeGreaterThanOrEqual(1);
    expect(parsed.state).toEqual({
      tenantId: "tenant_acme",
      openCount: 2,
      totalCount: 2,
    });

    for (const row of parsed.card.rows) {
      expect(row).not.toHaveProperty("internalCostCents");
      expect(row).not.toHaveProperty("tenantId");
      expect(row).toHaveProperty("customerName");
    }

    const uiEvents = await store.listRecentUiEvents(acmeAliceCtx, 10);
    expect(uiEvents).toHaveLength(1);
    expect(uiEvents[0]?.eventType).toBe("query");
    expect(uiEvents[0]?.entity).toBe("invoices");
  });

  it("handles reversible actions, irreversible confirmation staging, atomic confirm, replay 409, and cross-user 404", async () => {
    let activeCtx: TalvyContext = acmeAliceCtx;
    const { handler, db, store } = await createFixture({
      getContext: () => activeCtx,
      includeAfterActionCard: true,
    });

    // Reversible action executes immediately, updates SQLite, and writes an "action" UI event.
    const flagRes = await handler.POST(
      makePostRequest("action", {
        entity: "invoices",
        action: "flagInvoices",
        ids: [1],
        params: { note: "review pricing" },
      }),
      routeCtx("action"),
    );
    expect(flagRes.status).toBe(200);
    const flagBody = talvyActionResponseSchema.parse(await flagRes.json());
    expect(flagBody.result.status).toBe("executed");
    expect(flagBody.card?.entity).toBe("invoices");
    expect(flagBody.state).toEqual({
      tenantId: "tenant_acme",
      openCount: 1,
      totalCount: 2,
    });

    const [row1AfterFlag] = await db
      .select()
      .from(invoicesTable)
      .where(eq(invoicesTable.id, 1));
    expect(row1AfterFlag?.status).toBe("flagged");

    const uiEventsAfterAction = await store.listRecentUiEvents(acmeAliceCtx, 10);
    expect(uiEventsAfterAction.some((ev) => ev.eventType === "action")).toBe(true);

    // Irreversible action stages a confirmation and does not mutate SQLite yet.
    const stageRes = await handler.POST(
      makePostRequest("action", {
        entity: "invoices",
        action: "voidInvoices",
        ids: [2],
        params: { reason: "duplicate billing" },
      }),
      routeCtx("action"),
    );
    expect(stageRes.status).toBe(200);
    const stageBody = talvyActionResponseSchema.parse(await stageRes.json());
    expect(stageBody.result.status).toBe("awaiting_human_confirmation");
    if (stageBody.result.status !== "awaiting_human_confirmation") {
      throw new Error("Expected awaiting_human_confirmation");
    }
    const confirmationId = stageBody.result.confirmation.confirmationId;

    const [row2BeforeConfirm] = await db
      .select()
      .from(invoicesTable)
      .where(eq(invoicesTable.id, 2));
    expect(row2BeforeConfirm?.status).toBe("open");

    // Cross-user confirmation attempt is rejected with 404 NOT_FOUND.
    activeCtx = acmeBobCtx;
    const crossUserConfirmRes = await handler.POST(
      makePostRequest("confirm", { confirmationId }),
      routeCtx("confirm"),
    );
    expect(crossUserConfirmRes.status).toBe(404);
    const crossUserErr = talvyErrorEnvelopeSchema.parse(
      await crossUserConfirmRes.json(),
    );
    expect(crossUserErr.error.code).toBe("NOT_FOUND");

    // Original user confirms atomically.
    activeCtx = acmeAliceCtx;
    const confirmRes = await handler.POST(
      makePostRequest("confirm", { confirmationId }),
      routeCtx("confirm"),
    );
    expect(confirmRes.status).toBe(200);
    const confirmBody = talvyActionResponseSchema.parse(await confirmRes.json());
    expect(confirmBody.result.status).toBe("executed");
    expect(confirmBody.card?.entity).toBe("invoices");
    expect(confirmBody.state).toEqual({
      tenantId: "tenant_acme",
      openCount: 0,
      totalCount: 2,
    });

    const [row2AfterConfirm] = await db
      .select()
      .from(invoicesTable)
      .where(eq(invoicesTable.id, 2));
    expect(row2AfterConfirm?.status).toBe("voided");

    // Replay of the same confirmation is rejected with 409 CONFIRMATION_CONSUMED.
    const replayRes = await handler.POST(
      makePostRequest("confirm", { confirmationId }),
      routeCtx("confirm"),
    );
    expect(replayRes.status).toBe(409);
    const replayErr = talvyErrorEnvelopeSchema.parse(await replayRes.json());
    expect(replayErr.error.code).toBe("CONFIRMATION_CONSUMED");
  });

  it("handles GET /state and returns live state and ledger snapshot", async () => {
    const { handler } = await createFixture();

    await handler.POST(
      makePostRequest("query", { entity: "invoices" }),
      routeCtx("query"),
    );

    const stateRes = await handler.GET(makeGetRequest("state"), routeCtx("state"));
    expect(stateRes.status).toBe(200);
    const stateBody = talvyStateResponseSchema.parse(await stateRes.json());
    expect(stateBody.state).toEqual({
      tenantId: "tenant_acme",
      openCount: 2,
      totalCount: 2,
    });
    expect(stateBody.ledger).toBeDefined();
    expect(stateBody.ledger).not.toBeNull();
    expect(stateBody.ledger?.epoch).toBe(0);
    expect(Array.isArray(stateBody.ledger?.recentSelections)).toBe(true);
    expect(Array.isArray(stateBody.ledger?.recentUiEvents)).toBe(true);
  });

  it("returns 404 for unknown routes and 400 for invalid JSON", async () => {
    const { handler } = await createFixture();

    const unknownPost = await handler.POST(
      makePostRequest("unknown", {}),
      routeCtx("unknown"),
    );
    expect(unknownPost.status).toBe(404);
    expect(talvyErrorEnvelopeSchema.parse(await unknownPost.json()).error.code).toBe(
      "NOT_FOUND",
    );

    const postToState = await handler.POST(
      makePostRequest("state", {}),
      routeCtx("state"),
    );
    expect(postToState.status).toBe(404);

    const unknownGet = await handler.GET(
      makeGetRequest("query"),
      routeCtx("query"),
    );
    expect(unknownGet.status).toBe(404);

    const invalidJson = await handler.POST(
      makePostRequest("query", "{not-valid-json"),
      routeCtx("query"),
    );
    expect(invalidJson.status).toBe(400);
    expect(talvyErrorEnvelopeSchema.parse(await invalidJson.json()).error.code).toBe(
      "INVALID_INPUT",
    );
  });

  it("masks unexpected internal errors in toErrorResponse and prints them on the server", async () => {
    const print = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const cause = new Error("postgres://secret:password@db/prod");
    const res = toErrorResponse(cause);
    expect(print).toHaveBeenCalledExactlyOnceWith(cause);
    print.mockRestore();
    expect(res.status).toBe(500);
    const payload = talvyErrorEnvelopeSchema.parse(await res.json());
    expect(payload.error.code).toBe("INTERNAL_ERROR");
    expect(payload.error.message).toBe("Internal server error");
    expect(payload.error.message).not.toContain("secret");
  });

  it("wires createNextTalvyClient to the Next handler and calls onMutation after an action, not after staging it", async () => {
    const { handler } = await createFixture();
    const onMutation = vi.fn();

    const client = createNextTalvyClient({
      fetch: fetchInto(handler),
      onMutation,
    });

    const queried = await client.query("invoices");
    expect(queried.card.count).toBe(2);
    expect(onMutation).toHaveBeenCalledTimes(0);

    // Reversible action executes -> triggers onMutation.
    const acted = await client.act({
      entity: "invoices",
      action: "flagInvoices",
      ids: [1],
      params: { note: "flagged from client" },
    });
    expect(acted.result.status).toBe("executed");
    expect(onMutation).toHaveBeenCalledTimes(1);

    // Irreversible action stages confirmation -> does NOT trigger onMutation yet.
    const staged = await client.act({
      entity: "invoices",
      action: "voidInvoices",
      ids: [2],
      params: { reason: "cancelled by customer" },
    });
    expect(staged.result.status).toBe("awaiting_human_confirmation");
    expect(onMutation).toHaveBeenCalledTimes(1);

    if (staged.result.status !== "awaiting_human_confirmation") {
      throw new Error("Expected awaiting_human_confirmation");
    }

    // Confirming executes the mutation -> triggers onMutation.
    const confirmed = await client.confirm(staged.result.confirmation.confirmationId);
    expect(confirmed.result.status).toBe("executed");
    expect(onMutation).toHaveBeenCalledTimes(2);
  });

  it("calls onMutation when nobody knows whether the action ran, because it may have", async () => {
    const onMutation = vi.fn();
    const client = createNextTalvyClient({
      onMutation,
      fetch: async () =>
        Response.json({
          result: {
            status: "outcome_unknown",
            done: false,
            receiptId: "rcpt_1",
            entity: "invoices",
            action: "voidInvoices",
            ids: [2],
            reason: "The billing service timed out",
          },
        }),
    });

    await client.confirm("conf_1");
    expect(onMutation).toHaveBeenCalledTimes(1);
  });
});

describe("/ui-state", () => {
  const post = async (handler: TalvyNextHandler, body: unknown, headers: Record<string, string> = {}) => {
    const response = await handler.POST(makePostRequest("ui-state", body, headers), routeCtx("ui-state"));
    return { status: response.status, body: (await response.json()) as unknown };
  };
  const get = async (handler: TalvyNextHandler) => {
    const response = await handler.GET(makeGetRequest("ui-state"), routeCtx("ui-state"));
    return { status: response.status, body: (await response.json()) as unknown };
  };

  it("stores, returns and deletes values for the session of the request", async () => {
    let activeCtx: TalvyContext = acmeAliceCtx;
    const { handler } = await createFixture({ getContext: () => activeCtx });

    expect(await get(handler)).toEqual({ status: 200, body: { uiState: {} } });
    expect(await post(handler, { key: "selected", value: [1, 2] })).toEqual({
      status: 200,
      body: { uiState: { selected: [1, 2] } },
    });
    expect(await post(handler, { key: "tab", value: null })).toMatchObject({
      body: { uiState: { selected: [1, 2], tab: null } },
    });

    activeCtx = acmeBobCtx;
    expect(await get(handler)).toEqual({ status: 200, body: { uiState: {} } });

    activeCtx = acmeAliceCtx;
    expect(await post(handler, { key: "tab" })).toEqual({ status: 200, body: { uiState: { selected: [1, 2] } } });
    expect(await get(handler)).toEqual({ status: 200, body: { uiState: { selected: [1, 2] } } });
  });

  it("requires a session and a trusted origin", async () => {
    const anonymous = await createFixture({ getContext: () => null });
    expect((await get(anonymous.handler)).status).toBe(401);
    expect((await post(anonymous.handler, { key: "selected", value: [1] })).status).toBe(401);

    const { handler, store } = await createFixture();
    const foreign = await post(handler, { key: "selected", value: [1] }, { origin: "https://evil.example" });
    expect(foreign).toMatchObject({ status: 403, body: { error: { code: "FORBIDDEN" } } });
    expect(await store.getUiState(acmeAliceCtx)).toEqual({});
  });

  it("rejects bad keys, oversized values and forged session fields, and says why", async () => {
    const { handler, store } = await createFixture();
    expect(await post(handler, { key: "1abc", value: 1 })).toMatchObject({
      status: 400,
      body: { error: { code: "INVALID_INPUT", hint: expect.stringContaining("start with a letter") } },
    });
    expect(await post(handler, { key: "big", value: "a".repeat(5000) })).toMatchObject({
      status: 400,
      body: { error: { message: expect.stringContaining("4096") } },
    });
    for (const body of [{ value: 1 }, { key: "selected", value: 1, tenantId: "tenant_globex" }, []]) {
      expect((await post(handler, body)).status).toBe(400);
    }
    expect(await store.getUiState(acmeAliceCtx)).toEqual({});
  });

  it("shows the state in GET /state and in the next prompt, without recording a turn", async () => {
    const { handler, runtime } = await createFixture();
    const client = createNextTalvyClient({ fetch: fetchInto(handler) });
    await client.setUiState("invoices.selected", [1, 2]);

    const { ledger } = await client.getState();
    expect(ledger).toMatchObject({ uiState: { "invoices.selected": [1, 2] }, upToTurn: 0, recentUiEvents: [] });
    expect(client.getSnapshot().telemetry).toMatchObject({ llmInferences: 0, zeroInferenceActions: 1 });

    const { renderedUserMessage } = await runtime.ledger.buildPrompt({
      key: acmeAliceCtx,
      systemPrompt: "Static",
      userMessage: "Void these",
    });
    expect(renderedUserMessage).toContain('{"invoices.selected":[1,2]}');
  });
});

describe("createNextTalvyClient request options", () => {
  it("forwards WebMCP headers so agents can stage a write but only the human request confirms it", async () => {
    const { handler, store } = await createFixture();
    const seenSources: (string | null)[] = [];
    const intoHandler = fetchInto(handler);
    const client = createNextTalvyClient({
      fetch: (input, init) => {
        seenSources.push(new Headers(init?.headers).get(TALVY_SOURCE_HEADER));
        return intoHandler(input, init);
      },
    });
    const asAgent = { headers: { [TALVY_SOURCE_HEADER]: TALVY_WEBMCP_SOURCE } };

    await client.act(
      { entity: "invoices", action: "flagInvoices", ids: [1], params: { note: "from WebMCP" } },
      asAgent,
    );
    const [mutation] = await store.listLedgerEntries(acmeAliceCtx, { kind: "mutation" });
    expect(mutation?.payload).toMatchObject({ actor: "agent" });

    const staged = await client.act(
      { entity: "invoices", action: "voidInvoices", ids: [2], params: { reason: "duplicate" } },
      asAgent,
    );
    if (staged.result.status !== "awaiting_human_confirmation") {
      throw new Error("Expected awaiting_human_confirmation");
    }
    const { confirmationId } = staged.result.confirmation;
    await expect(client.confirm({ confirmationId }, asAgent)).rejects.toMatchObject({ code: "FORBIDDEN" });
    expect(seenSources).toEqual([TALVY_WEBMCP_SOURCE, TALVY_WEBMCP_SOURCE, TALVY_WEBMCP_SOURCE]);
    const approved = await client.confirm({ confirmationId });
    expect(approved.result.status).toBe("executed");
    expect(seenSources.at(-1)).toBeNull();
  });
});
