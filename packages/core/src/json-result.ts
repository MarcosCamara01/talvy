import type { ActionExecutionResult } from "./types.js";

/**
 * Prepares a result for JSON. `execute` may return anything, such as a row with a `bigint`, and an answer that can't be
 * written would report an action that ran as failed.
 */
export function toSerializableResult(result: ActionExecutionResult): ActionExecutionResult {
  if (result.status !== "executed" || result.data === undefined) {
    return result;
  }
  const { data, ...rest } = result;
  try {
    const text: string | undefined = JSON.stringify(data, (_key, value: unknown) =>
      typeof value === "bigint" ? value.toString() : value,
    );
    return text === undefined ? rest : { ...rest, data: JSON.parse(text) };
  } catch (error) {
    console.error(`Action "${result.action}" ran, but what it returned is not JSON, so the answer leaves it out.`, error);
    return rest;
  }
}
