# Talvy outside Next.js

You serve Talvy from any server that works with the standard `Request` and `Response`. The example is [Hono](https://hono.dev) on Node.js. [Express](#express) needs one more line.

## 1. Write the entities

In a project that already has a server, start with `init`. For an empty one, make it first.

```bash
mkdir tasks && cd tasks
npm init --yes
npm pkg set type=module
npm install hono @hono/node-server
npm install --save-dev tsx
```

```bash
npx @talvy/cli init --source
npm install @modelcontextprotocol/sdk @talvy/client @talvy/core @talvy/mcp zod
```

`--source` starts from three sample tasks. [Talvy without an ORM](without-an-orm.md#3-read-from-the-api) replaces them with calls to your API. If your app has Drizzle tables or Prisma models, leave the flag out and `init` writes an entity for each one.

For Hono and Express, `init` generates `talvy/routes.ts`. Mount the exported `talvyRoutes` or use the manual setup below. It also leaves `talvy/register-views.ts`, for pages with a `<talvy-card>` element. Delete it if you have no pages.

## 2. Say who is signed in

```ts
// talvy/context.ts
import type { TalvyContext } from "@talvy/core";

export async function getTalvyContext(_req: { headers: Headers }): Promise<TalvyContext | null> {
  // Read your own session here before you deploy. This keeps the app closed until then.
  if (process.env.NODE_ENV === "production") return null;
  return { tenantId: "acme", userId: "ana", sessionId: "demo", roles: ["admin"] };
}
```

Returning `null` answers `401` on authenticated-only runtimes. On hybrid runtimes with `access: "public"` entities or actions, returning `null` serves only the public subset when no `Authorization` header was sent, while any invalid `Authorization` header returns `401`. Take the caller from a cookie or a token on the request, never from its body.

## 3. Mount the handlers

```ts
// server.ts
import { serve } from "@hono/node-server";
import { createTalvyFetchHandler, createTalvyWellKnownFetchHandler } from "@talvy/core/http";
import { createTalvyMcpHttpHandler } from "@talvy/mcp";
import { Hono } from "hono";
import { getTalvyContext } from "./talvy/context";
import { getMcpContext } from "./talvy/mcp-context";
import { talvyRuntime } from "./talvy/runtime";

const pages = createTalvyFetchHandler({
  runtime: talvyRuntime,
  getContext: getTalvyContext,
  // The rows that a card shows after an action ran.
  afterActionCard: async (ctx, entity) => (await talvyRuntime.query(ctx, entity, {}, { recordUiEvent: false })).card,
});

const agents = createTalvyMcpHttpHandler({
  name: "tasks",
  version: "1.0.0",
  runtime: talvyRuntime,
  getContext: getMcpContext,
});

const manifest = createTalvyWellKnownFetchHandler({
  runtime: talvyRuntime,
  getContext: getTalvyContext,
  name: "Tasks",
  endpoints: { rpc: "/api/talvy", mcp: "/api/mcp" },
});

const app = new Hono();
app.all("/api/talvy/*", (c) => pages(c.req.raw));
// A GET would hold a stream open on which nothing ever arrives.
app.all("/api/mcp", (c) => (c.req.method === "POST" ? agents(c.req.raw) : c.body(null, 405)));
app.get("/.well-known/talvy.json", (c) => manifest(c.req.raw));

serve({ fetch: app.fetch, port: 3000 });
```

```bash
npx tsx server.ts
```

| Path | Who calls it |
| --- | --- |
| `/api/talvy/*` | The cards on your pages, through `@talvy/client` or `@talvy/react`. The last part of the path is the call, such as `query` |
| `/api/mcp` | Claude, Cursor and other MCP clients |
| `/.well-known/talvy.json` | Signed-in agents that need to know what the app offers. It has the names of entities, fields and actions, and never a row |

Try each one from a second terminal (pass your session cookie or bearer token once auth is wired):

```bash
curl http://localhost:3000/api/talvy/query --json '{"entity":"tasks","params":{"status":"open"}}'
curl http://localhost:3000/.well-known/talvy.json
claude mcp add --transport http tasks http://localhost:3000/api/mcp --header "Authorization: Bearer $TOKEN"
claude "Which tasks are open?"
```

## 4. Let people approve

An irreversible action waits for a person, so your app needs a page for that. In Next.js, `init` writes one. This is the same in plain HTML.

```ts
// approvals.ts
import { isTalvyError } from "@talvy/core";
import { validateOrigin } from "@talvy/core/http";
import { Hono } from "hono";
import { html } from "hono/html";
import { getTalvyContext } from "./talvy/context";
import { talvyRuntime } from "./talvy/runtime";

export const approvals = new Hono();

approvals.get("/:id", async (c) => {
  const ctx = await getTalvyContext(c.req.raw);
  const request = ctx === null ? null : await talvyRuntime.store.getConfirmation(ctx, c.req.param("id"));
  if (request === null) return c.notFound();
  // Under "no-referrer", which Helmet and others send, browsers hide where the form comes from and validateOrigin refuses it.
  return c.html(html`<meta name="referrer" content="same-origin">
    <form method="post"><p>${request.summary}</p><button name="decision" value="approve">Approve</button>
      <button name="decision" value="refuse">Refuse</button></form>`);
});

approvals.post("/:id", async (c) => {
  const ctx = await getTalvyContext(c.req.raw);
  if (ctx === null) return c.notFound();
  // Browsers send the cookie of your site from other sites too. Pass allowedOrigins here as well if you need it below.
  if (!validateOrigin(c.req.raw)) return c.text("This request came from another site.", 403);
  const id = c.req.param("id");
  const { decision } = await c.req.parseBody();
  if (decision === "refuse") {
    const { note } = await talvyRuntime.cancelConfirmation(ctx, id);
    return c.text(note);
  }
  if (decision !== "approve") return c.text("Choose Approve or Refuse.", 400);
  try {
    const result = await talvyRuntime.confirmAction(ctx, id);
    switch (result.status) {
      case "executed":
        return c.text("Approved and done.");
      case "outcome_unknown":
        return c.text("Nobody knows whether this was done. Check the record before you try again.");
      case "guard_rejected":
        if ((await talvyRuntime.checkApproval(ctx, id)).status === "waiting") await talvyRuntime.cancelConfirmation(ctx, id);
        return c.text(`Not done. ${result.reason}`);
      default:
        return c.text("Not done.");
    }
  } catch (error) {
    if (!isTalvyError(error)) throw error;
    if ("committed" in error && error.committed === true) return c.text(error.message, 500);
    const { status, note } = await talvyRuntime.checkApproval(ctx, id);
    return c.text(status === "waiting" ? `Not done. ${error.message}` : note, 409);
  }
});
```

Mount it in `server.ts`, and tell agents where it is.

```ts
// server.ts, at the top
import { approvals } from "./approvals";
```

```ts
// server.ts, inside createTalvyMcpHttpHandler
  approvalUrl: (id) => `${process.env.APP_URL ?? "http://localhost:3000"}/approvals/${id}`,
```

```ts
// server.ts, above serve
app.route("/approvals", approvals);
```

The page only finds requests of the same `tenantId`, `userId` and `sessionId`. Once agents sign in with [a token of their own](mcp-and-chatgpt.md#a-token-for-claude-and-cursor), give both the same three.

## Behind a proxy

A browser sends the calling origin in the `Origin` header. The HTTP RPC handler (`createTalvyFetchHandler`) rejects untrusted cross-origin `POST` requests with `403 FORBIDDEN` because browsers attach your site's cookies automatically. `createTalvyMcpHttpHandler` also checks `Origin`, `Referer`, and cross-site `Sec-Fetch-Site` on both `POST` and `GET` requests, returning `403 FORBIDDEN` on untrusted origins.

When a reverse proxy such as nginx or a load balancer terminates TLS, the server sees plain HTTP and computes its own origin as `http://tasks.example.com` instead of `https://tasks.example.com`. Browser requests then fail with `Cross-origin request rejected`. Configure `allowedOrigins` with your public origin on both `createTalvyFetchHandler` and `createTalvyMcpHttpHandler` (and pass the same list to `validateOrigin` on approval `POST` routes).

```ts
// server.ts, inside createTalvyFetchHandler and createTalvyMcpHttpHandler
  allowedOrigins: ["https://tasks.example.com"],
```

You can test both results without a proxy:

```bash
curl http://localhost:3000/api/talvy/query --json '{"entity":"tasks","params":{}}' \
  --header "Host: tasks.example.com" --header "Origin: https://tasks.example.com"
```

- Write the scheme and the host, without a path. Include the port unless it is the default port for that scheme.
- When `allowedOrigins` is configured, Talvy treats it as an exclusive allowlist and does not fall back to the request `Host` header. That blocks DNS rebinding behind a TLS-terminating proxy.
- List only sites that you control. Every listed origin can act as whoever is signed in on yours.
- `allowedOrigins` does not add CORS headers. A page on another domain still needs CORS headers from your server.
- Non-browser MCP clients that omit the `Origin` header continue to work on `createTalvyMcpHttpHandler` by default. Set `requireOrigin: true` only if you want to reject non-`GET` MCP requests that omit `Origin`. Keep MCP `getContext` accepting only verified agent tokens, never browser cookies.

## Express

Express has its own request and response. `getRequestListener` from `@hono/node-server` turns them into the standard ones, and the rest stays the same.

```ts
// server-express.ts
import { getRequestListener } from "@hono/node-server";
import { createTalvyFetchHandler } from "@talvy/core/http";
import express from "express";
import { getTalvyContext } from "./talvy/context";
import { talvyRuntime } from "./talvy/runtime";

const pages = createTalvyFetchHandler({ runtime: talvyRuntime, getContext: getTalvyContext });

const app = express();
// Above express.json(), which would read the body first.
app.use("/api/talvy", getRequestListener(pages));

app.listen(3000);
```

## Before you deploy

- Read your own session in `talvy/context.ts`.
- With `--source`, the sessions are in the memory of one process, and a restart loses the approvals that wait. [Replace the store](without-an-orm.md#before-you-deploy).
- Set `APP_URL`, so that the approval links point to your site.
