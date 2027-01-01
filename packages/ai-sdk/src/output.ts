import { isCardDescriptor, omitCard } from "@talvy/core";
import { talvyErrorEnvelopeSchema } from "@talvy/core/client";
import type { JSONValue } from "ai";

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
    const serialized = JSON.stringify(cleaned, (key: string, value: unknown): unknown => {
      if (key === "_talvyCard" || key === "stack" || isCardDescriptor(value)) return undefined;
      return value;
    });
    if (serialized === undefined) {
      return null;
    }
    return JSON.parse(serialized);
  } catch {
    return internalError();
  }
}
