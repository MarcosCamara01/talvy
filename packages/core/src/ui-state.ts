import { z } from "zod";
import { TalvyError } from "./errors.js";
import type { SessionKey } from "./types.js";

export const MAX_UI_STATE_KEYS = 16;
/** Size limit of one value, as UTF-8 bytes of its JSON. */
export const MAX_UI_STATE_VALUE_BYTES = 4096;

const UI_STATE_KEY_PATTERN = /^[A-Za-z][A-Za-z0-9_.:-]{0,63}$/;
const RESERVED_UI_STATE_KEYS: ReadonlySet<string> = new Set([
  "__proto__",
  "constructor",
  "prototype",
]);

const uiStateKeySchema = z.string().regex(UI_STATE_KEY_PATTERN, {
  error: "Use 1 to 64 letters, digits or _ . : - and start with a letter",
});

/** What a person picked in the interface of one session, as JSON values by key. */
export type UiState = Readonly<Record<string, unknown>>;

export interface UiStateRow {
  readonly stateKey: string;
  readonly valueJson: string;
}

/** The three queries a session store supplies to createUiStateMethods. */
export interface UiStateQueries {
  /** Rows of one session, at most `limit` of them and in any order. */
  list(key: SessionKey, limit: number): Promise<readonly UiStateRow[]>;
  upsert(key: SessionKey, row: UiStateRow): Promise<void>;
  remove(key: SessionKey, stateKey: string): Promise<void>;
}

/** Each method returns the state of the session, for the writes as it is after the write. */
export interface UiStateMethods {
  setUiState(key: SessionKey, stateKey: string, value: unknown): Promise<UiState>;
  getUiState(key: SessionKey): Promise<UiState>;
  deleteUiState(key: SessionKey, stateKey: string): Promise<UiState>;
}

function parseUiStateKey(stateKey: string): string {
  const parsed = uiStateKeySchema.safeParse(stateKey);
  if (!parsed.success || RESERVED_UI_STATE_KEYS.has(parsed.data)) {
    throw new TalvyError("INVALID_INPUT", `Invalid UI state key ${JSON.stringify(stateKey)}`, {
      hint: RESERVED_UI_STATE_KEYS.has(stateKey)
        ? "Choose a key name that is not a reserved JavaScript object property."
        : `${parsed.success ? "Use a different key" : (parsed.error.issues[0]?.message ?? "Use a shorter key")}.`,
      ...(parsed.success ? {} : { details: parsed.error.issues }),
    });
  }
  return parsed.data;
}

/** Turns a value into the JSON text that gets stored, or throws when it is not JSON or is too large. */
export function encodeUiStateValue(value: unknown): string {
  let json: string | undefined;
  let cause: unknown;
  try {
    json = JSON.stringify(value);
  } catch (error) {
    cause = error;
  }
  if (json === undefined) {
    throw new TalvyError("INVALID_INPUT", "A UI state value must be representable as JSON", {
      hint: "Store ids, numbers, strings, booleans, or arrays and objects of them.",
      cause,
    });
  }
  const bytes = new TextEncoder().encode(json).byteLength;
  if (bytes > MAX_UI_STATE_VALUE_BYTES) {
    throw new TalvyError(
      "INVALID_INPUT",
      `The UI state value takes ${bytes} bytes, more than the limit of ${MAX_UI_STATE_VALUE_BYTES}`,
      { hint: "Store the selected ids instead of whole records." },
    );
  }
  return json;
}

function decodeUiStateValue({ stateKey, valueJson }: UiStateRow): unknown {
  try {
    return JSON.parse(valueJson);
  } catch (cause) {
    throw new TalvyError("INTERNAL_ERROR", `Stored UI state "${stateKey}" is not valid JSON`, { cause });
  }
}

function toUiState(rows: readonly UiStateRow[]): UiState {
  // Sorted here because databases collate differently, and a stable order keeps the prompt text stable.
  const sorted = [...rows].sort((a, b) => (a.stateKey < b.stateKey ? -1 : 1));
  const state: Record<string, unknown> = {};
  for (const row of sorted.slice(0, MAX_UI_STATE_KEYS)) {
    if (RESERVED_UI_STATE_KEYS.has(row.stateKey)) {
      continue;
    }
    state[row.stateKey] = decodeUiStateValue(row);
  }
  return state;
}

/** Adds the key, size and count rules to a store's queries, so every store enforces the same ones. */
export function createUiStateMethods(queries: UiStateQueries): UiStateMethods {
  const list = (key: SessionKey) => queries.list(key, MAX_UI_STATE_KEYS + 1);

  return {
    async setUiState(key, stateKey, value) {
      const name = parseUiStateKey(stateKey);
      const valueJson = encodeUiStateValue(value);
      const exists = (await list(key)).some((row) => row.stateKey === name);
      await queries.upsert(key, { stateKey: name, valueJson });
      const rows = await list(key);
      // Counted after the insert, because two requests can add a key at the same time.
      if (!exists && rows.length > MAX_UI_STATE_KEYS) {
        await queries.remove(key, name);
        throw new TalvyError(
          "INVALID_INPUT",
          `A session holds at most ${MAX_UI_STATE_KEYS} UI state keys`,
          { hint: "Delete a key you no longer need, or keep related values under one key." },
        );
      }
      return toUiState(rows);
    },

    async getUiState(key) {
      return toUiState(await list(key));
    },

    async deleteUiState(key, stateKey) {
      await queries.remove(key, parseUiStateKey(stateKey));
      return toUiState(await list(key));
    },
  };
}
