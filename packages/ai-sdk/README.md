# @talvy/ai-sdk

Gives a [Vercel AI SDK](https://ai-sdk.dev) chat your [Talvy](https://www.npmjs.com/package/@talvy/core) entities as tools, and shows their results as cards that people can filter and approve.

```bash
npm install @talvy/core @talvy/ai-sdk @talvy/react ai @ai-sdk/anthropic zod
```

```ts
// src/app/api/chat/route.ts
import { anthropic } from "@ai-sdk/anthropic";
import { buildPromptMessages, commitAssistantTurn, extractToolCallsFromSteps, talvyToAiTools } from "@talvy/ai-sdk";
import { stepCountIs, streamText } from "ai";
import { z } from "zod";
import { getTalvyContext } from "@/talvy/context";
import { talvyRuntime } from "@/talvy/runtime";

const bodySchema = z.object({ message: z.string().trim().min(1).max(4000) });

export async function POST(req: Request) {
  const ctx = await getTalvyContext(req);
  if (ctx === null) return Response.json({ error: "Unauthorized" }, { status: 401 });
  const body = bodySchema.safeParse(await req.json().catch(() => null));
  if (!body.success) return Response.json({ error: "Invalid message" }, { status: 400 });
  const userMessage = body.data.message;

  // The history comes from Talvy's session store, so the browser sends only the new message.
  const prompt = await buildPromptMessages({
    runtime: talvyRuntime,
    ctx,
    systemPrompt: "You help staff manage the product catalog. Use the tools for every fact.",
    userMessage,
  });

  const result = streamText({
    model: anthropic("claude-sonnet-5-6"),
    system: prompt.system,
    messages: prompt.messages,
    tools: talvyToAiTools({ runtime: talvyRuntime, ctx }),
    stopWhen: stepCountIs(6),
    // Without this, the model forgets the conversation.
    onFinish: async ({ text, steps }) => {
      await commitAssistantTurn({
        runtime: talvyRuntime,
        ctx,
        userMessage,
        renderedUserMessage: prompt.renderedUserMessage,
        assistantText: text,
        toolCalls: extractToolCallsFromSteps(steps),
      });
    },
  });
  return result.toUIMessageStreamResponse();
}
```

```tsx
// src/components/messages.tsx
"use client";

import { TalvyMessageCards } from "@talvy/ai-sdk/client";
import { TalvyProvider } from "@talvy/react";
import type { UIMessage } from "ai";

export function Messages({ messages }: { messages: UIMessage[] }) {
  return (
    <TalvyProvider>
      {messages.map((message) => (
        <article key={message.id}>
          {message.parts.map((part, index) => part.type === "text" && <p key={index}>{part.text}</p>)}
          <TalvyMessageCards message={message} />
        </article>
      ))}
    </TalvyProvider>
  );
}
```

`useChat` sends the whole history by default. Set `prepareSendMessagesRequest` on its `DefaultChatTransport` to send `{ message }`. Clicks on a card go to the routes from `@talvy/next` and never reach the model.

## Exports

| Name | Use |
| --- | --- |
| `talvyToAiTools({ runtime, ctx, entities })` | The tools for `streamText` or `generateText`. `entities` limits them |
| `buildPromptMessages`, `commitAssistantTurn` | Load and save the conversation, with what the person clicked in between |
| `verifyAiSdkResult({ steps, expectedWriteTools })` | What the tools really did, whatever the model's text claims |
| `extractTalvyCards(message)` from `@talvy/ai-sdk/client` | The cards of a message, to place them yourself with `TalvyCard` |

ESM only. Needs Node 22.12 or later, AI SDK 6 or later, React 18 or 19, and Zod 4.5 or later. For the full guide, run `npx @talvy/cli skill print references/nextjs.md`.
