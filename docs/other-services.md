# Permissions and writes in another service

Many apps don't decide everything in their own database. A permission service knows who can see what, and a supplier or a payment provider takes the orders. This guide connects both to the shop from the [Drizzle quickstart](quickstart-drizzle.md). It works the same with Prisma and with [an API instead of tables](without-an-orm.md).

This server stands for both services. Run it next to the shop.

```js
// services.mjs
import { createServer } from "node:http";

const visible = { ana: [1, 2] }; // Ana may see the desk and the lamp, and not the chair.
const orders = new Map(); // Every order, by its idempotency key.

createServer(async (req, res) => {
  const url = new URL(req.url, "http://localhost");
  const send = (status, body) => res.writeHead(status).end(JSON.stringify(body));
  if (url.pathname === "/visible") {
    console.log("Asked what", url.searchParams.get("user"), "may see");
    return send(200, visible[url.searchParams.get("user")] ?? []);
  }
  const key = req.headers["idempotency-key"];
  if (req.method === "GET") return orders.has(key) ? send(200, orders.get(key)) : send(404, {});
  const order = JSON.parse(await new Response(req).text());
  if (order.quantity > 100) return send(422, { error: "Too many" });
  if (!orders.has(key)) orders.set(key, order);
  console.log("Orders:", orders.size);
  if (order.quantity === 13) return; // It took the order, and the answer never arrives.
  send(200, order);
}).listen(4000);
```

```bash
node services.mjs
```

## Permissions

A `scope` can be async. In `talvy/entities.ts`, let `productsScope` ask the service.

```ts
// talvy/permissions.ts
import type { TalvyContext } from "@talvy/core";

export async function listVisibleProducts(ctx: TalvyContext): Promise<number[]> {
  const response = await fetch(`http://localhost:4000/visible?user=${encodeURIComponent(ctx.userId)}`, {
    signal: AbortSignal.timeout(2_000),
  });
  if (!response.ok) throw new Error(`The permission service answered ${response.status}`);
  return response.json();
}
```

```ts
// talvy/entities.ts, at the top
import type { ScopeRequest, TalvyContext } from "@talvy/core";
import { and, eq, inArray } from "drizzle-orm";
import { listVisibleProducts } from "./permissions";
```

```ts
// talvy/entities.ts, instead of productsScope
const productsScope = async (ctx: TalvyContext, table: typeof products, request: ScopeRequest) =>
  and(eq(table.orgId, ctx.tenantId), inArray(table.id, await request.once(listVisibleProducts)));
```

Reload http://localhost:3000. The chair is gone.

### How often it asks

One call to Talvy asks a scope once, however many reads it takes. An approval is a call of its own, so it asks again when the person clicks, and somebody who lost access in between can't approve.

`request.once(listVisibleProducts)` shares the answer with the other scopes of the same call. An agent can read several entities at once, and a relation has a scope too. Without `once`, each of them would ask the service. Pass it a function that you declare outside of the scope. An arrow function inside is a new question every time.

Nothing is kept between calls. If the service is slow, cache its answers in `listVisibleProducts`, and remember that a cached answer outlives a revoked permission.

### When the service fails

Access is denied. A timeout, an error or an answer of `undefined` gives a `FORBIDDEN` before Talvy reads a row. Stop `services.mjs` and reload the page to see it.

The caller only learns that the scope failed. The reason is in the log of your server. Watch for it, because to everyone else a permission service that is down looks like missing permissions.

An empty list is no failure. The caller then sees no rows.

## Writes

An action usually runs in a transaction, and an error undoes it. Nothing undoes an order that a supplier already took. Say so with `execution: "external"`.

```ts
// talvy/order-more.ts
import { defineAction, TalvyError } from "@talvy/core";
import { z } from "zod";

