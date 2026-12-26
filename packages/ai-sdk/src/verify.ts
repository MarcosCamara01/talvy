import {
  verifyTurnReceipts,
  type ConfirmationOutcome,
  type ToolCallRecord,
} from "@talvy/core";
import { modelValue } from "./output.js";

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

function matchesReceipt(args: Readonly<Record<string, unknown>>, result: unknown): boolean {
  if (!isPlainRecord(result)) return true;
  const receipt = result["status"] === "awaiting_human_confirmation" ? result["confirmation"] : result;
  if (!isPlainRecord(receipt)) return true;
  return ["entity", "action"].every((key) =>
    args[key] === undefined || receipt[key] === undefined || args[key] === receipt[key],
  );
}

export function extractToolCallsFromSteps(
  steps: readonly AiSdkStepLike[],
): readonly ToolCallRecord[] {
  const records: ToolCallRecord[] = [];

  for (const step of steps) {
    const calls = new Map<string, Readonly<Record<string, unknown>>>();
    const ambiguous = new Set<string>();
    const results = Array.isArray(step.toolResults) ? step.toolResults.filter(isPlainRecord) : [];
    const errors = Array.isArray(step.content)
      ? step.content.filter(isPlainRecord).filter((part) => part["type"] === "tool-error")
      : [];
    const entries = [...results, ...errors];
    const seen = new Set<string>();
    for (const entry of entries) {
      const id = entry["toolCallId"];
      if (typeof id !== "string") continue;
      if (seen.has(id)) ambiguous.add(id);
      seen.add(id);
    }
    if (Array.isArray(step.toolCalls)) {
      for (const call of step.toolCalls) {
        if (!isPlainRecord(call)) continue;
        const id = call["toolCallId"];
        if (typeof id !== "string" || !id) continue;
        if (calls.has(id)) ambiguous.add(id);
        calls.set(id, call);
      }
    }

    for (const entry of entries) {
      const toolName = entry["toolName"];
      if (typeof toolName !== "string" || !toolName) continue;
      const id = entry["toolCallId"];
      if (typeof id === "string" && ambiguous.has(id)) continue;
      const call = typeof id === "string" ? calls.get(id) : undefined;
      if (step.toolCalls?.length && call?.["toolName"] !== toolName) continue;

      const args = (call && extractArgsRecord(call)) ?? extractArgsRecord(entry) ?? {};
      const raw = Object.hasOwn(entry, "output") ? entry["output"] : entry["result"];
      const failed = entry["type"] === "tool-error" || entry["isError"] === true;
      const result = failed ? "Tool execution failed" : modelValue(raw);
      if (!matchesReceipt(args, result)) continue;
      const isError = failed || (isPlainRecord(result) && result["isError"] === true);
      records.push({ toolName, args, result, ...(isError ? { isError: true } : {}) });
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
