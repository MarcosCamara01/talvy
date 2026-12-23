# @talvy/next

Next.js App Router handlers for [Talvy](https://www.npmjs.com/package/@talvy/core). One serves the API that cards and browser agents call, the other the public `/.well-known/talvy.json`.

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
| `allowedOrigins` | Other sites that may call the API. Requests from your own origin always work |
| `requireOrigin` | `true` also refuses requests without an `Origin` header |
| `getLiveState(ctx)` | Extra state for the page, such as a cart count. It goes out with every response |

## Discovery

The manifest tells agents which entities, filters and actions the site has. It never contains rows or fields that you don't expose.

```ts
// src/app/.well-known/talvy.json/route.ts
import { createTalvyWellKnownHandler } from "@talvy/next";
import { talvyRuntime } from "@/talvy/runtime";

const handler = createTalvyWellKnownHandler({
  runtime: talvyRuntime,
  name: "Acme Catalog",
  endpoints: { rpc: "/api/talvy" },
});

export const GET = () => handler();
```

## In the browser

`createNextTalvyClient({ onMutation })` from `@talvy/next/client` is the client from `@talvy/client` with a callback for every action that ran. Call `router.refresh()` there to update server components.

ESM only. Needs Node 22.12 or later and Next.js 15 or later. For the full guide, run `npx @talvy/cli skill print references/nextjs.md`.
