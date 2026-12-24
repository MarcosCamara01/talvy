import { isTalvyError, talvyDiscoveryManifestSchema, type TalvyContext } from "@talvy/core";
import { createTalvyFetchHandler, createTalvyWellKnownFetchHandler } from "@talvy/core/http";
import { describe, expect, it, vi } from "vitest";
import { createServiceApp } from "../../mcp/test/helpers/service-app.js";
import { createTalvyClient } from "../src/index.js";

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
    const { result } = await client.confirm(staged.confirmation.confirmationId);
    expect(result).toMatchObject({ status: "executed", data: { purged: 1 } });
    const again: unknown = await client.confirm(staged.confirmation.confirmationId).catch((error: unknown) => error);
    expect(isTalvyError(again) && again.code).toBe("CONFIRMATION_CONSUMED");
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
    { label: "its own origin", headers: { origin: "https://helpdesk.test" }, status: 200 },
    { label: "the origin of its Host header", headers: { origin: "https://www.helpdesk.test", host: "www.helpdesk.test" }, status: 200 },
    { label: "an allowed origin", headers: { origin: "https://admin.test" }, status: 200 },
    { label: "no origin", headers: {}, status: 200 },
    { label: "another origin", headers: { origin: "https://evil.test" }, status: 403 },
    { label: "an opaque origin", headers: { origin: "null" }, status: 403 },
    { label: "its own host over plain HTTP", headers: { origin: "http://helpdesk.test" }, status: 403 },
  ])("answers $status to a POST from $label", async ({ headers, status }) => {
    const { app, handler } = openApp({ allowedOrigins: ["https://admin.test"] });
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
