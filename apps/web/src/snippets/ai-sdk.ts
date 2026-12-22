import { talvyToAiTools } from "@talvy/ai-sdk";
import type { TalvyContext, TalvyRuntime } from "@talvy/core";
import { streamText, type LanguageModel } from "ai";

export function reply(
  prompt: string,
  model: LanguageModel,
  runtime: TalvyRuntime,
  ctx: TalvyContext,
) {
  return streamText({
    model,
    prompt,
    tools: talvyToAiTools({ runtime, ctx }),
  });
}
