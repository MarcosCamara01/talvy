import { validateOrigin } from "@talvy/next";
import {
  buildPromptMessages,
  commitAssistantTurn,
  extractToolCallsFromSteps,
  talvyToAiTools,
  verifyAiSdkResult,
} from "@talvy/ai-sdk";
import type { LedgerToolCallInput } from "@talvy/core";
import { stepCountIs, streamText } from "ai";
import { NextResponse } from "next/server";
import { z } from "zod";
import { getServerTalvyContext } from "../../../talvy/auth";
import { createStoreMockModel } from "../../../talvy/mock-model";
import { getStoreRuntime } from "../../../talvy/runtime";

export const runtime = "nodejs";

// Keep the system prompt completely static so providers can KV-cache it across turns.
const SYSTEM_PROMPT = `You are the Talvy Hardware Store shopping assistant.
Help buyers browse products, inspect their shopping cart, review past orders, and stage checkout confirmations.
Always use the provided Talvy tools to read catalog records, inspect the cart, inspect orders, or stage checkout.
Never invent product prices, stock counts, cart contents, or order IDs.
A <talvy_ui_state> block lists what the buyer selected on the cards. "These" or "the selected ones" means the ids in "products.selected" of the latest block.
When a checkout action returns an awaiting_human_confirmation status, explain the staged summary clearly and instruct the buyer to click "Confirm order" on the interactive card.
Keep responses concise, clear, and written in English.`;

const uiMessagePartSchema = z
  .object({
    type: z.string(),
    text: z.string().optional(),
  })
  .passthrough();

const incomingMessageSchema = z
  .object({
    role: z.string(),
    content: z.string().optional(),
    parts: z.array(uiMessagePartSchema).optional(),
  })
  .passthrough();

const chatRequestSchema = z.object({
  message: z.string().min(1).optional(),
  messages: z.array(incomingMessageSchema).optional(),
});

function extractLatestUserMessage(
  body: z.infer<typeof chatRequestSchema>,
): string | null {
  if (body.message !== undefined && body.message.trim().length > 0) {
    return body.message.trim();
  }

  const messages = body.messages;
  if (messages === undefined || messages.length === 0) {
    return null;
  }

  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const entry = messages[i];
    if (entry === undefined || entry.role !== "user") {
      continue;
    }

    if (Array.isArray(entry.parts)) {
      const text = entry.parts
        .filter(
          (part): part is { type: string; text: string } =>
            part.type === "text" && typeof part.text === "string",
        )
        .map((part) => part.text)
        .join("\n")
        .trim();
      if (text.length > 0) {
        return text;
      }
    }

    if (typeof entry.content === "string" && entry.content.trim().length > 0) {
      return entry.content.trim();
    }
  }

  return null;
}

export async function POST(req: Request): Promise<Response> {
  if (!validateOrigin(req)) {
    return NextResponse.json({ error: { code: "FORBIDDEN", message: "Cross-origin request rejected" } }, { status: 403 });
  }
  const ctx = await getServerTalvyContext(req);
  if (ctx === null) {
    return NextResponse.json(
      {
        error: {
          code: "UNAUTHORIZED",
          message: "Authentication required",
        },
      },
      { status: 401 },
    );
  }

  let rawBody: unknown;
  try {
    rawBody = await req.json();
  } catch {
    return NextResponse.json(
      {
        error: {
          code: "INVALID_INPUT",
          message: "Invalid JSON request body",
        },
      },
      { status: 400 },
    );
  }

  const parsedBody = chatRequestSchema.safeParse(rawBody);
  if (!parsedBody.success) {
    return NextResponse.json(
      {
        error: {
          code: "INVALID_INPUT",
          message: "Invalid chat request payload",
        },
      },
      { status: 400 },
    );
  }

  const userMessage = extractLatestUserMessage(parsedBody.data);
  if (userMessage === null) {
    return NextResponse.json(
      {
        error: {
          code: "INVALID_INPUT",
          message: "A non-empty user message is required",
        },
      },
      { status: 400 },
    );
  }

  const { runtime: talvyRuntime } = await getStoreRuntime();
  const prompt = await buildPromptMessages({
    runtime: talvyRuntime,
    ctx,
    systemPrompt: SYSTEM_PROMPT,
    userMessage,
  });
  const tools = talvyToAiTools({ runtime: talvyRuntime, ctx });

  // This example uses the deterministic mock LanguageModel by default so local runs and Playwright E2E require no API keys.
  // Replace createStoreMockModel() with any Vercel AI SDK provider model (such as openai("gpt-4o-mini")) for live LLM inference.
  const model = createStoreMockModel();

  const result = streamText({
    model,
    system: prompt.system,
    messages: prompt.messages,
    tools,
    stopWhen: stepCountIs(4),
    onFinish: async (event) => {
      const extracted = extractToolCallsFromSteps(event.steps);
      verifyAiSdkResult({
        steps: event.steps,
        expectedWriteTools: [
          "talvy_act",
          "cartItems_act",
          "products_act",
        ],
      });
      const toolCalls: readonly LedgerToolCallInput[] = extracted.map((call) => ({
        toolName: call.toolName,
        args: call.args,
        result: call.result,
        ...(call.isError === true ? { isError: true } : {}),
      }));

      await commitAssistantTurn({
        runtime: talvyRuntime,
        ctx,
        userMessage,
        renderedUserMessage: prompt.renderedUserMessage,
        assistantText: event.text,
        toolCalls,
      });
    },
  });

  return result.toUIMessageStreamResponse();
}
