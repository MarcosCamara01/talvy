# Talvy without an ORM

You connect agents to an app whose data comes from an API or a service, and that has no Drizzle tables or Prisma models. The example is a Next.js app in front of a task API. For another server, read [Talvy outside Next.js](other-servers.md) too.

## 1. Write the files

```bash
npx @talvy/cli init --source
npm install @modelcontextprotocol/sdk @talvy/client @talvy/core @talvy/mcp @talvy/next @talvy/react zod
```

`init --source` writes the same routes, card and approval page as in an app with tables. Its entity has three sample rows, so you can see it work before you connect anything.

Say who is signed in. For this guide, everyone on your machine is Ana from Acme.

```ts
// talvy/context.ts
import type { TalvyContext } from "@talvy/core";

type GetTalvyContext = (req: { headers: Headers }) => Promise<TalvyContext | null>;

export const getTalvyContext: GetTalvyContext = async () => {
  // Read your own session here before you deploy. This keeps the app closed until then.
  if (process.env.NODE_ENV === "production") return null;
  return { tenantId: "acme", userId: "ana", sessionId: "demo", roles: ["admin"] };
};
```

```tsx
// app/page.tsx
import { StarterCard } from "@/components/talvy/StarterCard";

export default function Page() {
  return <StarterCard />;
}
```

```bash
npm run dev
```

http://localhost:3000 shows the sample tasks.

## 2. Start an API

This one stands for yours. It needs no packages. Skip it if you connect your own.

```js
// task-api.mjs
import { createServer } from "node:http";

const tasks = [
  { id: "1", tenant: "acme", title: "Send the invoice", status: "open", note: "Ana is late again" },
  { id: "2", tenant: "acme", title: "Call the printer", status: "open", note: "Ask for a discount" },
  { id: "3", tenant: "globex", title: "Launch the rocket", status: "open", note: "Secret" },
];
const answers = new Map(); // What it answered to each idempotency key.

function answer(method, url, key) {
  const [, resource, id, verb] = url.pathname.split("/");
  const visible = tasks.filter((task) => task.tenant === url.searchParams.get("tenant"));
  if (method === "GET" && resource === "tasks" && id === undefined) {
    const { status, sort = "id", desc, limit = 100, offset = 0 } = Object.fromEntries(url.searchParams);
    const items = visible
      .filter((task) => status === undefined || task.status === status)
      .sort((a, b) => a[sort].localeCompare(b[sort]) * (desc === "true" ? -1 : 1));
    return [200, { items: items.slice(Number(offset), Number(offset) + Number(limit)), total: items.length }];
  }
  const task = visible.find((item) => item.id === id);
  if (method === "GET" && resource === "tasks") return task ? [200, task] : [404, {}];
  if (answers.has(key)) return answers.get(key);
  if (method === "POST" && verb === "complete") {
    if (task?.status !== "open") return [409, {}];
    task.status = "done";
    return [200, task];
  }
  if (method === "POST" && resource === "reports") {
    console.log(`Emailed a report to ${url.searchParams.get("to")}`);
    return [200, {}];
  }
  return [404, {}];
}

createServer((req, res) => {
  const key = req.headers["idempotency-key"];
  const [status, body] = answer(req.method, new URL(req.url, "http://localhost"), key);
  if (key !== undefined) answers.set(key, [status, body]);
  res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
}).listen(4000);
```

```bash
node task-api.mjs
```

## 3. Read from the API

```ts
// talvy/entities.ts
import { createSourceEntity, defineAction, TalvyError, type TalvyContext } from "@talvy/core";
import { z } from "zod";

const API = process.env.TASK_API_URL ?? "http://localhost:4000";

async function callApi(path: string, params: Record<string, string>, init?: RequestInit) {
  const response = await fetch(`${API}${path}?${new URLSearchParams(params)}`, {
    ...init,
    signal: AbortSignal.timeout(5_000),
  });
  if (response.ok) return response.json();
  // The API refused, so nothing happened. After a 5xx or a timeout, nobody knows.
  if (response.status < 500) throw new TalvyError("CONFLICT", `The task API refused with ${response.status}`);
  throw new Error(`The task API answered ${response.status}`);
}

export const tasksEntity = createSourceEntity({
  name: "tasks",
  description: "Things to do, open or done",
  schema: z.object({
    id: z.string(),
    title: z.string(),
    status: z.enum(["open", "done"]),
  }),
  expose: ["id", "title", "status"],
  filters: {
    title: ["eq", "contains"],
    status: ["eq"],
  },
  scope: (ctx: TalvyContext) => ({ tenant: ctx.tenantId }),
  source: {
    list: async ({ scope }) => (await callApi("/tasks", scope)).items,
  },
  actions: {
    complete: defineAction({
      risk: "reversible",
      description: "Mark one open task as done",
      params: {},
      available: ({ row }) => row["status"] === "open",
      authorize: ({ ctx }) => ctx.roles.includes("admin"),
      guard: ({ rows }) => (rows.length === 1 ? { ok: true } : { ok: false, reason: "Complete one task at a time." }),
      execute: async ({ ctx, ids: [id], idempotencyKey }) => {
        await callApi(`/tasks/${id}/complete`, { tenant: ctx.tenantId }, {
          method: "POST",
          headers: { "idempotency-key": idempotencyKey },
        });
      },
    }),
  },
});
```

