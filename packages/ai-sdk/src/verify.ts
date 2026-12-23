import {
  omitCard,
  verifyTurnReceipts,
  type ConfirmationOutcome,
  type ToolCallRecord,
} from "@talvy/core";

export interface AiSdkStepLike {
  readonly toolCalls?: readonly unknown[] | undefined;
  readonly toolResults?: readonly unknown[] | undefined;
  readonly content?: readonly unknown[] | undefined;
}

export interface VerifyAiSdkResultInput {
  readonly steps: readonly AiSdkStepLike[];
  readonly expectedWriteTools: readonly string[];
}

function isPlainRecord(
  value: unknown,
): value is Readonly<Record<string, unknown>> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function extractArgsRecord(
  entry: Readonly<Record<string, unknown>>,
): Readonly<Record<string, unknown>> | undefined {
  const inputVal = entry["input"];
  if (isPlainRecord(inputVal)) {
    return inputVal;
  }
  const argsVal = entry["args"];
  if (isPlainRecord(argsVal)) {
    return argsVal;
  }
  return undefined;
}

function extractResultPayload(
  entry: Readonly<Record<string, unknown>>,
): unknown {
  if (Object.prototype.hasOwnProperty.call(entry, "output")) {
    return omitCard(entry["output"]);
  }
  if (Object.prototype.hasOwnProperty.call(entry, "result")) {
    return omitCard(entry["result"]);
  }
  return undefined;
}

export function extractToolCallsFromSteps(
  steps: readonly AiSdkStepLike[],
): readonly ToolCallRecord[] {
  const records: ToolCallRecord[] = [];

  for (const step of steps) {
    const argsByCallId = new Map<string, Readonly<Record<string, unknown>>>();

    if (Array.isArray(step.toolCalls)) {
      for (const rawCall of step.toolCalls) {
        if (!isPlainRecord(rawCall)) {
          continue;
        }
        const callId = rawCall["toolCallId"];
        if (typeof callId !== "string" || callId.length === 0) {
          continue;
        }
        const args = extractArgsRecord(rawCall);
        if (args !== undefined) {
          argsByCallId.set(callId, args);
        }
      }
    }

    const seenCallIds = new Set<string>();

    if (Array.isArray(step.toolResults)) {
      for (const rawResult of step.toolResults) {
        if (!isPlainRecord(rawResult)) {
          continue;
        }
        const toolName = rawResult["toolName"];
        if (typeof toolName !== "string" || toolName.length === 0) {
          continue;
        }
        const callId = rawResult["toolCallId"];
        const resolvedCallId =
          typeof callId === "string" && callId.length > 0 ? callId : undefined;
        if (resolvedCallId !== undefined) {
          seenCallIds.add(resolvedCallId);
        }

        const args =
          extractArgsRecord(rawResult) ??
          (resolvedCallId !== undefined
            ? argsByCallId.get(resolvedCallId)
            : undefined) ??
          {};
        const result = extractResultPayload(rawResult);
        const isError =
          rawResult["isError"] === true ||
          (isPlainRecord(result) && result["isError"] === true);

        records.push({
          toolName,
          args,
          result,
          ...(isError ? { isError: true } : {}),
        });
      }
    }

    if (Array.isArray(step.content)) {
      for (const rawPart of step.content) {
        if (!isPlainRecord(rawPart) || rawPart["type"] !== "tool-error") {
          continue;
        }
        const toolName = rawPart["toolName"];
        if (typeof toolName !== "string" || toolName.length === 0) {
          continue;
        }
        const callId = rawPart["toolCallId"];
        const resolvedCallId =
          typeof callId === "string" && callId.length > 0 ? callId : undefined;
        if (resolvedCallId !== undefined && seenCallIds.has(resolvedCallId)) {
          continue;
        }
        if (resolvedCallId !== undefined) {
          seenCallIds.add(resolvedCallId);
        }

        const args =
          extractArgsRecord(rawPart) ??
          (resolvedCallId !== undefined
            ? argsByCallId.get(resolvedCallId)
            : undefined) ??
          {};

        records.push({
          toolName,
          args,
          result: rawPart["error"],
          isError: true,
        });
      }
    }
  }

  return records;
}

export function verifyAiSdkResult(
  input: VerifyAiSdkResultInput,
): ConfirmationOutcome {
  const calls = extractToolCallsFromSteps(input.steps);
  return verifyTurnReceipts({
    calls,
    expectedTools: input.expectedWriteTools,
  });
}
