// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { renderMcpAppHtml } from "../src/app-resource.js";

function openApp(): void {
  document.open();
  document.write(renderMcpAppHtml({ entityName: "invoices" }));
  document.close();
}

function sendCard(rows: readonly Record<string, unknown>[], extra: Readonly<Record<string, unknown>> = {}): void {
  window.dispatchEvent(
    new MessageEvent("message", {
      source: window.parent, origin: location.origin,
      data: {
        jsonrpc: "2.0",
        method: "talvy/card-update",
        params: {
          card: { kind: "talvy_card", entity: "invoices", rows, count: rows.length, total: null, ...extra },
        },
      },
    }),
  );
}

function texts(selector: string): (string | null)[] {
  return [...document.querySelectorAll(selector)].map((element) => element.textContent);
}

afterEach(() => {
  document.body.replaceChildren();
});

describe("MCP App page", () => {
  it("ignores card updates from a different origin or window", () => {
    openApp();
    const card = { kind: "talvy_card", entity: "invoices", rows: [{ id: 8 }] };
    const data = { jsonrpc: "2.0", method: "talvy/card-update", params: { card } };
    window.dispatchEvent(new MessageEvent("message", { data, source: window.parent, origin: "https://other.invalid" }));
    window.dispatchEvent(new MessageEvent("message", { data, source: null, origin: location.origin }));
    expect(texts("td")).toEqual([]);
  });

  it("draws the rows of a card and leaves their action names out of the table", () => {
    openApp();
    expect(texts(".talvy-empty")).toEqual(["Waiting for tool result..."]);

    sendCard([
      { id: 1, vendor: "Acme", _actions: ["approve"] },
      { id: 2, vendor: "Globex", _actions: [] },
    ]);

    expect(texts("th")).toEqual(["id", "vendor"]);
    expect(texts("td")).toEqual(["1", "Acme", "2", "Globex"]);
  });

  it("draws the rows of a card delivered via _meta.talvyCard in ui/notifications/tool-result", () => {
    openApp();
    window.dispatchEvent(
      new MessageEvent("message", {
        source: window.parent, origin: location.origin,
        data: {
          jsonrpc: "2.0",
          method: "ui/notifications/tool-result",
          params: {
            content: [{ type: "text", text: '{"entity":"invoices"}' }],
            structuredContent: { entity: "invoices" },
            _meta: {
              talvyCard: {
                kind: "talvy_card",
                entity: "invoices",
                rows: [{ id: 7, vendor: "Northwind" }],
                ids: [7],
                count: 1,
                total: 1,
                aggregate: { kind: "count" },
                query: {},
              },
            },
          },
        },
      }),
    );

    expect(texts("th")).toEqual(["id", "vendor"]);
    expect(texts("td")).toEqual(["7", "Northwind"]);
  });

  it("warns when nobody knows whether an approved action ran, and takes the button away", async () => {
    openApp();
    // The page is its own parent here, so its requests come back to the same window. Answer them before it reads them.
    const answer = (event: MessageEvent): void => {
      const { id, method } = event.data;
      if (method === "talvy/action") {
        event.stopImmediatePropagation();
        const result = { result: { status: "outcome_unknown", reason: "Nobody knows" } };
        window.dispatchEvent(new MessageEvent("message", { source: window.parent, origin: location.origin, data: { jsonrpc: "2.0", id, result } }));
      }
    };
    window.addEventListener("message", answer, { capture: true });
    sendCard([{ id: 1 }], { pendingConfirmation: { confirmationId: "conf_1", summary: "Void 1 invoice" } });

    document.querySelector("talvy-card")?.dispatchEvent(new CustomEvent("talvy-action", { detail: { action: "refund" } }));

    await vi.waitFor(() => expect(texts(".talvy-error")).toEqual(["Nobody knows"]));
    expect(texts(".talvy-confirmation")).toEqual([]);
    window.removeEventListener("message", answer, { capture: true });
  });
});
