import { isCardDescriptor, omitCard } from "@talvy/core";
import { talvyErrorEnvelopeSchema } from "@talvy/core/client";
import type { JSONValue } from "ai";

const ERROR_NAME_PATTERN = /(?:^|[^A-Za-z])Error$|^DOMException$/;
const STACK_TRACE_PATTERN = /(?:^|\n)[ \t]*at[ \t]+\S|^[A-Za-z_$][\w$]*Error:[^\n]*\n/;

function isErrorLikeStackParent(parent: unknown, stackValue: unknown): boolean {
  if (parent instanceof Error) {
    return true;
  }
  if (typeof parent !== "object" || parent === null || Array.isArray(parent)) {
    return false;
  }
  const message: unknown = Reflect.get(parent, "message");
  if (typeof message !== "string") {
    return false;
  }
  if (Reflect.get(parent, "isError") === true) {
    return true;
  }
  if (typeof Reflect.get(parent, "code") === "string") {
    return true;
  }
  const name: unknown = Reflect.get(parent, "name");
  if (typeof name === "string" && ERROR_NAME_PATTERN.test(name)) {
    return true;
  }
  if (typeof stackValue === "string" && STACK_TRACE_PATTERN.test(stackValue)) {
    return true;
  }
  return false;
}

export function internalError() {
  return { isError: true, error: { code: "INTERNAL_ERROR", message: "Internal server error" } } as const;
}

export function modelValue(output: unknown): JSONValue {
  try {
    if (typeof output === "object" && output !== null && "isError" in output && output.isError === true) {
      const parsed = talvyErrorEnvelopeSchema.safeParse({ error: "error" in output ? output.error : null });
      if (!parsed.success) return internalError();
      if ("committed" in parsed.data.error) {
        return {
          isError: true,
          error: {
            code: "INTERNAL_ERROR",
            message: `The write committed. Do not retry. Check receipt ${parsed.data.error.receiptId}.`,
            committed: true,
            receiptId: parsed.data.error.receiptId,
          },
        };
      }
      if (parsed.data.error.code === "INTERNAL_ERROR") return internalError();
      return { isError: true, error: parsed.data.error };
    }
    const cleaned = omitCard(output);
    if (cleaned === undefined) {
      return null;
    }
    const serialized = JSON.stringify(
      cleaned,
      function replacer(this: unknown, key: string, value: unknown): unknown {
        if (key === "_talvyCard" || isCardDescriptor(value)) return undefined;
        if (key === "stack" && isErrorLikeStackParent(this, value)) return undefined;
        return value;
      },
    );
    if (serialized === undefined) {
      return null;
    }
    return JSON.parse(serialized);
  } catch {
    return internalError();
  }
}