- **`list` returns every task that the caller may read.** Talvy filters, sorts and pages them in memory. That is fine for a few hundred rows.
- **`scope` says whose rows those are, and you apply it.** `list` gets what `scope` returned. With a database, Talvy adds the scope to the query itself. Here it can't check that your API used it.
- **`expose` still decides what leaves the server.** The API sends `note`, and no agent ever sees it.
- **Nothing undoes what an API did.** After a timeout nobody knows whether it completed the task, and Talvy says so with `outcome_unknown`. Throw a `TalvyError` only when the API refused. [Permissions and writes in another service](other-services.md#writes) explains the rest.
- **One task at a time.** Agents can pass several ids, and the API could complete the first task and refuse the second. The `guard` rules that out. If your API takes a list, send all `ids` in one call instead and set `allOrNothing: true`.

Reload http://localhost:3000. Two tasks of Acme take the place of the sample rows.

Now connect an agent with a bearer token recognized by `getMcpContext`:

```bash
claude mcp add --transport http tasks http://localhost:3000/api/mcp --header "Authorization: Bearer $TOKEN"
claude "Which tasks are open? Mark the invoice one as done"
```

## 4. Add an action of the app

Some actions belong to no row, such as sending a report. Define them on their own.

```ts
// talvy/actions.ts
import { defineStandaloneAction, TalvyError } from "@talvy/core";
import { z } from "zod";

const API = process.env.TASK_API_URL ?? "http://localhost:4000";

export const sendReport = defineStandaloneAction({
  risk: "irreversible",
  description: "Email the open tasks to somebody. to is an email address",
  params: { to: z.email() },
  authorize: ({ ctx }) => ctx.roles.includes("admin"),
  summarize: ({ params }) => `Email the open tasks to ${params.to}`,
  execute: async ({ ctx, params, idempotencyKey }) => {
    const query = new URLSearchParams({ tenant: ctx.tenantId, to: params.to });
    const response = await fetch(`${API}/reports?${query}`, {
      method: "POST",
      headers: { "idempotency-key": idempotencyKey },
      signal: AbortSignal.timeout(5_000),
    });
    if (response.ok) return;
    if (response.status < 500) throw new TalvyError("CONFLICT", `The task API refused with ${response.status}`);
    throw new Error(`The task API answered ${response.status}`);
  },
});
```

Register it in the runtime. Its key there is the name that agents use.

```ts
// talvy/runtime.ts, at the top
import { sendReport } from "./actions";
```

```ts
// talvy/runtime.ts, inside createTalvyRuntime
  actions: { sendReport },
```

```bash
claude "Email the open tasks to boss@example.com"
```

Claude answers with a link, because `risk: "irreversible"` waits for a person. Nothing leaves until you open the link and approve it. A standalone action is always external, so it needs no `execution`.

## 5. Let the API filter

With thousands of rows, don't load them all. Replace `list` with `query`, which gets the filters, the order and the page.

```ts
// talvy/entities.ts, inside tasksEntity
  source: {
    query: async ({ scope, where, orderBy, limit, offset }) => {
      const status = where.find(({ field }) => field === "status")?.value;
      const { items, total } = await callApi("/tasks", {
        ...scope,
        ...(status === undefined ? {} : { status: String(status) }),
        sort: orderBy.field,
        desc: String(orderBy.direction === "desc"),
        limit: String(limit),
        offset: String(offset),
      });
      return { rows: items, totalCount: total };
    },
    byIds: async ({ scope, ids }) => {
      const { items } = await callApi("/tasks", scope);
      return items.filter((task: { id: string }) => ids.includes(task.id));
    },
  },
```

The API can filter by status and not by title, so `filters` has to say so.

```ts
// talvy/entities.ts, inside tasksEntity
  filters: { status: ["eq"] },
```

- **`{ rows, totalCount }` is a promise that the API applied everything.** Talvy checks the rows against each `eq` filter and the page size, and answers with an error when they don't fit. It can't check a `contains` filter or the order. `{ rows, hasMore }` does the same for an API that doesn't count.
- **Agents can sort by any exposed field.** If your API can't, return a plain array with every match instead of a page. Talvy then does the rest in memory.
- **`byIds` loads the rows of an action.** Leave out the rows that the caller may not read. If your API can load one row by its id, call that.

## Before you deploy

- Read your own session in `talvy/context.ts`, and [give agents a token](mcp-and-chatgpt.md#a-token-for-claude-and-cursor).
- Set `APP_URL` to the address of your site, so that the approval links point there.
- **Replace the memory store.** It lives in one process, and a restart loses the approvals that wait. Talvy keeps its sessions in a database, even if your app has none. A small one is enough.

This is how to do that with SQLite, for an app on one server. On more than one, use PostgreSQL with `createDrizzlePgSessionStore` and `ensureTalvyPgSessionStoreSchema` from `@talvy/drizzle/pg`.

```bash
npm install @talvy/drizzle drizzle-orm @libsql/client
npm install --save-dev tsx
```

```ts
// talvy/sessions.ts
import { createClient } from "@libsql/client";
import { createDrizzleSessionStore } from "@talvy/drizzle";
import { drizzle } from "drizzle-orm/libsql";

export const client = createClient({ url: process.env.TALVY_DATABASE_URL ?? "file:talvy.db" });
export const store = createDrizzleSessionStore(drizzle(client));
```

```ts
// scripts/create-talvy-tables.mts
import { ensureTalvySessionStoreSchema } from "@talvy/drizzle";
import { client } from "../talvy/sessions";

await ensureTalvySessionStoreSchema(client);
```

```bash
npx tsx scripts/create-talvy-tables.mts
```

In `talvy/runtime.ts`, import `store` from `./sessions` and delete the two lines that create the memory store.

See [many-to-many relations](many-to-many.md) to filter documents by tag and load their visible tags in one call.
