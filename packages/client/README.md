# @talvy/client

The browser side of [Talvy](https://www.npmjs.com/package/@talvy/core). It queries entities and runs or stages actions with plain requests to your server, so a click never costs a model call. Irreversible action approvals never go through the built-in RPC endpoint (which always returns `403 FORBIDDEN`) and require a dedicated server-rendered HTML confirmation page, such as `/approvals/<id>`. It also provides the `<talvy-card>` element, WebMCP tools, `window.talvy` browser composition, and zero-backend client actions.

```bash
npm install @talvy/client
```

It calls the routes from `@talvy/next`, by default at `/api/talvy`. On any other server, `createTalvyFetchHandler` from `@talvy/core/http` serves the same routes.

```ts
// src/archive-cheapest.ts
import { createTalvyClient } from "@talvy/client";

const client = createTalvyClient();

const { card } = await client.query("products", { status: "active", orderBy: "priceCents:asc", limit: 1 });
console.log(card.rows, card.totalCount, card.hasMore);

const { result } = await client.act({
  entity: "products",
  action: "archive",
  ids: card.ids,
  params: { reason: "Discontinued" },
});
if (result.status === "awaiting_human_confirmation") {
  console.log(result.confirmation.summary); // Show this to a person. Nothing has changed yet.
  console.log("/approvals/" + encodeURIComponent(result.confirmation.confirmationId));
}
```

## Cards and browser agents in any page

```html
<talvy-card entity="products"></talvy-card>
<script type="module" src="/src/cards.ts"></script>
```

```ts
// src/cards.ts
import { registerTalvyWebMcp, type TalvyCardElementInstance } from "@talvy/client"; // Defines <talvy-card>

// Offers the entities to agents built into the browser, as typed WebMCP tools.
const { supported, registeredTools } = await registerTalvyWebMcp({
  // An agent can't approve its own request, so the card asks the person.
  onConfirmationRequired: (pending) => {
    const element = document.querySelector<TalvyCardElementInstance>("talvy-card");
    if (element?.card) element.card = { ...element.card, pendingConfirmation: pending };
  },
});
console.log(supported, registeredTools);
```

- The card shows a table, and a review link when an action waits for approval. `registerTalvyView(entity, render)` replaces the table with your own markup. In React, use `@talvy/react`.
- WebMCP reads `/.well-known/talvy.json`, which `@talvy/next` and `@talvy/core/http` can serve. Browsers without WebMCP get `supported: false` and nothing else happens.
- In a React effect, pass the `signal` of an `AbortController` and abort it in the cleanup.

## Client-side actions without a backend

Expose typed JavaScript actions directly to WebMCP (`document.modelContext`) and automated browsers (`window.talvy`) without a server or discovery endpoint.

```ts
// src/calculator-actions.ts
import { defineClientAction, registerClientActions } from "@talvy/client";
import { z } from "zod";

const add = defineClientAction({
  name: "add",
  description: "Add two numbers and return their sum",
  readOnly: true,
  inputSchema: z.object({ a: z.number(), b: z.number() }),
  execute: ({ a, b }) => ({ sum: a + b }),
});

const registration = await registerClientActions([add], {
  name: "Calculator",
});
console.log(registration.kind, registration.registeredActions);
```

In standard human browsers where `navigator.webdriver !== true` and WebMCP is absent, `registerClientActions` returns `{ kind: "inactive", reason: "not-webdriver" }` without modifying the DOM. Pass `actions` to `registerStaticTalvyBrowser` to combine client actions with a static site index.

## Exports

| Name | Use |
| --- | --- |
| `createTalvyClient({ endpoint, headers })` | `query`, `expand`, `act`, `setUiState`, `getUiState`, `flushUiState`, `subscribe`, plus `confirm` for custom transports only (the built-in RPC `/confirm` route always returns `403 FORBIDDEN`) |
| `createCardController(client, card)` | The state of one card, for frameworks without a Talvy package |
| `isActionAvailable(row, action)` | Whether the server says that the action applies to this row |
| `defineClientAction(config)` | Defines a typed client action with a strict Zod `inputSchema`, `readOnly` or `destructive` metadata, and a pure-JSON `execute` handler |
| `registerClientAction(action, options)` | Registers one client action on WebMCP or `window.talvy` without a backend |
| `registerClientActions(actionsOrConfig, options)` | Registers multiple client actions from an array or config object without a backend |
| `createClientActionRegistry(initialActions)` | Creates an isolated in-memory registry for client actions |
| `createClientActionsFetch(options)` | In-memory Fetch wrapper executing client actions over `/__talvy_client__/action` |
| `registerStaticTalvyBrowser(options)` | Zero-overhead static-site loader wiring WebMCP or `window.talvy` to `/talvy/index.json` and optional `actions` only in automated or WebMCP browsers |
| `registerTalvyAgentSurface(options)` | Automated-browser `window.talvy` API and optional zero-input interface with live `refresh()` on SPA sign-in or sign-out. Composes with `registerStaticTalvyBrowser` and `registerClientActions` on one document host |
| `createStaticTalvyFetch(options)` | In-memory Fetch wrapper executing static Talvy queries over `/talvy/index.json` and lazy `.md` fetches |
| `@talvy/client/protocol` | Zod schemas of every request and response |
| `@talvy/client/webmcp` | `registerTalvyWebMcp` without the element |

ESM only. Needs Zod 4.5 or later. For the full guide, run `npx @talvy/cli skill print references/web-components.md`.
