function isCard(value: unknown): boolean {
  return typeof value === "object" && value !== null && "kind" in value && value.kind === "talvy_card";
}

/**
 * A tool result as the model reads it and the history keeps it. The card repeats the rows for the page, under one or two
 * names. Results without a card come back as they are, so another tool can have a `card` field of its own.
 */
export function omitCard(result: unknown): unknown {
  if (typeof result !== "object" || result === null || Array.isArray(result)) {
    return result;
  }
  const entries = Object.entries(result);
  const kept = entries.filter(([key, value]) => key !== "_talvyCard" && !isCard(value));
  return kept.length === entries.length ? result : Object.fromEntries(kept);
}
