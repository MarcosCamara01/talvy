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
  it("renders markup and URLs as text and removes directional controls from labels", () => {
    const el = createCardElement();
    el.card = makeCard({
      entity: "\u202einvoices\u2069",
      rows: [{ vendor: "<img src=x>", link: "javascript:alert(1)" }],
      pendingConfirmation: {
        confirmationId: "c1", action: "approve", entity: "invoices", ids: ["i1"], total: null,
        expiresAt: "2099-01-01T00:00:00.000Z", summary: "Pay \u061c\u200f\u2066<em>Acme</em>",
      },
    });
    document.body.append(el);
    expect(el.shadowRoot?.querySelector("img, a:not([data-talvy-approval-link]), em")).toBeNull();
    expect(el.shadowRoot?.querySelector("h3")?.textContent).toBe("invoices");
    expect(el.shadowRoot?.querySelector(".talvy-confirmation span")?.textContent).toBe("Pay <em>Acme</em>");
  });

  it("ignores an initial load superseded by an explicit card", async () => {
    const el = createCardElement();
    el.client = createTalvyClient({ fetch: async () => jsonResponse({ card: makeCard(), sqlQueries: 1 }) });
    el.entity = "invoices";
    document.body.append(el);
    el.card = makeCard({ entity: "receipts" });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(el.card?.entity).toBe("receipts");
  });

  it("resumes telemetry exactly once on reconnect", () => {
    const el = createCardElement();
    const client = createTalvyClient();
    el.client = client;
    el.card = makeCard();
    const listener = vi.fn();
    el.addEventListener("talvy-telemetry", listener);
    document.body.append(el);
    el.remove();
    client.recordLlmTurn();
    expect(listener).not.toHaveBeenCalled();
    document.body.append(el);
    client.recordLlmTurn();
    expect(listener).toHaveBeenCalledOnce();
  });

  it.each(["javascript:alert(1)", "data:text/html,test", "//other.test", "/\\other.test", "java\nscript:x"])(
    "rejects unsafe action endpoint %s",
    (endpoint) => expect(() => createTalvyClient({ endpoint })).toThrow("endpoint"),
  );

  it("drops reserved keys in nested card JSON", () => {
    const el = createCardElement();
    el.setAttribute("card", JSON.stringify(makeCard({ rows: [{ id: 1, data: { constructor: 1, prototype: 2 } }] })));
    document.body.append(el);
    expect(el.card?.rows[0]?.["data"]).toEqual({});
  });

  it("uses the current client when the host changes it while disconnected", async () => {
    const el = createCardElement();
    const old = vi.fn(async () => jsonResponse({ card: makeCard(), sqlQueries: 1 }));
    const current = vi.fn(async () => jsonResponse({ card: makeCard(), sqlQueries: 1 }));
    el.client = createTalvyClient({ fetch: old });
    el.card = makeCard();
    document.body.append(el);
    el.remove();
    el.client = createTalvyClient({ fetch: current });
    const query = vi.fn();
    registerTalvyView("invoices", (_, props) => { query.mockImplementation(() => props.patchQuery({})); });
    document.body.append(el);
    await query();
    expect(current).toHaveBeenCalledOnce();
    expect(old).not.toHaveBeenCalled();
  });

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

  it("opts into the legacy Confirm button with a custom backend, calls /api/talvy/confirm at 0 LLM inferences, and dispatches CustomEvents", async () => {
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

    expect(el.shadowRoot?.querySelector("button[data-talvy-confirm]")).toBeNull();
    expect(el.shadowRoot?.querySelector("a")?.getAttribute("href")).toBe("/approvals/conf-99");
    el.inlineConfirm = true;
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

  it("re-renders connected <talvy-card> elements reactively when registerTalvyView is called after mount", () => {
    defineTalvyCardElement("talvy-card");
    const el = createCardElement();
    el.card = makeCard({ entity: "orders" });
    document.body.appendChild(el);

    // Default table rendered before any custom view is registered.
    expect(el.shadowRoot?.querySelector("table.talvy-table")).not.toBeNull();
    expect(el.shadowRoot?.querySelector("[data-late-view]")).toBeNull();

    const cleanupSpy = vi.fn();
    const unregister = registerTalvyView("orders", (container, props) => {
      const box = document.createElement("div");
      box.setAttribute("data-late-view", "orders");
      box.textContent = `Late view (${props.card.count})`;
      container.replaceChildren(box);
      return cleanupSpy;
    });

    // Connected card immediately upgraded to the newly registered custom view.
    expect(el.shadowRoot?.querySelector("table.talvy-table")).toBeNull();
    expect(el.shadowRoot?.querySelector("[data-late-view]")?.textContent).toBe("Late view (2)");

    // Unregistering reverts the connected card back to default rendering and runs cleanup.
    unregister();
    expect(cleanupSpy).toHaveBeenCalledTimes(1);
    expect(el.shadowRoot?.querySelector("[data-late-view]")).toBeNull();
    expect(el.shadowRoot?.querySelector("table.talvy-table")).not.toBeNull();
  });

  it("reconnects once and cleans each renderer up when views change", () => {
    const el = createCardElement();
    el.card = makeCard();
    const cleanup = vi.fn();
    const render = vi.fn(() => cleanup);
    document.body.append(el);
    const remove = registerTalvyView("invoices", render);
    el.remove();
    remove();
    const unregister = registerTalvyView("invoices", render);
    expect(render).toHaveBeenCalledTimes(1);
    document.body.append(el);
    expect(render).toHaveBeenCalledTimes(2);
    unregister();
    unregister();
    expect(cleanup).toHaveBeenCalledTimes(2);
    expect(el.shadowRoot?.querySelector("table")).not.toBeNull();
  });

  it("allows action parameter names that shadow native form methods", () => {
    const el = createCardElement();
    const names = ["appendChild", "addEventListener", "removeEventListener"];
    el.card = makeCard({ actions: [{
      name: "update", risk: "reversible",
      paramsSchema: { properties: Object.fromEntries(names.map((name) => [name, { type: "string" }])) },
    }] });
    document.body.append(el);
    const form = el.shadowRoot!.querySelector("form")!;
    expect([...form.querySelectorAll("input")].map((control) => control.name)).toEqual(names);
    // jsdom does not expose named controls as properties of the form like browsers do.
    Object.defineProperty(form, "removeEventListener", { value: form.elements.namedItem("removeEventListener") });
    el.actions = [];
    expect(form.dispatchEvent(new Event("submit", { cancelable: true }))).toBe(true);
  });

  it("submits false and decimal parameters and honors the server review URL", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValueOnce(jsonResponse({
      approvalUrl: "/human/review/c1",
      result: {
        status: "awaiting_human_confirmation", done: false,
        confirmation: {
          confirmationId: "c1", action: "adjust", entity: "invoices", ids: ["inv-1"],
          total: null, expiresAt: "2099-01-01", summary: "Adjust invoice",
        },
      },
    }));
    const el = createCardElement();
    el.client = createTalvyClient({ fetch });
    el.card = makeCard({
      actions: [{
        name: "adjust", risk: "irreversible",
        paramsSchema: {
          type: "object", required: ["notify", "amount"],
          properties: { notify: { type: "boolean" }, amount: { type: "number" } },
        },
      }],
    });
    document.body.append(el);
    const form = el.shadowRoot!.querySelector("form")!;
    form.querySelector<HTMLInputElement>('[name="amount"]')!.value = "1.25";
    expect(form.checkValidity()).toBe(true);
    form.requestSubmit();
    await vi.waitFor(() => expect(el.shadowRoot?.querySelector("a")?.getAttribute("href")).toBe("/human/review/c1"));
    expect(fetch.mock.calls[0]?.[1]?.body).toContain('"params":{"notify":false,"amount":1.25}');
    expect(el.shadowRoot?.querySelector("[data-talvy-confirm]")).toBeNull();
  });

  it("renders accessible action param forms in default view, submits params to /api/talvy/action, shows /approvals link without auto-approving, and prevents XSS", async () => {
    const fetchMock = vi.fn<typeof globalThis.fetch>().mockResolvedValueOnce(
      jsonResponse({
        result: {
          status: "awaiting_human_confirmation",
          done: false,
          confirmation: {
            confirmationId: "conf_ord_101",
            entity: "orders",
            action: "refundOrder",
            summary: "Refund ORD-101 - Reason: Shipment arrived damaged",
            ids: ["ORD-101"],
            total: 120000,
            expiresAt: "2099-01-01T00:00:00.000Z",
          },
        },
        sqlQueries: 1,
      }),
    );

    const el = createCardElement();
    el.client = createTalvyClient({ endpoint: "/api/talvy", fetch: fetchMock });
    el.actions = [
      {
        name: "refundOrder",
        description: "Issue an irreversible refund",
        risk: "irreversible",
        paramsSchema: {
          type: "object",
          properties: {
            reason: { type: "string", title: "Refund reason", description: "Reason for refund" },
          },
          required: ["reason"],
        },
      },
    ];
    el.card = makeCard({
      entity: "orders",
      rows: [
        { id: "ORD-101", status: "paid", _actions: ["refundOrder"] },
        { id: "ORD-102", status: "pending", _actions: [] },
      ],
      ids: ["ORD-101", "ORD-102"],
      count: 2,
    });
    document.body.appendChild(el);

    const forms = el.shadowRoot?.querySelectorAll("form.talvy-action-form") ?? [];
    expect(forms).toHaveLength(1);

    const form = forms[0] as HTMLFormElement;
    // Declarative WebMCP attributes are OFF by default.
    expect(form.hasAttribute("toolname")).toBe(false);
    expect(form.hasAttribute("tooldescription")).toBe(false);

    // Irreversible action form shows a clear factual human-approval notice.
    const irreversibleNote = form.querySelector("[data-talvy-irreversible-note]");
    expect(irreversibleNote?.textContent).toContain("requires human approval");

    const input = form.querySelector<HTMLInputElement>('input[name="reason"]');
    const label = form.querySelector<HTMLLabelElement>("label");
    expect(input).not.toBeNull();
    expect(label?.getAttribute("for")).toBe(input?.id);
    expect(input?.hasAttribute("toolparamdescription")).toBe(false);

    input!.value = "Shipment arrived damaged";
    form.dispatchEvent(new Event("submit", { cancelable: true }));

    await vi.waitFor(() => {
      expect(el.shadowRoot?.querySelector("[data-talvy-confirmation]")).not.toBeNull();
    });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledWith(
      "/api/talvy/action",
      expect.objectContaining({
        method: "POST",
        body: JSON.stringify({
          entity: "orders",
          action: "refundOrder",
          ids: ["ORD-101"],
          params: { reason: "Shipment arrived damaged" },
        }),
      }),
    );

    const confirmationBanner = el.shadowRoot?.querySelector("[data-talvy-confirmation]");
    expect(confirmationBanner?.textContent).toContain("Pending human approval (irreversible action):");
    // Inline Confirm button is hidden by default when an approval link is present.
    expect(el.shadowRoot?.querySelector("button[data-talvy-confirm]")).toBeNull();

    const approvalLink = el.shadowRoot?.querySelector<HTMLAnchorElement>(
      'a[data-talvy-approval-link="conf_ord_101"]',
    );
    expect(approvalLink?.getAttribute("href")).toBe("/approvals/conf_ord_101");
    expect(approvalLink?.textContent).toBe(
      "Human approval required — review at /approvals/conf_ord_101",
    );

    // Explicit opt-in inline-confirm restores the inline Confirm button alongside the link.
    el.setAttribute("inline-confirm", "");
    expect(el.inlineConfirm).toBe(true);
    expect(
      el.shadowRoot?.querySelector<HTMLButtonElement>('button[data-talvy-confirm="conf_ord_101"]'),
    ).not.toBeNull();
    el.removeAttribute("inline-confirm");
    expect(el.inlineConfirm).toBe(false);
    expect(el.shadowRoot?.querySelector("button[data-talvy-confirm]")).toBeNull();

    // XSS safety: hostile strings in action labels and javascript: approval URLs are neutralized.
    el.actions = [
      {
        name: "<img src=x onerror=alert(1)>",
        description: "<b>bad</b>",
        risk: "irreversible",
        paramsSchema: {
          type: "object",
          properties: {
            note: { type: "string", title: "<script>alert(1)</script>" },
          },
        },
      },
    ];
    el.card = makeCard({
      entity: "orders",
      rows: [{ id: "ORD-1", status: "paid" }],
      ids: ["ORD-1"],
      count: 1,
      pendingConfirmation: {
        confirmationId: "c_bad",
        entity: "orders",
        action: "refundOrder",
        summary: "Pending",
        ids: ["ORD-1"],
        total: null,
        expiresAt: "2099-01-01T00:00:00.000Z",
        approvalUrl: "javascript:alert(1)",
      },
    });
    expect(el.shadowRoot?.querySelector("img, script, b")).toBeNull();
    expect(el.shadowRoot?.querySelector("a[data-talvy-approval-link]")).toBeNull();
    expect(el.shadowRoot?.querySelector("[data-talvy-confirm]")).toBeNull();
  });

  it("rejects approval credentials and a cross-origin document base without enabling Confirm", () => {
    const el = createCardElement();
    const base = document.createElement("base");
    base.href = "https://other.example/";
    document.head.append(base);
    try {
      document.body.append(el);
      for (const approvalUrl of ["/review/c1", location.origin.replace("://", "://user@") + "/review/c1"]) {
        el.card = makeCard({ pendingConfirmation: {
          confirmationId: "c1", action: "approve", entity: "invoices", ids: ["inv-1"],
          total: null, expiresAt: "2099-01-01", summary: "Review", approvalUrl,
        } });
        expect(el.shadowRoot?.querySelector("a, [data-talvy-confirm]")).toBeNull();
      }
    } finally {
      base.remove();
    }
  });

  it("emits W3C WebMCP declarative attributes only when webmcp-declarative is opted in", () => {
    const el = createCardElement();
    el.actions = [
      {
        name: "refundOrder",
        description: "Refund a paid order",
        risk: "irreversible",
        paramsSchema: {
          type: "object",
          properties: {
            reason: { type: "string", description: "Reason for refund" },
          },
        },
      },
    ];
    el.card = makeCard({
      entity: "orders",
      rows: [{ id: "ORD-101", status: "paid" }],
      ids: ["ORD-101"],
      count: 1,
    });
    document.body.appendChild(el);

    expect(el.webMcpDeclarative).toBe(false);
    expect(el.shadowRoot?.querySelector("form[toolname]")).toBeNull();

    el.setAttribute("webmcp-declarative", "");
    expect(el.webMcpDeclarative).toBe(true);

    const form = el.shadowRoot?.querySelector("form.talvy-action-form");
    const input = form?.querySelector('input[name="reason"]');
    expect(form?.getAttribute("toolname")).toBe("orders_refundOrder_ORD_101");
    expect(form?.getAttribute("tooldescription")).toContain("Refund a paid order");
    expect(form?.getAttribute("tooldescription")).toContain("Requires human approval.");
    expect(input?.getAttribute("toolparamdescription")).toContain("Reason for refund");

    el.setAttribute("webmcp-declarative", "false");
    expect(el.webMcpDeclarative).toBe(false);
    expect(el.shadowRoot?.querySelector("form[toolname]")).toBeNull();
  });

  it("hides inline Confirm when approval-base-url or approvalUrl is present unless inline-confirm is opted in", () => {
    const el = createCardElement();
    el.setAttribute("approval-base-url", "/approvals");
    el.card = makeCard({
      pendingConfirmation: {
        confirmationId: "conf_gate_1",
        entity: "invoices",
        action: "approve",
        summary: "Approve invoice inv-1",
        ids: ["inv-1"],
        total: 250,
        expiresAt: "2099-01-01T00:00:00.000Z",
      },
    });
    document.body.appendChild(el);

    expect(el.shadowRoot?.querySelector("button[data-talvy-confirm]")).toBeNull();
    expect(el.shadowRoot?.querySelector("[data-talvy-confirmation]")?.textContent).toContain(
      "Pending human approval (irreversible action):",
    );
    expect(el.shadowRoot?.querySelector("a[data-talvy-approval-link]")?.textContent).toBe(
      "Human approval required — review at /approvals/conf_gate_1",
    );

    el.inlineConfirm = true;
    expect(el.shadowRoot?.querySelector('button[data-talvy-confirm="conf_gate_1"]')).not.toBeNull();
  });

  it("validates approval URLs without relying on URL.parse", () => {
    const originalParse = Object.getOwnPropertyDescriptor(URL, "parse");
    Object.defineProperty(URL, "parse", {
      value: undefined,
      configurable: true,
      writable: true,
    });
    try {
      const el = createCardElement();
      el.card = makeCard({
        pendingConfirmation: {
          confirmationId: "conf_compat_1",
          entity: "invoices",
          action: "approve",
          summary: "Approve invoice",
          ids: ["inv-1"],
          total: 250,
          expiresAt: "2099-01-01T00:00:00.000Z",
          approvalUrl: "/approvals/conf_compat_1",
        },
      });
      document.body.appendChild(el);
      expect(el.shadowRoot?.querySelector("a[data-talvy-approval-link]")?.getAttribute("href")).toBe(
        "/approvals/conf_compat_1",
      );
    } finally {
      if (originalParse !== undefined) {
        Object.defineProperty(URL, "parse", originalParse);
      } else {
        Reflect.deleteProperty(URL, "parse");
      }
    }
  });

  it("reloads the card when the entity attribute changes after mount", async () => {
    const fetchMock = vi.fn<typeof globalThis.fetch>(async (_input, init) => {
      const body = JSON.parse(String(init?.body)) as { entity: string };
      return jsonResponse({
        card: makeCard({
          entity: body.entity,
          rows: [{ id: `${body.entity}-1`, label: body.entity }],
          ids: [`${body.entity}-1`],
          count: 1,
        }),
        sqlQueries: 1,
      });
    });

    const el = createCardElement();
    el.client = createTalvyClient({ fetch: fetchMock });
    el.setAttribute("entity", "invoices");
    document.body.appendChild(el);

    await vi.waitFor(() => {
      expect(el.card?.entity).toBe("invoices");
      expect(el.shadowRoot?.textContent).toContain("invoices-1");
    });

    el.setAttribute("entity", "orders");
    await vi.waitFor(() => {
      expect(el.card?.entity).toBe("orders");
      expect(el.shadowRoot?.textContent).toContain("orders-1");
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("does not coerce an empty required numeric input to 0 on submit", async () => {
    const fetchMock = vi.fn<typeof globalThis.fetch>(async () =>
      jsonResponse({
        result: {
          status: "executed",
          done: true,
          receiptId: "rcpt_1",
          entity: "invoices",
          action: "refund",
          ids: ["inv-1"],
        },
        sqlQueries: 1,
      }),
    );

    const el = createCardElement();
    el.client = createTalvyClient({ fetch: fetchMock });
    el.card = makeCard({
      rows: [{ id: "inv-1", vendor: "Acme", amount: 250 }],
      ids: ["inv-1"],
      count: 1,
      actions: [
        {
          name: "refund",
          risk: "reversible",
          paramsSchema: {
            type: "object",
            required: ["amount"],
            properties: {
              amount: { type: "number" },
            },
          },
        },
      ],
    });
    document.body.appendChild(el);

    const form = el.shadowRoot!.querySelector("form")!;
    const amountInput = form.querySelector<HTMLInputElement>('input[name="amount"]')!;
    amountInput.value = "";
    form.dispatchEvent(new Event("submit", { cancelable: true }));

    await vi.waitFor(() => {
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });
    const sentBody = JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body)) as {
      params?: Record<string, unknown>;
    };
    expect(sentBody.params).toBeUndefined();
  });

  it("avoids toolname and input id collisions between a-b and a_b", () => {
    const el = createCardElement();
    el.webMcpDeclarative = true;
    el.actions = [
      {
        name: "update",
        description: "Update row",
        risk: "reversible",
        paramsSchema: {
          type: "object",
          properties: {
            "a-b": { type: "string" },
            a_b: { type: "string" },
          },
        },
      },
    ];
    el.card = makeCard({
      entity: "items",
      rows: [
        { id: "a-b", label: "hyphen" },
        { id: "a_b", label: "underscore" },
      ],
      ids: ["a-b", "a_b"],
      count: 2,
    });
    document.body.appendChild(el);

    const forms = [...(el.shadowRoot?.querySelectorAll("form.talvy-action-form") ?? [])];
    expect(forms).toHaveLength(2);
    const toolNames = forms.map((f) => f.getAttribute("toolname"));
    expect(new Set(toolNames).size).toBe(2);

    const firstFormInputs = [...forms[0]!.querySelectorAll("input")];
    expect(firstFormInputs).toHaveLength(2);
    const inputIds = firstFormInputs.map((input) => input.id);
    expect(new Set(inputIds).size).toBe(2);
  });

  it("forwards target-origin attribute when transport is mcp-app", () => {
    const postSpy = vi.spyOn(window, "postMessage").mockImplementation(() => {});
    const el = createCardElement();
    el.setAttribute("transport", "mcp-app");
    el.setAttribute("target-origin", "https://mcp-host.example");
    el.entity = "invoices";
    document.body.appendChild(el);

    expect(el.targetOrigin).toBe("https://mcp-host.example");
    expect(postSpy).toHaveBeenCalledWith(
      expect.objectContaining({ jsonrpc: "2.0", method: "talvy/query" }),
      "https://mcp-host.example",
    );
    el.remove();
  });
});

describe("createMcpAppTransport", () => {
  it("accepts only a single JSON-RPC result from the expected origin and window", async () => {
    const host = document.body.appendChild(document.createElement("iframe")).contentWindow;
    if (!host) throw new Error("Missing frame");
    const origin = "https://host.test";
    vi.spyOn(host, "postMessage").mockImplementation((message: unknown) => {
      const { id } = rpcRequestSchema.parse(message);
      const answer = { jsonrpc: "2.0", id, result: { card: makeCard(), sqlQueries: 1 } };
      const send = (from: string, data: unknown) =>
        window.dispatchEvent(new MessageEvent("message", { source: host, origin: from, data }));
      send("https://other.test", answer);
      send(origin, { ...answer, error: { code: 10, message: "Invalid" } });
      send(origin, { ...answer, extra: true });
      send(origin, { ...answer, result: { ...answer.result, sqlQueries: 2 } });
    });
    const transport = createMcpAppTransport({ targetWindow: host, targetOrigin: origin });
    expect((await transport.query({ entity: "invoices" })).sqlQueries).toBe(2);
  });

  it("keeps simultaneous bridges separate even in the same millisecond", async () => {
    vi.spyOn(Date, "now").mockReturnValue(123);
    const ids: string[] = [];
    const host = document.body.appendChild(document.createElement("iframe")).contentWindow;
    if (!host) throw new Error("Missing frame");
    vi.spyOn(host, "postMessage").mockImplementation((message: unknown) => {
      ids.push(rpcRequestSchema.parse(message).id);
    });
    const calls = [1, 2].map(() => createMcpAppTransport({ targetWindow: host }).query({ entity: "invoices" }));
    ids.forEach((id, sqlQueries) => window.dispatchEvent(new MessageEvent("message", {
      source: host, origin: location.origin, data: { jsonrpc: "2.0", id, result: { card: makeCard(), sqlQueries } },
    })));
    expect((await Promise.all(calls)).map((res) => res.sqlQueries)).toEqual([0, 1]);
  });

  it("releases bridge timers and listeners on disconnect", () => {
    vi.useFakeTimers();
    try {
      const remove = vi.spyOn(window, "removeEventListener");
      const post = vi.spyOn(window, "postMessage").mockImplementation(() => {});
      const el = createCardElement();
      el.setAttribute("transport", "mcp-app");
      el.entity = "invoices";
      document.body.append(el);
      el.remove();
      expect(remove).toHaveBeenCalledWith("message", expect.any(Function));
      expect(vi.getTimerCount()).toBe(0);
      expect(post).toHaveBeenCalledWith(expect.anything(), location.origin);
    } finally {
      vi.useRealTimers();
    }
  });

  it("correlates JSON-RPC postMessage calls and validates responses with Zod", async () => {
    const posted: Array<{ message: unknown; origin: string }> = [];
    const frame = document.body.appendChild(document.createElement("iframe"));
    const host = frame.contentWindow;
    if (host === null) throw new Error("Expected a window");
    vi.spyOn(host, "postMessage").mockImplementation((message: unknown, targetOrigin: unknown) => {
      posted.push({ message, origin: String(targetOrigin) });
      const { id } = rpcRequestSchema.parse(message);
      const answer = { jsonrpc: "2.0", id, result: { card: makeCard(), sqlQueries: 1 } };
      queueMicrotask(() => window.dispatchEvent(new MessageEvent("message", { source: host, origin: location.origin, data: answer })));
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

  it("preserves committed writes in JSON-RPC error data", async () => {
    const host = document.body.appendChild(document.createElement("iframe")).contentWindow;
    if (!host) throw new Error("Missing host window");
    vi.spyOn(host, "postMessage").mockImplementation((message: unknown) => {
      const { id } = rpcRequestSchema.parse(message);
      const data = { code: "INTERNAL_ERROR", message: "Committed", committed: true, receiptId: "rcpt_1" };
      const error = { code: -32603, message: "Internal error", data };
      window.dispatchEvent(new MessageEvent("message", {
        source: host, origin: location.origin, data: { jsonrpc: "2.0", id, error },
      }));
    });
    const transport = createMcpAppTransport({ targetWindow: host });
    await expect(transport.confirm({ confirmationId: "c1" })).rejects.toMatchObject({
      committed: true, receiptId: "rcpt_1",
    });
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

  it("rejects non-canonical, credentialed, or non-http(s) targetOrigin values without calling postMessage", async () => {
    const postMessage = vi.fn();
    const invalidOrigins = [
      "file://",
      "chrome-extension://abc",
      "https://host.example/",
      "https://host.example/app",
      "https://user:pass@host.example",
      "*",
      "null",
    ];
    for (const targetOrigin of invalidOrigins) {
      const transport = createMcpAppTransport({
        targetWindow: { postMessage },
        targetOrigin,
      });
      await expect(transport.query({ entity: "invoices" })).rejects.toMatchObject({
        name: "TalvyError",
        code: "INVALID_INPUT",
      });
    }
    expect(postMessage).not.toHaveBeenCalled();
  });
});
