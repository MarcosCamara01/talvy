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
      if (!parsed.success || parsed.data.error.code === "INTERNAL_ERROR") return internalError();
      return { isError: true, error: parsed.data.error };
    }
    return JSON.parse(JSON.stringify(omitCard(output), (key, value: unknown) => {
      if (key === "_talvyCard" || key === "stack" || isCardDescriptor(value)) return undefined;
      return value;
    }));
  } catch {
    return internalError();
  }
}
