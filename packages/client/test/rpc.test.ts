import {
  TalvyError,
  isTalvyError,
  type CardDescriptor,
  type PendingConfirmationView,
  type TalvyTelemetry,
} from "@talvy/core/client";
import { describe, expect, it, vi } from "vitest";
import {
  TALVY_ROUTES,
  TalvyCardElement,
  createCardController,
  createTalvyClient,
  defineTalvyCardElement,
} from "../src/index.js";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function makeInvoiceCard(
  overrides: Partial<CardDescriptor> = {},
): CardDescriptor {
  return {
    kind: "talvy_card",
    entity: "invoices",
    query: { status: "pending" },
    rows: [
      { id: "inv-1", vendor: "Acme", amount: 250, status: "pending" },
      { id: "inv-2", vendor: "Globex", amount: 500, status: "pending" },
    ],
    ids: ["inv-1", "inv-2"],
    total: 750,
    aggregate: { kind: "sum", field: "amount" },
    count: 2,
    ref: "ref-inv-1",
    ...overrides,
  };
}

describe("SSR safety in Node environment", () => {
  it("does not throw when imported without DOM globals", () => {
    expect(TalvyCardElement).toBeUndefined();
    expect(defineTalvyCardElement()).toBeUndefined();
  });
});

describe("createTalvyClient", () => {
  it("counts late requests without overwriting newer live state", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>();
    const client = createTalvyClient({ fetch });
    let finish = (_response: Response) => {};
    fetch.mockReturnValueOnce(new Promise((resolve) => { finish = resolve; }));
    const first = client.query("invoices");
    fetch.mockResolvedValueOnce(jsonResponse({ state: { count: 2 }, ledger: {} }));
    await client.getState();
    finish(jsonResponse({ card: makeInvoiceCard(), sqlQueries: 3, state: { count: 1 } }));
    expect((await first).state).toEqual({ count: 1 });
    expect(client.getSnapshot().telemetry.sqlQueries).toBe(3);
    expect(client.getSnapshot().liveState).toEqual({ count: 2 });

    fetch.mockResolvedValueOnce(jsonResponse({ state: { count: 2 }, ledger: {} }));
    const pending = client.getState();
    client.setLiveState(null);
    await pending;
    expect(client.getSnapshot().liveState).toBeNull();
  });

  it("executes query, act, confirm, and getState while updating telemetry and liveState", async () => {
    const fetchMock = vi.fn<typeof globalThis.fetch>();
    const onTelemetry = vi.fn<(telemetry: TalvyTelemetry) => void>();

    const initialCard = makeInvoiceCard();
    const updatedCard = makeInvoiceCard({
      query: { status: "approved" },
      rows: [{ id: "inv-1", vendor: "Acme", amount: 250, status: "approved" }],
      ids: ["inv-1"],
      total: 250,
      count: 1,
    });

    const confirmation: PendingConfirmationView = {
      confirmationId: "conf-1",
      entity: "invoices",
      action: "approve",
      summary: "Approve 2 invoices totaling 750",
      ids: ["inv-1", "inv-2"],
      total: 750,
      expiresAt: "2026-12-22T01:00:00.000Z",
    };

    const queryPayload = {
      card: initialCard,
      sqlQueries: 2,
      state: { pendingCount: 2 },
    };

    const actPayload = {
      result: {
        status: "awaiting_human_confirmation",
        done: false,
        confirmation,
      },
      sqlQueries: 1,
      state: { pendingCount: 2, pendingConfirmations: 1 },
    };

    const confirmPayload = {
      result: {
        status: "executed",
        done: true,
        receiptId: "rcpt-1",
        entity: "invoices",
        action: "approve",
        ids: ["inv-1", "inv-2"],
        total: 750,
      },
      card: updatedCard,
      sqlQueries: 3,
      state: { pendingCount: 0, approvedCount: 2 },
    };

    fetchMock
      .mockResolvedValueOnce(jsonResponse(queryPayload))
      .mockResolvedValueOnce(jsonResponse(actPayload))
      .mockResolvedValueOnce(jsonResponse(confirmPayload))
      .mockResolvedValueOnce(
        jsonResponse({
          state: { pendingCount: 0, approvedCount: 2 },
          ledger: { receipts: 1 },
        }),
      );

    const client = createTalvyClient({
      endpoint: "/api/talvy/",
      fetch: fetchMock,
      headers: { "X-Tenant": "acme" },
      onTelemetry,
    });

    expect(client.endpoint).toBe("/api/talvy");

    const serverSnap = client.getServerSnapshot();
    const snap0 = client.getSnapshot();
    expect(snap0).toBe(serverSnap);
    expect(snap0.telemetry).toEqual({
      llmInferences: 0,
      llmTokens: 0,
      zeroInferenceActions: 0,
      sqlQueries: 0,
      lastEventAt: null,
    });

    const listener = vi.fn();
    const unsubscribe = client.subscribe(listener);

    const qRes = await client.query("invoices", { status: "pending" });
    expect(qRes.card.entity).toBe("invoices");
    expect(fetchMock).toHaveBeenNthCalledWith(
      1,
      `/api/talvy/${TALVY_ROUTES.query}`,
      expect.objectContaining({
        method: "POST",
        body: JSON.stringify({ entity: "invoices", params: { status: "pending" } }),
      }),
    );

    const snap1 = client.getSnapshot();
    expect(snap1).not.toBe(snap0);
    expect(snap1.telemetry.zeroInferenceActions).toBe(1);
    expect(snap1.telemetry.sqlQueries).toBe(2);
    expect(snap1.telemetry.llmInferences).toBe(0);
    expect(snap1.telemetry.lastEventAt).not.toBeNull();
    expect(snap1.liveState).toEqual({ pendingCount: 2 });

    const aRes = await client.act({
      entity: "invoices",
      action: "approve",
      ids: ["inv-1", "inv-2"],
    });
    expect(aRes.result.status).toBe("awaiting_human_confirmation");
    expect(fetchMock).toHaveBeenNthCalledWith(
      2,
      `/api/talvy/${TALVY_ROUTES.action}`,
      expect.objectContaining({ method: "POST" }),
    );

    const cRes = await client.confirm("conf-1");
    expect(cRes.result.status).toBe("executed");
    expect(fetchMock).toHaveBeenNthCalledWith(
      3,
      `/api/talvy/${TALVY_ROUTES.confirm}`,
      expect.objectContaining({
        method: "POST",
        body: JSON.stringify({ confirmationId: "conf-1" }),
      }),
    );

    const snap3 = client.getSnapshot();
    expect(snap3.telemetry.zeroInferenceActions).toBe(3);
    expect(snap3.telemetry.sqlQueries).toBe(6);
    expect(snap3.telemetry.llmInferences).toBe(0);
    expect(snap3.liveState).toEqual({ pendingCount: 0, approvedCount: 2 });

    const stateRes = await client.getState();
    expect(stateRes.state).toEqual({ pendingCount: 0, approvedCount: 2 });
    expect(stateRes.ledger).toEqual({ receipts: 1 });
    expect(fetchMock).toHaveBeenNthCalledWith(
      4,
      `/api/talvy/${TALVY_ROUTES.state}`,
      expect.objectContaining({ method: "GET" }),
    );

    // getState syncs liveState without counting as a zero-inference user action.
    expect(client.getSnapshot().telemetry.zeroInferenceActions).toBe(3);

    client.recordLlmTurn({ inferences: 1, tokens: 820, sqlQueries: 2 });
    const snapAfterLlm = client.getSnapshot();
    expect(snapAfterLlm.telemetry.llmInferences).toBe(1);
    expect(snapAfterLlm.telemetry.llmTokens).toBe(820);
    expect(snapAfterLlm.telemetry.sqlQueries).toBe(8);
    expect(snapAfterLlm.telemetry.zeroInferenceActions).toBe(3);

    expect(onTelemetry).toHaveBeenCalledTimes(4);
    expect(listener).toHaveBeenCalledTimes(5);
    expect(client.getServerSnapshot()).toBe(serverSnap);

    unsubscribe();
    client.setLiveState({ pendingCount: 9 });
    expect(listener).toHaveBeenCalledTimes(5);
    expect(client.getSnapshot().liveState).toEqual({ pendingCount: 9 });
  });

  it("rejects malformed or extra-key responses via strict Zod validation", async () => {
    const fetchMock = vi.fn<typeof globalThis.fetch>().mockResolvedValueOnce(
      jsonResponse({
        card: makeInvoiceCard(),
        sqlQueries: 1,
        unexpectedExtraField: true,
      }),
    );

    const client = createTalvyClient({ fetch: fetchMock });

    await expect(client.query("invoices")).rejects.toSatisfy((error: unknown) => {
      return isTalvyError(error) && error.code === "INTERNAL_ERROR";
    });
  });

  it("throws structured TalvyError on non-2xx HTTP error envelopes", async () => {
    const fetchMock = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(
        jsonResponse(
          {
            error: {
              code: "CONFIRMATION_EXPIRED",
              message: "Confirmation token expired",
            },
          },
          410,
        ),
      )
      .mockResolvedValueOnce(new Response("Bad Gateway", { status: 502 }));

    const client = createTalvyClient({ fetch: fetchMock });

    try {
      await client.confirm("conf-expired");
      expect.fail("Expected client.confirm to throw");
    } catch (error) {
      expect(error).toBeInstanceOf(TalvyError);
      if (isTalvyError(error)) {
        expect(error.code).toBe("CONFIRMATION_EXPIRED");
        expect(error.httpStatus).toBe(410);
        expect(error.message).toBe("Confirmation token expired");
      }
    }

    try {
      await client.query("invoices");
      expect.fail("Expected client.query to throw");
    } catch (error) {
      expect(error).toBeInstanceOf(TalvyError);
      if (isTalvyError(error)) {
        expect(error.code).toBe("INTERNAL_ERROR");
        expect(error.httpStatus).toBe(502);
      }
    }
  });
});

