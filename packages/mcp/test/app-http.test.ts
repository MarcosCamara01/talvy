// @vitest-environment jsdom
import { expect, it, vi } from "vitest";
import { renderMcpAppHtml } from "../src/app-resource.js";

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

const readText = (selector: string): string => document.querySelector(selector)?.textContent ?? "";

it("removes the retry control for a committed HTTP write", async () => {
  document.open();
  const html = renderMcpAppHtml({ entityName: "invoices", endpoint: "/api/talvy" });
  document.write(html.replace("<script>", `<script>
    window.fetch = async () => ({ ok: false, status: 500, json: async () => ({
      error: { code: "INTERNAL_ERROR", message: "Check rcpt_1", committed: true, receiptId: "rcpt_1" }
    }) });
  </script><script>`));
  document.close();
  sendCard("Refund", "conf_1");
  document.querySelector("talvy-card")?.dispatchEvent(new CustomEvent("talvy-action", { detail: { action: "refund" } }));
  await vi.waitFor(() => expect(readText(".talvy-error")).toContain("rcpt_1"));
  expect(document.querySelector(".talvy-confirm-btn")).toBeNull();
});
