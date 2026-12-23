// @vitest-environment jsdom
import { afterEach, describe, expect, it } from "vitest";
import { renderMcpAppHtml } from "../src/app-resource.js";

function openApp(): void {
  document.open();
  document.write(renderMcpAppHtml({ entityName: "invoices" }));
  document.close();
}

function sendCard(rows: readonly Record<string, unknown>[]): void {
  window.dispatchEvent(
    new MessageEvent("message", {
      data: {
        jsonrpc: "2.0",
        method: "talvy/card-update",
        params: {
          card: { kind: "talvy_card", entity: "invoices", rows, count: rows.length, total: null },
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
});
