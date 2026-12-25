import { STANDALONE_ENTITY, type EntityId } from "./types.js";

/** Embeddings, overrides and the mark that closes them. They reorder the text after them, and no script needs them. */
const EMBEDDING_CHARACTERS = /[\u202A-\u202E]/gu;
const ISOLATE_CHARACTERS = /[\u2066-\u2069]/gu;
const CLOSE_ISOLATE = "\u2069";

/**
 * Keeps a name from turning around the text that follows it, such as the amount. Closed isolates stay, because
 * translation libraries put them around names. So do the characters that Arabic, Hebrew, Persian and emoji need.
 */
export function keepReadingOrder(text: string): string {
  const open: number[] = [];
  const closed = new Set<number>();
  for (const { 0: character, index } of text.matchAll(ISOLATE_CHARACTERS)) {
    if (character !== CLOSE_ISOLATE) {
      open.push(index);
      continue;
    }
    const start = open.pop();
    if (start !== undefined) {
      closed.add(start).add(index);
    }
  }
  return text
    .replace(ISOLATE_CHARACTERS, (character, index: number) => (closed.has(index) ? character : ""))
    .replace(EMBEDDING_CHARACTERS, "");
}

/** What a person reads when the action has no `summarize`: which records, and every parameter that the caller chose. */
export function describeCall({
  entity,
  action,
  ids,
  params,
}: {
  readonly entity: string;
  readonly action: string;
  readonly ids: readonly EntityId[];
  readonly params: Readonly<Record<string, unknown>>;
}): string {
  const target = entity === STANDALONE_ENTITY ? "" : ` on ${ids.length} "${entity}" record(s): ${ids.join(", ")}`;
  const values = Object.keys(params).length > 0 ? ` with ${JSON.stringify(params)}` : "";
  return `Confirm "${action}"${target}${values}`;
}
