import {
  createMemorySessionStore,
  createSourceEntity,
  createTalvyRuntime,
  defineAction,
  isTalvyError,
  talvyDiscoveryManifestSchema,
  type TalvyContext,
} from "@talvy/core";
import { createTalvyFetchHandler, createTalvyWellKnownFetchHandler } from "@talvy/core/http";
import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { createServiceApp } from "../../mcp/test/helpers/service-app.js";
import { createCardController, createTalvyClient } from "../src/index.js";

type HandlerOptions = Omit<Parameters<typeof createTalvyFetchHandler<TalvyContext>>[0], "runtime" | "getContext">;

/** Reads the caller from a header, as an app would read it from its session cookie. */
function openApp(options: HandlerOptions = {}) {
  const app = createServiceApp();
  const handler = createTalvyFetchHandler({
    ...options,
    runtime: app.runtime,
    getContext: (req) => {
      const userId = req.headers.get("x-user");
      return userId === null ? null : app.contextFor(userId);
    },
  });
  return { app, handler };
}

function post(path: string, body: unknown, headers: Readonly<Record<string, string>> = {}): Request {
  return new Request(`https://helpdesk.test${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-user": "ana", ...headers },
    body: JSON.stringify(body),
  });
}

const readCode = async (response: Response): Promise<unknown> => (await response.json()).error.code;

describe("createTalvyFetchHandler", () => {
  it("serves the whole client API with standard requests, wherever it is mounted", async () => {
    const { app, handler } = openApp({ getLiveState: () => ({ queue: "billing" }) });
    const client = createTalvyClient({
      endpoint: "https://helpdesk.test/internal/agents/v1",
      headers: { "x-user": "ana" },
      fetch: async (input, init) => handler(new Request(input, init)),
    });

    const { card, state } = await client.query("tickets", { where: { status: "open" } });
    expect(card).toMatchObject({ rows: [{ id: "t1" }], totalCount: 1 });
    expect(state).toEqual({ queue: "billing" });

    const { items } = await client.expand({ entity: "tickets", ids: ["t1"], relations: ["messages"] });
    expect(items[0]?.data).toEqual({ messages: [{ body: "Where is my money?" }, { body: "Hello?" }] });

    await client.act({ action: "sendDigest", params: { channel: "email" } });
    expect(app.services.digests).toEqual(["email"]);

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

  it("shows the current rows and a warning when nobody knows whether an approved action ran", async () => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const rows = [{ id: "c1", status: "open" }];
    const runtime = createTalvyRuntime({
      entities: [
        createSourceEntity({
          name: "cases",
          schema: z.object({ id: z.string(), status: z.string() }),
          expose: ["id", "status"],
          source: { list: async () => rows.map((row) => ({ ...row })) },
          actions: {
            close: defineAction({
              execution: "external",
              risk: "irreversible",
              params: {},
              authorize: () => true,
              execute: async () => {
                rows[0] = { id: "c1", status: "closed" };
                throw new Error("The service did it, and its answer got lost");
              },
            }),
          },
        }),
      ],
      store: createMemorySessionStore(),
    });
    const ctx: TalvyContext = { tenantId: "acme", userId: "ana", sessionId: "s1", roles: [] };
    const handler = createTalvyFetchHandler({
      runtime,
      getContext: () => ctx,
      afterActionCard: async (caller, entity) => (await runtime.query(caller, entity)).card,
    });
    const client = createTalvyClient({
      endpoint: "https://helpdesk.test/api/talvy",
      fetch: async (url, init) => handler(new Request(url, init)),
    });
    const controller = createCardController(client, (await client.query("cases")).card);

    await controller.runAction("close", { ids: ["c1"] });
    const pending = controller.getSnapshot().card.pendingConfirmation;
    const result = await runtime.confirmAction(ctx, pending?.confirmationId ?? "");

    expect(result).toMatchObject({ status: "outcome_unknown", ids: ["c1"] });
    const { card } = await client.query("cases");
    expect(card).toMatchObject({ rows: [{ id: "c1", status: "closed" }] });
    expect(card.pendingConfirmation).toBeUndefined();
    logged.mockRestore();
  });

  it("answers 401 before anything else when nobody is signed in", async () => {
    const { handler } = openApp();
    const url = "https://helpdesk.test/api/talvy";
    const requests = [
      new Request(`${url}/state`),
      new Request(`${url}/nowhere`),
      new Request(`${url}/query`, { method: "POST", headers: { origin: "https://evil.test" }, body: "{}" }),
    ];
    for (const request of requests) {
      const response = await handler(request);
      expect(response.status).toBe(401);
      expect(await readCode(response)).toBe("UNAUTHORIZED");
    }
  });

  it.each([
    { label: "its own origin (default)", headers: { origin: "https://helpdesk.test" }, options: {}, status: 200 },
    {
      label: "the origin of its Host header (default)",
      headers: { origin: "https://www.helpdesk.test", host: "www.helpdesk.test" },
      options: {},
      status: 200,
    },
    { label: "no origin (default)", headers: {}, options: {}, status: 200 },
    { label: "another origin (default)", headers: { origin: "https://evil.test" }, options: {}, status: 403 },
    { label: "an opaque origin (default)", headers: { origin: "null" }, options: {}, status: 403 },
    { label: "its own host over plain HTTP (default)", headers: { origin: "http://helpdesk.test" }, options: {}, status: 403 },
    {
      label: "an allowed origin (explicit allowlist)",
      headers: { origin: "https://admin.test" },
      options: { allowedOrigins: ["https://admin.test"] },
      status: 200,
    },
    {
      label: "unlisted same-origin (explicit allowlist)",
      headers: { origin: "https://helpdesk.test" },
      options: { allowedOrigins: ["https://admin.test"] },
      status: 403,
    },
    {
      label: "unlisted Host header origin (explicit allowlist)",
      headers: { origin: "https://www.helpdesk.test", host: "www.helpdesk.test" },
      options: { allowedOrigins: ["https://admin.test"] },
      status: 403,
    },
  ])("answers $status to a POST from $label", async ({ headers, options, status }) => {
    const { app, handler } = openApp(options);
    const response = await handler(post("/api/talvy/action", { action: "sendDigest", params: { channel: "chat" } }, headers));
    expect(response.status).toBe(status);
    expect(app.services.digests).toEqual(status === 200 ? ["chat"] : []);
  });

  it("rejects a POST without an origin when requireOrigin is set", async () => {
    const { handler } = openApp({ requireOrigin: true });
    expect((await handler(post("/api/talvy/query", { entity: "tickets" }))).status).toBe(403);
  });

  it("matches the last segment, and knows only GET and POST", async () => {
    const { handler } = openApp();
    const read = (path: string, init?: RequestInit) =>
      handler(new Request(`https://helpdesk.test${path}`, { headers: { "x-user": "ana" }, ...init }));

    expect((await read("/api/talvy/state/?verbose=1")).status).toBe(200);
    expect((await read("/state")).status).toBe(200);
    for (const response of [
      await read("/api/talvy"),
      await read("/"),
      await read("/api/talvy/query"),
      await read("/api/talvy/toString"),
      await read("/api/talvy/ui-state", { method: "DELETE" }),
      await read("/api/talvy/state", { method: "POST", body: "{}" }),
    ]) {
      expect(response.status).toBe(404);
      expect(await readCode(response)).toBe("NOT_FOUND");
    }
  });

  it("ignores the extra arguments that platforms pass to a fetch handler", async () => {
    const fetch: (req: Request, env: unknown, ctx: unknown) => Promise<Response> = openApp().handler;
    const response = await fetch(post("/api/talvy/query", { entity: "tickets" }), { DB: {} }, { waitUntil() {} });
    expect(response.status).toBe(200);
  });

  it("hides what went wrong inside the server", async () => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const { app } = openApp();
    const handler = createTalvyFetchHandler({
      runtime: app.runtime,
      getContext: () => {
        throw new Error("connect postgres://admin:hunter2@db");
      },
    });
    const response = await handler(post("/api/talvy/query", { entity: "tickets" }));
    expect(response.status).toBe(500);
    expect(await response.text()).not.toContain("hunter2");
    expect(logged).toHaveBeenCalledOnce();
    logged.mockRestore();
  });
});

