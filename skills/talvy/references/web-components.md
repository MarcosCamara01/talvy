# `<talvy-card>` and servers that aren't Next.js

`<talvy-card>` shows an entity in any page: plain HTML, Vue, Astro, Angular, Svelte. In React, use `TalvyCard` from [nextjs.md](nextjs.md) instead.

- [RPC handler for any server](#rpc-handler-for-any-server)
- [Mounting the handler](#mounting-the-handler)
- [Using the element](#using-the-element)
- [Framework notes](#framework-notes)
- [Custom views](#custom-views)
- [WebMCP without React](#webmcp-without-react)

## RPC handler for any server

`@talvy/next` only runs inside Next.js. Everywhere else, this file does the same job on top of the standard `Request` and `Response`.

```ts
// src/talvy/http.ts
import {
  TALVY_SOURCE_HEADER,
  TALVY_WEBMCP_SOURCE,
  talvyActionRequestSchema,
  talvyConfirmRequestSchema,
  talvyExpandRequestSchema,
  talvyQueryRequestSchema,
  talvyUiStateRequestSchema,
} from "@talvy/client/protocol";
import { isTalvyError, TalvyError, type ActionExecutionResult, type TalvyContext } from "@talvy/core";
import type { z } from "zod";
import { getTalvyContext } from "./context";
import { talvyRuntime } from "./runtime";

export async function handleTalvyRequest(req: Request): Promise<Response> {
  try {
    return Response.json(await dispatch(req));
  } catch (error) {
    if (isTalvyError(error)) return Response.json(error.toPublicJson(), { status: error.httpStatus });
    console.error("Talvy request failed", error);
    return Response.json(
      { error: { code: "INTERNAL_ERROR", message: "Internal server error" } },
      { status: 500 },
    );
  }
}

async function dispatch(req: Request): Promise<unknown> {
  const ctx = await getTalvyContext(req);
  if (ctx === null) throw new TalvyError("UNAUTHORIZED", "Authentication required");
  const route = new URL(req.url).pathname.split("/").at(-1);
  if (req.method === "GET" && route === "ui-state") return { uiState: await talvyRuntime.store.getUiState(ctx) };
  if (req.method !== "POST") throw new TalvyError("NOT_FOUND", "Unknown Talvy route");
  // Browsers attach the session cookie on their own, so refuse posts from other sites.
  if (!isSameOrigin(req)) throw new TalvyError("FORBIDDEN", "Cross-origin request rejected");

  // Browser agents mark their calls with this header. Everything else is a person clicking.
  const actor = req.headers.get(TALVY_SOURCE_HEADER) === TALVY_WEBMCP_SOURCE ? "agent" : "human";
  const body: unknown = await req.json().catch(() => null);

  switch (route) {
    case "query": {
      const { entity, params } = parse(talvyQueryRequestSchema, body);
      const { card, sqlQueries } = await talvyRuntime.query(ctx, entity, params, { actor });
      return { card, sqlQueries };
    }
    case "expand": {
      const { entity, ...input } = parse(talvyExpandRequestSchema, body);
      const { relations, items, sqlQueries, truncated } = await talvyRuntime.expand(ctx, entity, input);
      return { entity, relations, items, sqlQueries, ...(truncated && { truncated }) };
    }
    case "action": {
      const { entity, action, ...input } = parse(talvyActionRequestSchema, body);
      return withFreshCard(ctx, await talvyRuntime.executeAction(ctx, entity, action, input, { actor }));
    }
    case "confirm": {
      const { confirmationId } = parse(talvyConfirmRequestSchema, body);
      return withFreshCard(ctx, await talvyRuntime.confirmAction(ctx, confirmationId));
    }
    case "ui-state": {
      const { key, value } = parse(talvyUiStateRequestSchema, body);
      const { store } = talvyRuntime;
      return { uiState: await (value === undefined ? store.deleteUiState(ctx, key) : store.setUiState(ctx, key, value)) };
    }
    default:
      throw new TalvyError("NOT_FOUND", "Unknown Talvy route");
  }
}

// Without a card in the response, the page keeps showing the rows from before the action.
async function withFreshCard(ctx: TalvyContext, result: ActionExecutionResult) {
  if (result.status !== "executed") return { result };
  const { card } = await talvyRuntime.query(ctx, result.entity, {}, { actor: "human", recordUiEvent: false });
  return { result, card };
}

function isSameOrigin(req: Request): boolean {
  const origin = req.headers.get("origin");
  if (origin === null) return true;
  const host = req.headers.get("host") ?? new URL(req.url).host;
  return URL.canParse(origin) && new URL(origin).host === host;
}

function parse<T>(schema: z.ZodType<T>, body: unknown): T {
  const result = schema.safeParse(body);
  if (!result.success) throw new TalvyError("INVALID_INPUT", "Invalid request body");
  return result.data;
}
```

## Mounting the handler

```ts
// src/server.ts
import { createDiscoveryManifest } from "@talvy/core";
import { Hono } from "hono";
import { handleTalvyRequest } from "./talvy/http";
import { talvyRuntime } from "./talvy/runtime";

const manifest = createDiscoveryManifest(talvyRuntime, {
  name: "Acme Catalog",
  endpoints: { rpc: "/api/talvy" },
});

export const app = new Hono();
app.all("/api/talvy/*", (c) => handleTalvyRequest(c.req.raw));
app.get("/.well-known/talvy.json", () => Response.json(manifest));
```

In Astro, add `src/pages/api/talvy/[...path].ts` with `export const prerender = false` and `export const ALL: APIRoute = ({ request }) => handleTalvyRequest(request)`.

An MCP route works the same way. `createTalvyMcpHttpHandler` from [mcp-webmcp.md](mcp-webmcp.md) also takes a `Request` and returns a `Response`.

**Vite dev proxy:** write `proxy: { "/api": { target: "http://localhost:3000", changeOrigin: false } }`. The short form `"/api": "http://localhost:3000"` rewrites the `Host` header, so every card gets a 403. Proxy `/.well-known` too if you use WebMCP.

## Using the element

```html
<talvy-card entity="products"></talvy-card>
<script type="module" src="/src/cards.ts"></script>
```

```ts
// src/cards.ts
import "@talvy/client"; // Defines <talvy-card>
import "./products-card";
```

The import needs a bundler such as Vite. It is safe to import during server rendering, where it does nothing.

| | Name | Use |
| --- | --- | --- |
| Attribute | `entity` | Load this entity when the element connects |
| Attribute | `endpoint` | RPC base URL, default `/api/talvy` |
| Property | `card` | Read the current card, or show one you already have |
| Property | `client` | Share a `createTalvyClient({ headers })` between cards |
| Event | `talvy-card-change` | `event.detail.card` is the new card |
| Event | `talvy-telemetry` | `event.detail.telemetry` counts SQL queries and clicks that needed no model |

- Without a custom view it renders a table, plus a Confirm button when an action waits for approval. It has no other buttons.
- There is no attribute for filters. Run the query yourself and assign the result: `el.card = (await client.query("products", { status: "active" })).card`.
- `entity` is read once. To show another entity in the same element, set `el.card = null` first.
- In TypeScript, use `document.querySelector<TalvyCardElementInstance>("talvy-card")`. The type comes from `@talvy/client`.

## Framework notes

| Framework | Setup | Passing a card |
| --- | --- | --- |
| Vue | `vue({ template: { compilerOptions: { isCustomElement: (tag) => tag === "talvy-card" } } })` in `vite.config.ts` | `<talvy-card :card.prop="card" @talvy-card-change="onChange" />` |
| Angular | `schemas: [CUSTOM_ELEMENTS_SCHEMA]` in the component | `<talvy-card [card]="card" (talvy-card-change)="onChange($event)">` |
| Astro | `<script>import "../cards";</script>` in the page | Set `el.card` from that script |

Angular types `$event` as `Event`. Declare `onChange(event: Event)` and read `(event as CustomEvent<TalvyCardChangeDetail>).detail.card`. The type comes from `@talvy/client`.

## Custom views

Register a view to add buttons and your own layout. The function runs again on every change with an empty container.

```ts
// src/products-card.ts
import { isActionAvailable, registerTalvyView } from "@talvy/client";
import { z } from "zod";

const rowSchema = z.object({ id: z.number(), name: z.string(), status: z.string() });

registerTalvyView("products", (container, { card, busy, error, patchQuery, runAction, confirmAction }) => {
  // Failed calls come back in `error`, so there is nothing to handle here.
  const run = (call: Promise<unknown>) => void call.catch(() => undefined);

  const button = (label: string, onClick: () => void) => {
    const el = document.createElement("button");
    el.textContent = label;
    el.disabled = busy;
    el.addEventListener("click", onClick);
    return el;
  };

  const style = document.createElement("style");
  style.textContent = "li { display: flex; gap: 1rem } [role=alert] { color: crimson }";
  container.append(style);

  if (error !== null) {
    const alert = document.createElement("p");
    alert.setAttribute("role", "alert");
    alert.textContent = error;
    container.append(alert);
  }

  const pending = card.pendingConfirmation;
  if (pending !== undefined) {
    const notice = document.createElement("p");
    notice.append(
      pending.summary,
      button("Confirm", () => run(confirmAction(pending.confirmationId))),
      button("Cancel", () => run(patchQuery({}))),
    );
    container.append(notice);
  }

  const list = document.createElement("ul");
  for (const raw of card.rows) {
    const row = rowSchema.parse(raw);
    const item = document.createElement("li");
    item.append(`${row.name} (${row.status})`);
    // Ask about the row as it came. The schema above drops `_actions`.
    if (isActionAvailable(raw, "archive")) {
      item.append(
        button("Archive", () =>
          run(runAction("archive", { ids: [row.id], params: { reason: "Archived from card" } })),
        ),
      );
    }
    list.append(item);
  }
  container.append(button("Cheapest first", () => run(patchQuery({ orderBy: "priceCents:asc" }))), list);
  if (card.hasMore) {
    container.append(button("Next page", () => run(patchQuery({ offset: (card.offset ?? 0) + card.count }))));
  }
});
```

- **Never put row data in `innerHTML`.** Rows contain text written by users. `append` and `textContent` are safe.
- **Always render `pendingConfirmation`,** or irreversible actions can't be approved from the page.
- **An action replaces the card, including its query.** While an irreversible action waits, the card holds only the affected rows. After it ran, the card shows what the server sent back. If your view has filters, keep them in a variable outside the view function and pass them to `patchQuery` after the action and on Cancel.
- The view lives in a shadow root, so page CSS doesn't reach it. Add a `<style>` as above, use CSS variables, or set `el.part` and style it with `talvy-card::part(name)`.
- To use a framework component, mount it into `container` and return a function that unmounts it.
- To tell the assistant what a person picked, call `client.setUiState("products.selected", ids)`. The next chat message carries it, as described in [nextjs.md](nextjs.md#selections-the-agent-can-see).

## WebMCP without React

Read [the WebMCP section](mcp-webmcp.md#webmcp) first. If the page already shows a card for the entity, it can show the approval too:

```ts
// src/webmcp.ts
import { createTalvyClient, type TalvyCardElementInstance } from "@talvy/client";
import { registerTalvyWebMcp } from "@talvy/client/webmcp";

const cardsOf = (entity: string) =>
  [...document.querySelectorAll<TalvyCardElementInstance>("talvy-card")].filter((el) => el.card?.entity === entity);

// Cards don't notice what an agent changes. The response to an executed action has a fresh card, so show that.
const client = createTalvyClient({
  fetch: async (input, init) => {
    const response = await fetch(input, init);
    if (response.ok && String(input).endsWith("/action")) {
      const { card } = await response.clone().json();
      for (const el of card ? cardsOf(card.entity) : []) {
        // Leave a card alone while it waits for approval.
        if (!el.card?.pendingConfirmation) el.card = card;
      }
    }
    return response;
  },
});

registerTalvyWebMcp({
  client,
  onConfirmationRequired: (pending) => {
    const [el] = cardsOf(pending.entity);
    if (!el?.card) return console.warn("No card on this page can show the approval", pending);
    el.card = { ...el.card, pendingConfirmation: pending };
    el.scrollIntoView();
  },
}).catch((error: unknown) => console.error("WebMCP registration failed", error));
```

If agents can reach entities that have no card on the page, build a small dialog that shows `pending.summary` and calls `client.confirm(pending.confirmationId)` on click.
