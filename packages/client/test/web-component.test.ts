// @vitest-environment jsdom
import {
  cardDescriptorSchema,
  talvyTelemetrySchema,
  type CardDescriptor,
  type PendingConfirmationView,
} from "@talvy/core/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import {
  TalvyCardElement,
  clearTalvyViews,
  createMcpAppTransport,
  createTalvyClient,
  defineTalvyCardElement,
  registerTalvyView,
  type TalvyCardChangeDetail,
  type TalvyCardElementInstance,
  type TalvyTelemetryEventDetail,
} from "../src/index.js";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function makeCard(overrides: Partial<CardDescriptor> = {}): CardDescriptor {
  return {
    kind: "talvy_card",
    entity: "invoices",
    query: { status: "pending" },
    rows: [
      { id: "inv-1", vendor: "Acme", amount: 250 },
      { id: "inv-2", vendor: "Globex", amount: 500 },
    ],
    ids: ["inv-1", "inv-2"],
    total: 750,
    aggregate: { kind: "sum", field: "amount" },
    count: 2,
    ref: "ref-1",
    ...overrides,
  };
}

function createCardElement(): TalvyCardElementInstance {
  defineTalvyCardElement("talvy-card");
  const el = document.createElement("talvy-card");
  if (TalvyCardElement === undefined || !(el instanceof TalvyCardElement)) {
    throw new Error("Expected custom element <talvy-card> to be upgraded");
  }
  return el;
}

const cardChangeDetailSchema = z.strictObject({
  card: cardDescriptorSchema,
});

const telemetryDetailSchema = z.strictObject({
  telemetry: talvyTelemetrySchema,
});

const rpcRequestSchema = z.object({
  id: z.string().min(1),
  method: z.string().min(1),
});

afterEach(() => {
  clearTalvyViews();
  document.body.innerHTML = "";
  vi.restoreAllMocks();
});

describe("<talvy-card> Web Component", () => {
  it("mounts via JSON card attribute and renders built-in card UI", () => {
    const card = makeCard();
    const el = createCardElement();
    el.setAttribute("card", JSON.stringify(card));
    document.body.appendChild(el);

    const shadow = el.shadowRoot;
    expect(shadow).not.toBeNull();
    expect(shadow?.textContent).toContain("invoices");
    expect(shadow?.textContent).toContain("2 items");
    expect(shadow?.textContent).toContain("Total: 750");
    expect(shadow?.textContent).toContain("Acme");
    expect(shadow?.textContent).toContain("Globex");
    expect(el.card).toEqual(card);
  });

  it("leaves the action names of a row out of the built-in table", () => {
    const el = createCardElement();
    el.card = makeCard({
      rows: [
        { id: "inv-1", vendor: "Acme", _actions: ["approve"] },
        { id: "inv-2", vendor: "Globex", _actions: [] },
      ],
    });
    document.body.appendChild(el);

    const headers = [...(el.shadowRoot?.querySelectorAll("th") ?? [])].map((th) => th.textContent);
    expect(headers).toEqual(["id", "vendor"]);
    expect(el.shadowRoot?.textContent).not.toContain("approve");
  });

  it("mounts via JS .card property, invokes custom registerTalvyView renderer, and runs cleanup on disconnect", () => {
    const cleanupSpy = vi.fn();
    const renderSpy = vi.fn((container: HTMLElement | ShadowRoot, props) => {
      const heading = document.createElement("div");
      heading.setAttribute("data-custom-view", "true");
      heading.textContent = `Custom ${props.card.entity}: ${props.card.count}`;
      container.replaceChildren(heading);
      return cleanupSpy;
    });

    const unregister = registerTalvyView("invoices", renderSpy);

    const el = createCardElement();
    el.card = makeCard();
    document.body.appendChild(el);

    expect(renderSpy).toHaveBeenCalledTimes(1);
    const customNode = el.shadowRoot?.querySelector("[data-custom-view]");
    expect(customNode?.textContent).toBe("Custom invoices: 2");
    expect(cleanupSpy).not.toHaveBeenCalled();

    el.remove();
    expect(cleanupSpy).toHaveBeenCalledTimes(1);

    unregister();
  });

  it("clicks built-in Confirm button, calls /api/talvy/confirm at 0 LLM inferences, and dispatches CustomEvents", async () => {
    const confirmation: PendingConfirmationView = {
      confirmationId: "conf-99",
      entity: "invoices",
      action: "approve",
      summary: "Approve 2 invoices totaling 750",
      ids: ["inv-1", "inv-2"],
      total: 750,
      expiresAt: "2026-12-22T03:00:00.000Z",
    };

    const updatedCard = makeCard({
      query: { status: "approved" },
      rows: [{ id: "inv-1", vendor: "Acme", amount: 250 }],
      ids: ["inv-1"],
      total: 250,
      count: 1,
    });

    const fetchMock = vi.fn<typeof globalThis.fetch>().mockResolvedValueOnce(
      jsonResponse({
        result: {
          status: "executed",
          done: true,
          receiptId: "rcpt-99",
          entity: "invoices",
          action: "approve",
          ids: ["inv-1", "inv-2"],
          total: 750,
        },
        card: updatedCard,
        sqlQueries: 2,
      }),
    );

    const client = createTalvyClient({
      endpoint: "/api/talvy",
      fetch: fetchMock,
    });

    const cardChanges: TalvyCardChangeDetail[] = [];
    const telemetryEvents: TalvyTelemetryEventDetail[] = [];

    document.body.addEventListener("talvy-card-change", (event) => {
      if (event instanceof CustomEvent) {
        cardChanges.push(cardChangeDetailSchema.parse(event.detail));
      }
    });
    document.body.addEventListener("talvy-telemetry", (event) => {
      if (event instanceof CustomEvent) {
        telemetryEvents.push(telemetryDetailSchema.parse(event.detail));
      }
    });

    const el = createCardElement();
    el.client = client;
    el.card = makeCard({ pendingConfirmation: confirmation });
    document.body.appendChild(el);

    const confirmBtn = el.shadowRoot?.querySelector<HTMLButtonElement>(
      'button[data-talvy-confirm="conf-99"]',
    );
    expect(confirmBtn).not.toBeNull();
    expect(confirmBtn?.textContent).toBe("Confirm");

    confirmBtn?.click();

    await vi.waitFor(() => {
      expect(cardChanges.length).toBeGreaterThanOrEqual(1);
    });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledWith(
      "/api/talvy/confirm",
      expect.objectContaining({
        method: "POST",
        body: JSON.stringify({ confirmationId: "conf-99" }),
      }),
    );

    expect(el.shadowRoot?.querySelector("[data-talvy-confirmation]")).toBeNull();
    expect(el.card?.count).toBe(1);
    expect(cardChanges[cardChanges.length - 1]?.card).toEqual(updatedCard);

    expect(telemetryEvents.length).toBe(1);
    expect(telemetryEvents[0]?.telemetry.llmInferences).toBe(0);
    expect(telemetryEvents[0]?.telemetry.zeroInferenceActions).toBe(1);
    expect(telemetryEvents[0]?.telemetry.sqlQueries).toBe(2);
  });
});