export const orderMore = defineAction({
  execution: "external",
  allOrNothing: true,
  risk: "irreversible",
  description: "Order more of some products from the supplier. quantity is a number from 1 to 1000",
  params: { quantity: z.number().int().min(1).max(1_000) },
  authorize: ({ ctx }) => ctx.roles.includes("admin"),
  summarize: ({ rows, params }) => `Order ${params.quantity} of ${rows.map((row) => String(row["name"])).join(", ")}`,
  execute: async ({ ids, params, idempotencyKey }) => {
    const response = await fetch("http://localhost:4000/orders", {
      method: "POST",
      headers: { "content-type": "application/json", "idempotency-key": idempotencyKey },
      body: JSON.stringify({ products: ids, quantity: params.quantity }),
      signal: AbortSignal.timeout(5_000),
    });
    // The supplier said no, so nothing happened.
    if (response.status >= 400 && response.status < 500) {
      throw new TalvyError("CONFLICT", "The supplier refused the order");
    }
    if (!response.ok) throw new Error(`The supplier answered ${response.status}`);
  },
});
```

```ts
// talvy/entities.ts, inside productsEntity
  actions: { orderMore },
```

```ts
// talvy/entities.ts, at the top
import { orderMore } from "./order-more";
```

`execute` gets no `tx`, and no database connection waits for the supplier. Ask Claude for three orders and approve each one.

```bash
claude "Order 5 more lamps"
claude "Order 500 more lamps"
claude "Order 13 more lamps"
```

| Order | What the supplier does | What `execute` does | Result |
| --- | --- | --- | --- |
| 5 | Takes it | Returns | `executed` |
| 500 | Refuses it with a 422 | Throws a `TalvyError` | A `CONFLICT` error. The page says that nothing shows that it ran |
| 13 | Takes it and never answers | Runs into its timeout, which is another error | `outcome_unknown` |

**Throw a `TalvyError` only when you know that nothing happened.** After any other error Talvy says that nobody knows, and the approval page asks the person to check. An action without approval gives the same answer to the agent.

**Say `allOrNothing: true` when the service changes every row or none.** This order holds all products in one request, so a refusal covers all of them. Leave it out when you send a request per row. The service can take the first and refuse the second, so with several rows Talvy then answers a `TalvyError` with `outcome_unknown` too, and tells what the service said.

**Set a timeout.** Talvy has none. Without `AbortSignal.timeout`, the third order would wait until your host stops the request. Pick a time that is shorter than the limit of your host.

### Find out what happened

Claude can tell you what came of an order that you approved. Ask it in the same chat, and it calls `talvy_check`, which reads the ledger and approves nothing.

| What it reads | What it means |
| --- | --- |
| `refused` | The person declined the request. It cannot run |
| `waiting`, `expired` | Nobody approved it, so nothing happened |
| `executed` | The service took it |
| `outcome_unknown` | Nobody knows |
| `no_receipt` | You approved it, and Talvy has no entry for it. The service refused it, your server stopped, or it is still running |

For the last two, ask the service. It got a key with every order, and Talvy knows the same one. For an approved action it is `rcpt_` and the id at the end of the approval link. Ask the service for it.

```bash
curl http://localhost:4000/orders --header "Idempotency-Key: rcpt_conf_..."
```

The result of an action has the key too, as its `receiptId`. So does the ledger, where Talvy keeps what happened in a session.

The key also lets the service refuse to do the same thing twice. Talvy never repeats a call on its own. To repeat one after a timeout, do it inside `execute`, where the key stays the same. A second approval has a new key, so for the service it is a new order.

### When your server dies

Talvy writes to the ledger after the service answered. If your process stops in between, for example during a deploy, **the ledger has no entry, although the order may exist**. The approval is used by then, so the page says "This request was already used". The link still has the key, so ask the service.

An action without approval gets a random key. Log it at the start of `execute` if you may need it.

## Which one to use

| Your action | Use |
| --- | --- |
| Changes rows in the database of the entity | Leave `execution` out. An error undoes it |
| Calls a service about some rows | `execution: "external"` |
| Calls a service and names no row, such as sending a report | [A standalone action](without-an-orm.md#4-add-an-action-of-the-app) |
| Does both | `execution: "external"`, and write to your database after the service answered |
