import raw from "./race.json" with { type: "json" };

export interface ToolCall {
  readonly tool: string;
  readonly target: string;
  /** Characters of JSON the tool handed back to the model. */
  readonly chars: number;
}

export interface RaceTask {
  readonly id: string;
  readonly label: string;
  readonly browser: readonly ToolCall[];
  readonly talvy: readonly ToolCall[];
}

export const race = raw as {
  readonly measuredOn: string;
  readonly definitions: { readonly browser: number; readonly talvy: number };
  readonly tasks: readonly RaceTask[];
  readonly gate: {
    readonly tool: string;
    readonly status: string;
    readonly summary: string;
    readonly confirmed: string;
    readonly replayStatus: number;
    readonly replayCode: string;
  };
};

/** How fast both marbles read in the hero. */
export const CHARS_PER_SECOND = 3000;

export const totalChars = (calls: readonly ToolCall[]): number => calls.reduce((sum, call) => sum + call.chars, 0);

export interface RunnerState {
  /** Share of the whole run, eased within each call so the marble stops at every one. */
  readonly progress: number;
  /** Index of the call being read, or the number of calls once done. */
  readonly call: number;
  readonly chars: number;
}

/** Constant speed with a soft start and stop, each over a fifth of the way. */
const glide = (t: number): number => (t < 0.2 ? 3.125 * t * t : t > 0.8 ? 1 - 3.125 * (1 - t) ** 2 : (t - 0.1) / 0.8);

export function runnerAt(calls: readonly ToolCall[], seconds: number): RunnerState {
  const total = totalChars(calls);
  const read = Math.min(total, Math.max(0, seconds) * CHARS_PER_SECOND);
  let before = 0;
  for (const [index, call] of calls.entries()) {
    if (read < before + call.chars) {
      const t = (read - before) / call.chars;
      return { progress: (before + call.chars * glide(t)) / total, call: index, chars: Math.round(read) };
    }
    before += call.chars;
  }
  return { progress: 1, call: calls.length, chars: total };
}
