# @talvy/react

React provider, hooks and cards for [Talvy](https://www.npmjs.com/package/@talvy/core) entities. Filters, paging, actions and approvals go straight to your server, without a model call.

```bash
npm install @talvy/react @talvy/client
```

It calls the routes from `@talvy/next`, by default at `/api/talvy`.

```tsx
// src/components/products.tsx
"use client";

import { isActionAvailable, type TalvyQueryResponse } from "@talvy/client";
import { TalvyCard, TalvyProvider, defineEntityView, useTalvy, type EntityViewProps } from "@talvy/react";
import { useEffect, useState } from "react";

interface ProductRow {
  id: number;
  name: string;
}

function ProductsView({ card, busy, error, patchQuery, runAction, confirmAction }: EntityViewProps<ProductRow>) {
  const pending = card.pendingConfirmation;
  const ignore = () => undefined; // A failed call already shows up in `error`.
  return (
    <section aria-busy={busy}>
      <button onClick={() => void patchQuery({ orderBy: "priceCents:asc" }).catch(ignore)}>Cheapest first</button>
      {error !== null && <p role="alert">{error}</p>}
      {pending !== undefined && (
        <p>
          {pending.summary}{" "}
          <button onClick={() => void confirmAction(pending.confirmationId).catch(ignore)}>Confirm</button>
        </p>
      )}
      <ul>
        {card.rows.map((row) => (
          <li key={row.id}>
            {row.name}{" "}
            <button
              disabled={busy || !isActionAvailable(row, "archive")}
              onClick={() => void runAction("archive", { ids: [row.id], params: { reason: "Discontinued" } }).catch(ignore)}
            >
              Archive
            </button>
          </li>
        ))}
      </ul>
    </section>
  );
}

const views = [defineEntityView("products", ProductsView)];

function ActiveProducts() {
  const { queryEntity } = useTalvy();
  const [response, setResponse] = useState<TalvyQueryResponse>();

  useEffect(() => {
    queryEntity("products", { status: "active" }).then(setResponse, console.error);
  }, [queryEntity]);

  return response === undefined ? <p>Loading</p> : <TalvyCard card={response.card} />;
}

export function Products() {
  return (
    <TalvyProvider views={views}>
      <ActiveProducts />
    </TalvyProvider>
  );
}
```

An entity without a view gets a plain table with a Confirm button. A view of your own has to render `card.pendingConfirmation`, or nobody can approve an irreversible action.

## Exports

| Name | Use |
| --- | --- |
| `TalvyProvider` | Takes `views`, and a `client` or an `endpoint` |
| `TalvyCard` | Shows a card from a query or from a chat message |
| `defineEntityView(entity, Component)` | Your own component for the cards of an entity |
| `useTalvy()` | `client`, `queryEntity`, `actOnEntity`, `telemetry` and `liveState` |
| `useAgentState(key, initial, { parse })` | `useState` for a choice that the agent should know about, such as checked rows. The server keeps it with the session |

To show the cards of an AI SDK chat, use `TalvyMessageCards` from `@talvy/ai-sdk/client`.

ESM only. Needs React 18 or 19 and Zod 4.5 or later. For the full guide, run `npx @talvy/cli skill print references/nextjs.md`.