describe("createMcpAppTransport", () => {
  it("correlates JSON-RPC postMessage calls and validates responses with Zod", async () => {
    const posted: Array<{ message: unknown; origin: string }> = [];
    const frame = document.body.appendChild(document.createElement("iframe"));
    const host = frame.contentWindow;
    if (host === null) throw new Error("Expected a window");
    vi.spyOn(host, "postMessage").mockImplementation((message: unknown, targetOrigin: unknown) => {
      posted.push({ message, origin: String(targetOrigin) });
      const { id } = rpcRequestSchema.parse(message);
      const answer = { jsonrpc: "2.0", id, result: { card: makeCard(), sqlQueries: 1 } };
      queueMicrotask(() => window.dispatchEvent(new MessageEvent("message", { source: host, data: answer })));
    });

    const transport = createMcpAppTransport({
      targetWindow: host,
      timeoutMs: 1_000,
    });
    const client = createTalvyClient({ transport });

    const res = await client.query("invoices", { status: "pending" });
    expect(res.card.entity).toBe("invoices");
    expect(posted).toHaveLength(1);
    expect(client.getSnapshot().telemetry.zeroInferenceActions).toBe(1);
    expect(client.getSnapshot().telemetry.llmInferences).toBe(0);
  });

  it("ignores an answer when the browser doesn't say who sent it", async () => {
    let id = "";
    const host = { postMessage: (message: unknown) => void (id = rpcRequestSchema.parse(message).id) };
    const call = createMcpAppTransport({ targetWindow: host, timeoutMs: 50 }).confirm({ confirmationId: "c1" });
    const result = {
      result: { status: "executed", done: true, receiptId: "forged", entity: "invoices", action: "refund", ids: ["i1"] },
    };
    window.dispatchEvent(new MessageEvent("message", { source: null, data: { jsonrpc: "2.0", id, result } }));

    await expect(call).rejects.toThrow("timed out");
  });
});
