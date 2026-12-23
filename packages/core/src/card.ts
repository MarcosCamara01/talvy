import type { CardDescriptor } from "./types.js";

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function isCardDescriptor(value: unknown): value is CardDescriptor {
  return (
    isRecord(value) &&
    value["kind"] === "talvy_card" &&
    typeof value["entity"] === "string" &&
    Array.isArray(value["rows"]) &&
    Array.isArray(value["ids"]) &&
    typeof value["count"] === "number"
  );
}

/** Extracts the UI card descriptor attached to a tool result, if any. */
export function extractCard(result: unknown): CardDescriptor | undefined {
  if (!isRecord(result)) {
    return undefined;
  }
  if (isCardDescriptor(result["_talvyCard"])) {
    return result["_talvyCard"];
  }
  if (isCardDescriptor(result["card"])) {
    return result["card"];
  }
  return undefined;
}

/**
 * A tool result as the model reads it and the history keeps it. The card repeats the rows for the page, under one or two
 * names. Results without a card come back as they are, so another tool can have a `card` field of its own.
 */
export function omitCard(result: unknown): unknown {
  if (!isRecord(result)) {
    return result;
  }
  const entries = Object.entries(result);
  const kept = entries.filter(([key, value]) => key !== "_talvyCard" && !isCardDescriptor(value));
  return kept.length === entries.length ? result : Object.fromEntries(kept);
}