describe("createCardController", () => {
  it("merges patchQuery, strips empty filters, and tracks busy transitions", async () => {
    let resolveFetch!: (value: Response) => void;
    const deferred = new Promise<Response>((resolve) => {
      resolveFetch = resolve;
    });

    const fetchMock = vi.fn<typeof globalThis.fetch>().mockReturnValueOnce(deferred);
    const client = createTalvyClient({ fetch: fetchMock });

    const initialCard = makeInvoiceCard({
      query: { status: "pending", vendor: "Acme", minAmount: 100 },
    });

    const controller = createCardController(client, initialCard);
    const snapshots: boolean[] = [];
    controller.subscribe(() => {
      snapshots.push(controller.getSnapshot().busy);
    });

    const patchPromise = controller.patchQuery({
      vendor: "",
      minAmount: null,
      unused: undefined,
      archived: false,
      offset: 0,
      status: "approved",
    });

    expect(controller.getSnapshot().busy).toBe(true);

    const nextCard = makeInvoiceCard({
      query: { status: "approved", archived: false, offset: 0 },
      rows: [],
      ids: [],
      total: 0,
      count: 0,
    });
    resolveFetch(jsonResponse({ card: nextCard, sqlQueries: 1 }));

    const resultCard = await patchPromise;
    expect(resultCard).toEqual(nextCard);
    expect(controller.getSnapshot().busy).toBe(false);
    expect(controller.getSnapshot().error).toBeNull();
    expect(snapshots).toEqual([true, false]);

    expect(fetchMock).toHaveBeenCalledWith(
      "/api/talvy/query",
      expect.objectContaining({
        body: JSON.stringify({
          entity: "invoices",
          params: { status: "approved", archived: false, offset: 0 },
        }),
      }),
    );
  });

  it.each([
    { name: "a filter change returns to the first page", patch: { status: "paid" }, sent: { status: "paid", limit: 10 } },
    { name: "an order change returns to the first page", patch: { orderBy: "id:desc" }, sent: { status: "open", limit: 10, orderBy: "id:desc" } },
    { name: "an empty patch refreshes the same page", patch: {}, sent: { status: "open", limit: 10, offset: 20 } },
    { name: "an offset moves to another page", patch: { offset: 30 }, sent: { status: "open", limit: 10, offset: 30 } },
    { name: "a filter change can choose its page", patch: { status: "paid", offset: 10 }, sent: { status: "paid", limit: 10, offset: 10 } },
  ])("$name", async ({ patch, sent }) => {
    const card = makeInvoiceCard({
      query: { status: "open", limit: 10, offset: 20 },
      offset: 20,
      totalCount: 57,
      hasMore: true,
    });
    const fetchMock = vi.fn<typeof globalThis.fetch>().mockResolvedValue(jsonResponse({ card, sqlQueries: 2 }));
    const controller = createCardController(createTalvyClient({ fetch: fetchMock }), card);

    const next = await controller.patchQuery(patch);
    expect(next).toMatchObject({ offset: 20, totalCount: 57, hasMore: true });
    const body: unknown = JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body));
    expect(body).toEqual({ entity: "invoices", params: sent });
  });

  it("handles runAction awaiting confirmation, confirmAction clearing it, and error states", async () => {
    const confirmation: PendingConfirmationView = {
      confirmationId: "conf-42",
      entity: "invoices",
      action: "pay",
      summary: "Pay 2 invoices (750)",
      ids: ["inv-1", "inv-2"],
      total: 750,
      expiresAt: "2026-12-22T02:00:00.000Z",
    };

    const fetchMock = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(
        jsonResponse({
          result: {
            status: "awaiting_human_confirmation",
            done: false,
            confirmation,
          },
          sqlQueries: 1,
        }),
      )
      .mockResolvedValueOnce(
        jsonResponse({
          result: {
            status: "executed",
            done: true,
            receiptId: "rcpt-42",
            entity: "invoices",
            action: "pay",
            ids: ["inv-1", "inv-2"],
            total: 750,
          },
          sqlQueries: 2,
        }),
      )
      .mockResolvedValueOnce(
        jsonResponse(
          {
            error: {
              code: "FORBIDDEN",
              message: "Insufficient role permissions",
            },
          },
          403,
        ),
      );

    const client = createTalvyClient({ fetch: fetchMock });
    const controller = createCardController(client, makeInvoiceCard());

    const actResult = await controller.runAction("pay", { ref: "ref-inv-1" });
    expect(actResult.status).toBe("awaiting_human_confirmation");
    expect(controller.getSnapshot().card.pendingConfirmation).toEqual(confirmation);
    expect(controller.getSnapshot().busy).toBe(false);
    expect(controller.getSnapshot().error).toBeNull();

    const confirmResult = await controller.confirmAction("conf-42");
    expect(confirmResult.status).toBe("executed");
    expect(controller.getSnapshot().card.pendingConfirmation).toBeUndefined();
    expect(controller.getSnapshot().busy).toBe(false);

    await expect(controller.runAction("delete", { ids: ["inv-1"] })).rejects.toThrow(
      "Insufficient role permissions",
    );
    expect(controller.getSnapshot().busy).toBe(false);
    expect(controller.getSnapshot().error).toBe("Insufficient role permissions");
  });
});
