# @talvy/next

Next.js App Router handlers for [Talvy](https://www.npmjs.com/package/@talvy/core). One serves the API that cards and browser agents call, the other the discovery manifest at `/.well-known/talvy.json`. `npx @talvy/cli init` writes both routes. Outside Next.js, use `@talvy/core/http`.

```bash
npm install @talvy/core @talvy/next
```

```ts
// src/app/api/talvy/[...talvy]/route.ts
import { createTalvyHandler } from "@talvy/next";
import { getTalvyContext } from "@/talvy/context";
import { talvyRuntime } from "@/talvy/runtime";

export const { GET, POST } = createTalvyHandler({
  runtime: talvyRuntime,
  getContext: getTalvyContext,
  // The rows a card shows after an action ran. Without it, cards keep the old ones.
  afterActionCard: async (ctx, entity) => {
    const { card } = await talvyRuntime.query(ctx, entity, {}, { actor: "human", recordUiEvent: false });
    return card;
  },
});
```

`getContext` says who is calling. Read it from your own session on the server, never from the request body. `null` answers 401.

```ts
// src/talvy/context.ts
import type { TalvyContext } from "@talvy/core";
import { getSession } from "@/lib/auth";

export async function getTalvyContext(req: { headers: Headers }): Promise<TalvyContext | null> {
  const session = await getSession(req.headers);
  if (!session?.orgId) return null;
  return {
    tenantId: session.orgId,
    userId: session.user.id,
    sessionId: session.id,
    roles: [session.user.role],
  };
}
```

| Option | Use |
| --- | --- |
| `allowedOrigins` | Other sites that may call the API. Requests from your own origin work, unless a proxy ends TLS in front of your server. Then list your public `https://` address |
| `requireOrigin` | `true` also refuses requests without an `Origin` header |
| `getLiveState(ctx)` | Extra state for the page, such as a cart count. It goes out with every response |

## Discovery

The manifest tells agents which entities, filters and actions the site has. It never contains rows or fields that you don't expose.

```ts
// src/app/.well-known/talvy.json/route.ts
import { createTalvyWellKnownHandler } from "@talvy/next";
import { getTalvyContext } from "@/talvy/context";
import { talvyRuntime } from "@/talvy/runtime";

export const GET = createTalvyWellKnownHandler({
  runtime: talvyRuntime,
  getContext: getTalvyContext,
  name: "Acme Catalog",
  endpoints: { rpc: "/api/talvy" },
});
```

Use `createNextDiscoveryHandler` and `withTalvyDiscoveryHeaders` from `@talvy/next` to serve `/.well-known/talvy.json`, `/llms.txt`, `/.well-known/mcp/server-card.json`, optional OAuth metadata, and `Accept: text/markdown` negotiation from Next.js `proxy.ts` or middleware.

## In the browser

`createNextTalvyClient({ onMutation })` from `@talvy/next/client` is the client from `@talvy/client` with a callback for every action that ran. Call `router.refresh()` there to update server components.

ESM only. Needs Node 22.12 or later, Next.js 15 or later and Zod 4.5 or later. For the full guide, run `npx @talvy/cli skill print references/nextjs.md`.
