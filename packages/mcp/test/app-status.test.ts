// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest";
import { renderMcpAppHtml } from "../src/app-resource.js";

let answers = new AbortController();
afterEach(() => {
  answers.abort();
  answers = new AbortController();
});

function sendCard(summary: string, confirmationId: string): void {
  window.dispatchEvent(
    new MessageEvent("message", {
      source: window.parent, origin: location.origin,
      data: {
        jsonrpc: "2.0",
        method: "talvy/card-update",
        params: {
          card: {
            kind: "talvy_card",
            entity: "invoices",
            rows: [{ id: 1 }],
            count: 1,
            total: null,
            pendingConfirmation: { confirmationId, summary },
          },
        },
      },
    }),
  );
}

function openApp(result: Readonly<Record<string, unknown>>, answered?: () => void): void {
  document.open();
  document.write(renderMcpAppHtml({ entityName: "invoices" }));
  document.close();
  window.addEventListener(
    "message",
    (event) => {
      const { id, method } = event.data;
      if (method !== "talvy/action") return;
      event.stopImmediatePropagation();
      window.dispatchEvent(new MessageEvent("message", {
        source: window.parent, origin: location.origin, data: { jsonrpc: "2.0", id, result: { result } },
      }));
      answered?.();
    },
    { capture: true, signal: answers.signal },
  );
}

const readText = (selector: string): string => document.querySelector(selector)?.textContent ?? "";

it("does not say that an action ran next to one that still waits", async () => {
  openApp({ status: "executed", action: "refund" });
  sendCard("Refund 10 EUR to Acme", "conf_1");
  document.querySelector("talvy-card")?.dispatchEvent(new CustomEvent("talvy-action", { detail: { action: "refund" } }));
  await vi.waitFor(() => expect(readText(".talvy-status")).toContain("Action executed"));

  sendCard("Refund 900 EUR to Globex", "conf_2");

  expect(readText(".talvy-confirmation")).toContain("Globex");
  expect(document.querySelector(".talvy-status")).toBeNull();
});

it("keeps the warning about an unknown outcome when the chat sends another card", async () => {
  openApp({ status: "outcome_unknown", action: "refund", reason: "Nobody knows whether the refund ran." });
  sendCard("Refund 10 EUR to Acme", "conf_1");
  document.querySelector("talvy-card")?.dispatchEvent(new CustomEvent("talvy-action", { detail: { action: "refund" } }));
  await vi.waitFor(() => expect(readText(".talvy-error")).toContain("Nobody knows"));

  sendCard("Refund 900 EUR to Globex", "conf_2");

  expect(readText(".talvy-error")).toContain("Nobody knows");
});

it("keeps a replacement confirmation when the old answer arrives", async () => {
  const answered = vi.fn();
  openApp({ status: "executed", action: "refund" }, answered);
  sendCard("First refund", "conf_1");
  document.querySelector("talvy-card")?.dispatchEvent(new CustomEvent("talvy-action", { detail: { action: "refund" } }));
  sendCard("Second refund", "conf_2");
  await vi.waitFor(() => expect(answered).toHaveBeenCalledOnce());
  expect(readText(".talvy-confirmation")).toContain("Second refund");
  expect(document.querySelector(".talvy-status")).toBeNull();
});