describe("createTalvyWellKnownFetchHandler", () => {
  it("serves the public manifest without a session", async () => {
    const { runtime } = createServiceApp();
    const handler = createTalvyWellKnownFetchHandler({
      requireAuthForCatalog: false,
      runtime,
      name: "Helpdesk",
      endpoints: { rpc: "/api/talvy" },
    });

    const response = await handler(new Request("https://helpdesk.test/.well-known/talvy.json"));

    expect(response.headers.get("content-type")).toBe("application/json; charset=utf-8");
    expect(response.headers.get("cache-control")).toBe("public, max-age=60, stale-while-revalidate=300");
    const text = await response.text();
    expect(text).not.toMatch(/customerEmail|authorIp/);
    const manifest = talvyDiscoveryManifestSchema.parse(JSON.parse(text));
    expect(manifest).toMatchObject({ name: "Helpdesk", entities: [{ name: "tickets" }] });
    expect(manifest.actions?.map((action) => action.name)).toEqual(["sendDigest", "purgeClosed"]);
  });
});

it("keeps the receipt and retry warning when the HTTP client reads a committed failure", async () => {
  const { app, handler } = openApp();
  vi.spyOn(app.runtime.store, "invalidateRefs").mockRejectedValue(new Error("private diagnostic"));
  const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
  try {
    const client = createTalvyClient({
      endpoint: "https://helpdesk.test/api/talvy",
      headers: { "x-user": "ana" },
      fetch: async (input, init) => handler(new Request(input, init)),
    });
    const error: unknown = await client.act({ action: "sendDigest", params: { channel: "email" } })
      .catch((failure: unknown) => failure);
    expect(app.services.digests).toEqual(["email"]);
    expect(error).toMatchObject({
      code: "INTERNAL_ERROR", committed: true, receiptId: expect.stringMatching(/^rcpt_/),
      message: expect.stringContaining("Do not retry"),
    });
    expect(JSON.stringify(error)).not.toMatch(/private diagnostic|stack|cause/);
  } finally {
    logged.mockRestore();
  }
});
