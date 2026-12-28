import { createTalvyClient } from "@talvy/client";
import { STANDALONE_ENTITY, isTalvyError } from "@talvy/core";
import { NextRequest } from "next/server.js";
import { describe, expect, it, vi } from "vitest";
import { createServiceApp } from "../../mcp/test/helpers/service-app.js";
import { createTalvyHandler } from "../src/index.js";

function openClient(userId: string) {
  const app = createServiceApp();
  const afterActionCard = vi.fn(() => undefined);
  const { GET, POST } = createTalvyHandler({
    runtime: app.runtime,
    getContext: () => app.contextFor(userId),
    afterActionCard,
  });
  const client = createTalvyClient({
    endpoint: "http://helpdesk.test/api/talvy",
    fetch: async (input, init) => {
      const url = new URL(String(input));
      const request = new NextRequest(url, init as ConstructorParameters<typeof NextRequest>[1]);
      const params = Promise.resolve({ talvy: url.pathname.split("/").slice(3) });
      return (request.method === "GET" ? GET : POST)(request, { params });
    },
  });
  return { app, client, afterActionCard };
}

describe("an app without a database over RPC", () => {
  it("reads, expands and acts on the rows in scope", async () => {
    const { client, afterActionCard } = openClient("ana");

    const { card } = await client.query("tickets", { where: { status: "open" } });
    expect(card).toMatchObject({ rows: [{ id: "t1", subject: "Refund not received", status: "open" }], totalCount: 1 });

    const { items } = await client.expand({ entity: "tickets", ids: ["t1"], relations: ["messages"] });
    expect(items).toEqual([{ id: "t1", data: { messages: [{ body: "Where is my money?" }, { body: "Hello?" }] } }]);

    const closed = await client.act({ entity: "tickets", action: "close", ids: ["t1"] });
    expect(closed.result).toMatchObject({ status: "executed", ids: ["t1"] });
    expect(afterActionCard).toHaveBeenCalledOnce();
  });

  it("runs a standalone action without an entity", async () => {
    const { app, client, afterActionCard } = openClient("ana");

    const { result } = await client.act({ action: "sendDigest", params: { channel: "email" } });

    expect(result).toMatchObject({ status: "executed", entity: STANDALONE_ENTITY, ids: [], data: { sent: true } });
    expect(app.services.digests).toEqual(["email"]);
    expect(afterActionCard).not.toHaveBeenCalled();
  });

  it("confirms an irreversible standalone action once", async () => {
    const { client, app } = openClient("ana");
    const { result: staged } = await client.act({ action: "purgeClosed" });
    if (staged.status !== "awaiting_human_confirmation") {
      throw new Error("Expected a confirmation");
    }

    await expect(client.confirm(staged.confirmation.confirmationId)).rejects.toMatchObject({ code: "FORBIDDEN" });
    const result = await app.runtime.confirmAction(app.contextFor("ana"), staged.confirmation.confirmationId);
    expect(result).toMatchObject({ status: "executed", data: { purged: 1 } });

    const again: unknown = await app.runtime.confirmAction(app.contextFor("ana"), staged.confirmation.confirmationId).catch((error: unknown) => error);
    expect(isTalvyError(again) && again.code).toBe("CONFIRMATION_CONSUMED");
  });

  it("denies a caller that the policy service rejects", async () => {
    const error: unknown = await openClient("mallory").client.query("tickets").catch((cause: unknown) => cause);

    expect(isTalvyError(error) && error.code).toBe("FORBIDDEN");
  });
});
