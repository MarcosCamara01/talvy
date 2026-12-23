# Next.js App Router and the AI SDK

These routes use the context, entities and runtime from `SKILL.md`. Paths are the defaults Talvy's clients look for.

- [RPC route](#rpc-route): needed by cards, WebMCP and approvals
- [Chat route](#chat-route)
- [Chat UI](#chat-ui)
- [Card views](#card-views)
- [Several conversations per login](#several-conversations-per-login)
- [Build settings](#build-settings)

## RPC route

```ts
// src/app/api/talvy/[...talvy]/route.ts
import { createTalvyHandler } from "@talvy/next";
import { getTalvyContext } from "@/talvy/context";
import { talvyRuntime } from "@/talvy/runtime";

export const { GET, POST } = createTalvyHandler({
  runtime: talvyRuntime,
  getContext: getTalvyContext,
  // Runs after an action executes. Without it, cards keep showing the old rows.
  afterActionCard: async (ctx, entity) => {
    const { card } = await talvyRuntime.query(ctx, entity, {}, { actor: "human", recordUiEvent: false });
    return card;
  },
});
```

Talvy's clients call it for you. To test it with `curl`, send the session cookie and one of these bodies:

| `POST` | Body |
| --- | --- |
| `/api/talvy/query` | `{ "entity": "products", "params": { "status": "active", "orderBy": "priceCents:asc", "limit": 50 } }` |
| `/api/talvy/expand` | `{ "entity": "products", "ids": [1], "relations": ["reviews"] }` |
| `/api/talvy/action` | `{ "entity": "products", "action": "archive", "ids": [1], "params": { "reason": "Test" } }` |
| `/api/talvy/confirm` | `{ "confirmationId": "conf_..." }` |

- Same-origin requests are accepted by default. Add other front ends to `allowedOrigins`, and set `requireOrigin: true` to also refuse requests without an `Origin` header.
- `getLiveState(ctx)` is optional. It returns extra state, such as a cart count, with every response. React reads it from `useTalvy().liveState`.

## Chat route

`buildPromptMessages` rebuilds the conversation from Talvy's ledger and adds what the user clicked since the last turn. So the client sends only the new message, and every turn has to be saved with `commitAssistantTurn`. Skip that call and the model forgets the conversation.

```ts
// src/app/api/chat/route.ts
import { anthropic } from "@ai-sdk/anthropic";
import {
  buildPromptMessages,
  commitAssistantTurn,
  extractToolCallsFromSteps,
  talvyToAiTools,
  verifyAiSdkResult,
} from "@talvy/ai-sdk";
import { createUIMessageStream, createUIMessageStreamResponse, stepCountIs, streamText } from "ai";
import { z } from "zod";
import { getTalvyContext } from "@/talvy/context";
import { talvyRuntime } from "@/talvy/runtime";

const bodySchema = z.object({ message: z.string().trim().min(1).max(4000) });

// Keep this text static so providers can cache it. Never interpolate user or tenant data.
const SYSTEM_PROMPT = `You help staff manage the product catalog. Use the tools for every fact.
When a tool returns awaiting_human_confirmation, nothing has happened yet: say what is waiting and ask the user to press Confirm on the card.`;

const writeTools = talvyRuntime
  .getToolDescriptors()
  .filter((tool) => tool.kind === "commit" || tool.kind === "apply_selection")
  .map((tool) => tool.name);

// Tool results also carry the card for the browser. In the history it would only repeat every row.
const withoutCard = (result: unknown) =>
  typeof result === "object" && result !== null ? { ...result, _talvyCard: undefined } : result;

export async function POST(req: Request) {
  const ctx = await getTalvyContext(req);
  if (ctx === null) return Response.json({ error: "Unauthorized" }, { status: 401 });

  const body = bodySchema.safeParse(await req.json().catch(() => null));
  if (!body.success) return Response.json({ error: "Invalid message" }, { status: 400 });
  const userMessage = body.data.message;

  const prompt = await buildPromptMessages({
    runtime: talvyRuntime,
    ctx,
    systemPrompt: SYSTEM_PROMPT,
    userMessage,
  });

  const stream = createUIMessageStream({
    execute: async ({ writer }) => {
      const result = streamText({
        model: anthropic("claude-sonnet-5-6"),
        system: prompt.system,
        messages: prompt.messages,
        tools: talvyToAiTools({ runtime: talvyRuntime, ctx }),
        stopWhen: stepCountIs(6),
      });
      writer.merge(result.toUIMessageStream());

      const steps = await result.steps;
      // Tell the UI what the tools really did, whatever the model's text claims.
      const outcome = verifyAiSdkResult({ steps, expectedWriteTools: writeTools });
      if (outcome.kind !== "unconfirmed") {
        writer.write({ type: "data-talvyOutcome", data: outcome });
      }

      await commitAssistantTurn({
        runtime: talvyRuntime,
        ctx,
        userMessage,
        renderedUserMessage: prompt.renderedUserMessage,
        assistantText: await result.text,
        toolCalls: extractToolCallsFromSteps(steps).map((call) => ({
          ...call,
          result: withoutCard(call.result),
        })),
      });
    },
  });

  return createUIMessageStreamResponse({ stream });
}
```

- `verifyAiSdkResult` returns `confirmed` (with a receipt), `awaiting_human_confirmation`, `rejected` (with a reason) or `unconfirmed`. The last one means no write tool ran, which is normal for a question.
- Pass `renderedUserMessage` back unchanged, so the saved history matches what the model saw.
- To give a chat only some entities, use `talvyToAiTools({ runtime, ctx, entities: ["products"] })`.
- Tool failures reach the model as `{ isError: true, error: { code, message, hint } }`, and it usually recovers by itself.
- **Talvy drops the conversation after 20 turns or about 12,000 tokens.** It keeps a short record of recent results and actions, but not what anyone said. For longer chats, set `ledger: { compactionTurnInterval: 60, compactionTokenThreshold: 50_000 }` in `createTalvyRuntime`. Every message then costs more, so tell the user.
- To save tokens in long chats, set `optimization: { deduplicate: true }` on the runtime. Rows that are already in the history then come back as `{ id, _seen: true }`. Only do this on a runtime that serves nothing but chats, because it breaks MCP.

## Chat UI

```tsx
// src/components/assistant.tsx
"use client";

import { useChat } from "@ai-sdk/react";
import { extractTalvyCards } from "@talvy/ai-sdk/client";
import { TalvyCard, TalvyProvider } from "@talvy/react";
import { DefaultChatTransport, type UIMessage } from "ai";
import { useState } from "react";
import { productsView } from "./products-view";

const transport = new DefaultChatTransport({
  api: "/api/chat",
  prepareSendMessagesRequest: ({ messages }) => ({
    body: {
      message: messages.at(-1)?.parts.map((part) => (part.type === "text" ? part.text : "")).join(""),
    },
  }),
});

// Reads the card of a tool result once. A card starts over when it gets a new object, so reading it on every
// render would undo filters, approvals and waiting Confirm buttons with each typed letter or streamed word.
function ToolCards({ part }: { part: UIMessage["parts"][number] }) {
  const [cards] = useState(() => extractTalvyCards({ parts: [part] }));
  return cards.map((card, index) => <TalvyCard key={index} card={card} />);
}

export function Assistant() {
  const { messages, sendMessage, status } = useChat({ transport });
  const [input, setInput] = useState("");

  return (
    <TalvyProvider views={[productsView]}>
      {messages.map((message) => (
        <article key={message.id}>
          {message.parts.map((part, index) => {
            if (part.type === "text") return <p key={index}>{part.text}</p>;
            if ("state" in part && part.state === "output-available") return <ToolCards key={index} part={part} />;
            return null;
          })}
        </article>
      ))}
      <form
        onSubmit={(event) => {
          event.preventDefault();
          if (input.trim() === "") return;
          void sendMessage({ text: input });
          setInput("");
        }}
      >
        <input value={input} onChange={(event) => setInput(event.target.value)} />
        <button disabled={status !== "ready"}>Send</button>
      </form>
    </TalvyProvider>
  );
}
```

- Cards have to sit inside `TalvyProvider`. Clicks on them go to the RPC route and never call the model.
- **Don't use `TalvyMessageCards` from the same package.** In v0.3 it reads the cards again on every render, so typing one letter brings an archived row back to "active" and hides a waiting Confirm button.
- **Results of `products_expand` have no card.** The model reads them, but the person sees nothing. To show them, render the parts of type `tool-products_expand`. Their `output.items` is a list like `[{ id: 1, data: { reviews: [...] } }]`.

## Card views

Entities without a view get a plain table with a Confirm button, which is enough to approve actions. Add a view when people should be able to filter or act.

```tsx
// src/components/products-view.tsx
"use client";

import { defineEntityView, type EntityViewProps } from "@talvy/react";
import { z } from "zod";

const rowSchema = z.object({ id: z.number(), name: z.string(), status: z.string(), priceCents: z.number() });

function ProductsView({ card, busy, error, patchQuery, runAction, confirmAction }: EntityViewProps) {
  const pending = card.pendingConfirmation;
  // Rejected calls already land in `error`, so there is nothing else to handle.
  const ignore = () => undefined;

  return (
    <section aria-busy={busy}>
      <button disabled={busy} onClick={() => void patchQuery({ orderBy: "priceCents:asc" }).catch(ignore)}>
        Cheapest first
      </button>
      {error !== null && <p role="alert">{error}</p>}
      {pending !== undefined && (
        <p>
          {pending.summary}{" "}
          <button disabled={busy} onClick={() => void confirmAction(pending.confirmationId).catch(ignore)}>
            Confirm
          </button>
          <button disabled={busy} onClick={() => void patchQuery({}).catch(ignore)}>
            Cancel
          </button>
        </p>
      )}
      <ul>
        {card.rows.map((raw) => {
          const row = rowSchema.parse(raw);
          return (
            <li key={row.id}>
              {row.name}: {(row.priceCents / 100).toFixed(2)}{" "}
              <button
                disabled={busy || row.status !== "active"}
                onClick={() =>
                  void runAction("archive", { ids: [row.id], params: { reason: "Archived from card" } }).catch(ignore)
                }
              >
                Archive
              </button>
            </li>
          );
        })}
      </ul>
    </section>
  );
}

export const productsView = defineEntityView("products", ProductsView);
```

- **Always render `pendingConfirmation`.** Irreversible actions are staged for clicks too, so a view without a Confirm button leaves them stuck.
- **An action replaces the card, including its query.** While an irreversible action waits, the card holds only the affected rows. After it ran, the card shows what `afterActionCard` returned. If your view has filters, keep them in `useState` and call `patchQuery(filters)` after the action and on Cancel.
- A refused or failed action leaves the rows alone and puts the reason in `error`.
- Parse rows with Zod instead of typing the props. `EntityViewProps<ProductRow>` doesn't type-check against `TalvyProvider`'s `views`.
- `patchQuery` merges into the current query. Pass `null` or `""` to remove a filter.
- To show a card outside a chat, load one with `useTalvy().queryEntity("products")` and render `<TalvyCard card={response.card} />` from `@talvy/react`.

## Several conversations per login

The ledger holds one history per `sessionId`. With the context from `SKILL.md`, two chats in the same login share it.

If the app has separate conversations, send the conversation id as a header from both the chat transport and the card client. Check that the conversation belongs to the user, and use it as `sessionId` in `getTalvyContext`. Both routes must resolve the same value, or approving an action staged in the chat fails with `NOT_FOUND`.

```tsx
// src/components/conversation-provider.tsx
"use client";

import { createTalvyClient } from "@talvy/client";
import { TalvyProvider } from "@talvy/react";
import { useMemo, type ReactNode } from "react";

export function ConversationProvider({ id, children }: { id: string; children: ReactNode }) {
  const client = useMemo(() => createTalvyClient({ headers: { "x-conversation-id": id } }), [id]);
  return <TalvyProvider client={client}>{children}</TalvyProvider>;
}
```

## Build settings

Drivers with native or WASM files must stay out of the bundle. Add the one the app uses to `serverExternalPackages` in `next.config.ts`, for example `["@libsql/client"]` or `["@electric-sql/pglite"]`. The `@talvy/*` packages need no configuration.
