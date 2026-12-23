import {
  safeJsonForXmlTag,
  type LedgerToolCallInput,
  type PromptMessage,
  type TalvyContext,
  type TalvyRuntime,
} from "@talvy/core";
import type { ModelMessage } from "ai";

const TOOL_HISTORY_OPEN_TAG = '<talvy_tool_history untrusted="true">';
const TOOL_HISTORY_CLOSE_TAG = "</talvy_tool_history>";

export interface BuildPromptMessagesInput<
  TCtx extends TalvyContext = TalvyContext,
> {
  readonly runtime: TalvyRuntime<TCtx>;
  readonly ctx: TCtx;
  readonly systemPrompt: string;
  readonly userMessage: string;
}

export interface BuiltPromptMessages {
  readonly system: string;
  readonly messages: ModelMessage[];
  readonly renderedUserMessage: string;
  readonly epoch: number;
  readonly nextTurn: number;
  readonly compacted: boolean;
  readonly uiEventsIncluded: number;
}

export interface CommitAssistantTurnInput<
  TCtx extends TalvyContext = TalvyContext,
> {
  readonly runtime: TalvyRuntime<TCtx>;
  readonly ctx: TCtx;
  readonly userMessage: string;
  readonly renderedUserMessage?: string;
  readonly assistantText: string;
  readonly toolCalls?: readonly LedgerToolCallInput[];
  readonly estimatedTokens?: number;
}

export interface CommittedAssistantTurn {
  readonly turn: number;
  readonly epoch: number;
}

function formatToolHistoryBlock(
  toolEntries: readonly PromptMessage[],
): string {
  const compactEntries = toolEntries.map((entry) => ({
    ...(entry.toolName !== undefined ? { toolName: entry.toolName } : {}),
    ...(entry.toolCallId !== undefined ? { toolCallId: entry.toolCallId } : {}),
    summary: entry.content,
  }));
  return `${TOOL_HISTORY_OPEN_TAG}\n${safeJsonForXmlTag(compactEntries)}\n${TOOL_HISTORY_CLOSE_TAG}`;
}

function mapPromptMessagesToModelMessages(
  promptMessages: readonly PromptMessage[],
): ModelMessage[] {
  const modelMessages: ModelMessage[] = [];
  let pendingTools: PromptMessage[] = [];

  const flushOrphanedTools = (): void => {
    if (pendingTools.length === 0) {
      return;
    }
    modelMessages.push({
      role: "assistant",
      content: formatToolHistoryBlock(pendingTools),
    });
    pendingTools = [];
  };

  for (const message of promptMessages) {
    switch (message.role) {
      case "system":
        // Returned separately as `system` so providers keep the static system prompt KV-cacheable.
        break;
      case "tool":
        // Fold historical tool summaries into the turn's assistant message to avoid dangling tool-result roles.
        pendingTools.push(message);
        break;
      case "user":
        flushOrphanedTools();
        modelMessages.push({
          role: "user",
          content: message.content,
        });
        break;
      case "assistant": {
        const content =
          pendingTools.length > 0
            ? message.content.length > 0
              ? `${formatToolHistoryBlock(pendingTools)}\n\n${message.content}`
              : formatToolHistoryBlock(pendingTools)
            : message.content;
        pendingTools = [];
        modelMessages.push({
          role: "assistant",
          content,
        });
        break;
      }
      default: {
        const _exhaustive: never = message.role;
        return _exhaustive;
      }
    }
  }

  flushOrphanedTools();
  return modelMessages;
}

export async function buildPromptMessages<
  TCtx extends TalvyContext = TalvyContext,
>(input: BuildPromptMessagesInput<TCtx>): Promise<BuiltPromptMessages> {
  const built = await input.runtime.ledger.buildPrompt({
    key: {
      tenantId: input.ctx.tenantId,
      userId: input.ctx.userId,
      sessionId: input.ctx.sessionId,
    },
    systemPrompt: input.systemPrompt,
    userMessage: input.userMessage,
  });

  return {
    system: built.system,
    messages: mapPromptMessagesToModelMessages(built.messages),
    renderedUserMessage: built.renderedUserMessage,
    epoch: built.epoch,
    nextTurn: built.nextTurn,
    compacted: built.compacted,
    uiEventsIncluded: built.uiEventsIncluded,
  };
}

export async function commitAssistantTurn<
  TCtx extends TalvyContext = TalvyContext,
>(input: CommitAssistantTurnInput<TCtx>): Promise<CommittedAssistantTurn> {
  const session = await input.runtime.ledger.recordTurn({
    key: {
      tenantId: input.ctx.tenantId,
      userId: input.ctx.userId,
      sessionId: input.ctx.sessionId,
    },
    userMessage: input.userMessage,
    ...(input.renderedUserMessage !== undefined
      ? { renderedUserMessage: input.renderedUserMessage }
      : {}),
    assistantText: input.assistantText,
    ...(input.toolCalls !== undefined ? { toolCalls: input.toolCalls } : {}),
    ...(input.estimatedTokens !== undefined
      ? { estimatedTokens: input.estimatedTokens }
      : {}),
  });

  return {
    turn: session.currentTurn,
    epoch: session.currentEpoch,
  };
}
