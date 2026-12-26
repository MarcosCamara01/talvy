import { isReservedKey } from "./input.js";
import { TalvyError, encodeUiStateValue, type UiState } from "@talvy/core/client";

export interface UiStateSync {
  setUiState(key: string, value: unknown): Promise<void>;
  getUiState(): Promise<UiState>;
  flushUiState(): Promise<void>;
}

export interface UiStateView {
  /** The state to show, which is the stored one with local changes applied. */
  readonly uiState: UiState;
  /** Whether the server answered yet. Until then `uiState` holds only local changes. */
  readonly uiStateLoaded: boolean;
}

export interface UiStateSyncOptions {
  /** Reads the state from the server. */
  readonly load: () => Promise<UiState>;
  /** Stores one value, or deletes the key when the value is `undefined`. Returns the whole state after that. */
  readonly store: (key: string, value: unknown) => Promise<UiState>;
  /** Receives every change of the view. `wasStored` marks the end of a successful write. */
  readonly publish: (view: UiStateView, wasStored: boolean) => void;
}

interface LocalWrite {
  value: unknown;
  /** Whether `value` still has to be sent. Setting a value while a request runs leaves it waiting here. */
  unsent: boolean;
  /** Settles when the server stored the newest value, or refused it. */
  settled: Promise<void>;
}

function hasKey(record: UiState | null, key: string): boolean {
  return record !== null && Object.prototype.hasOwnProperty.call(record, key);
}

/** Keeps the interface ahead of the server: local values show at once and cover the stored ones until they settle. */
export function createUiStateSync({ load, store, publish }: UiStateSyncOptions): UiStateSync {
  let stored: UiState | null = null;
  let visible: UiState = {};
  let loading: Promise<UiState> | null = null;
  const writes = new Map<string, LocalWrite>();

  // An answer can arrive after a newer write finished, and it does not include that write. The clock tells the
  // order: `confirmedAt` holds when the server last confirmed each key.
  let clock = 0;
  const confirmedAt = new Map<string, number>();

  function accept(answer: UiState, sentAt: number): void {
    const next: Record<string, unknown> = {};
    for (const key of new Set([...Object.keys(answer), ...Object.keys(stored ?? {})])) {
      const source = (confirmedAt.get(key) ?? 0) > sentAt ? stored : answer;
      if (!isReservedKey(key) && hasKey(source, key)) {
        next[key] = source?.[key];
      }
    }
    stored = next;
  }

  function show(wasStored: boolean): void {
    const next: Record<string, unknown> = { ...stored };
    for (const [key, { value }] of writes) {
      if (value === undefined) {
        delete next[key];
      } else {
        next[key] = value;
      }
    }
    // Answers are parsed from JSON, so equal values come back as new objects. Keeping the old one avoids renders.
    for (const key of Object.keys(next)) {
      const previous = visible[key];
      if (hasKey(visible, key) && JSON.stringify(previous) === JSON.stringify(next[key])) {
        next[key] = previous;
      }
    }
    visible = next;
    publish({ uiState: visible, uiStateLoaded: stored !== null }, wasStored);
  }

  async function send(key: string, write: LocalWrite): Promise<void> {
    while (write.unsent) {
      write.unsent = false;
      clock += 1;
      const sentAt = clock;
      try {
        accept(await store(key, write.value), sentAt);
      } catch (error) {
        if (write.unsent) {
          continue;
        }
        writes.delete(key);
        show(false);
        throw error;
      }
      clock += 1;
      confirmedAt.set(key, clock);
      if (!write.unsent) {
        writes.delete(key);
      }
      show(true);
    }
  }

  return {
    async setUiState(key, value) {
      if (isReservedKey(key)) {
        throw new TalvyError("INVALID_INPUT", "Reserved UI state key");
      }
      const copy: unknown = value === undefined ? undefined : JSON.parse(encodeUiStateValue(value));
      const running = writes.get(key);
      if (running !== undefined) {
        running.value = copy;
        running.unsent = true;
        show(false);
        return running.settled;
      }
      const write: LocalWrite = { value: copy, unsent: true, settled: Promise.resolve() };
      writes.set(key, write);
      show(false);
      write.settled = send(key, write);
      return write.settled;
    },

    getUiState() {
      loading ??= (async () => {
        clock += 1;
        const sentAt = clock;
        try {
          accept(await load(), sentAt);
          show(false);
          return visible;
        } finally {
          loading = null;
        }
      })();
      return loading;
    },

    async flushUiState() {
      while (writes.size > 0) {
        await Promise.allSettled([...writes.values()].map((write) => write.settled));
      }
    },
  };
}
