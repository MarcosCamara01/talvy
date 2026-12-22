import {
  actionExecutionResultSchema,
  type EntityId,
  type PendingConfirmationView,
} from "./types.js";

export interface ToolCallRecord {
  readonly toolName: string;
  readonly args: Readonly<Record<string, unknown>>;
  readonly result: unknown;
  readonly isError?: boolean;
}

export interface MutationReceipt {
  readonly receiptId: string;
  readonly toolName: string;
  readonly entity: string;
  readonly action: string;
  readonly ids: readonly EntityId[];
  readonly done: true;
  readonly status: "executed";
}

export type ConfirmationOutcome =
  | { readonly kind: "confirmed"; readonly receipt: MutationReceipt }
  | {
      readonly kind: "awaiting_human_confirmation";
      readonly confirmation: PendingConfirmationView;
    }
  | { readonly kind: "rejected"; readonly reason: string }
  | { readonly kind: "unconfirmed"; readonly retried: boolean };

export interface VerifyTurnReceiptsInput {
  readonly calls: readonly ToolCallRecord[];
  readonly expectedTools: readonly string[];
}

export interface TurnExecutionResult<TExtra = unknown> {
  readonly text: string;
  readonly calls: readonly ToolCallRecord[];
  readonly extra?: TExtra;
}

export interface ConfirmedActionInput<TExtra = unknown> {
  readonly runTurn: (attempt: { readonly isRetry: boolean }) => Promise<TurnExecutionResult<TExtra>>;
  readonly expectedTools: readonly string[];
  readonly shouldRetryWhenZeroCalls: (first: TurnExecutionResult<TExtra>) => boolean;
}

export interface ConfirmedActionResult<TExtra = unknown> {
  readonly turn: TurnExecutionResult<TExtra>;
  readonly outcome: ConfirmationOutcome;
  readonly attempts: 1 | 2;
}

export interface PayloadHashInput {
  readonly entity: string;
  readonly action: string;
  readonly ids: readonly EntityId[];
  readonly params: Readonly<Record<string, unknown>>;
  readonly rows?: readonly Readonly<Record<string, unknown>>[];
}

function isPlainRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function stripUiCardEnvelope(result: unknown): unknown {
  if (!isPlainRecord(result) || !Object.prototype.hasOwnProperty.call(result, "_talvyCard")) {
    return result;
  }
  const stripped: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(result)) {
    if (key !== "_talvyCard") {
      stripped[key] = value;
    }
  }
  return stripped;
}

function extractErrorReason(result: unknown): string {
  if (typeof result === "string" && result.trim().length > 0) {
    return result;
  }
  if (result instanceof Error && result.message.trim().length > 0) {
    return result.message;
  }
  if (isPlainRecord(result)) {
    const directMessage = result["message"];
    if (typeof directMessage === "string" && directMessage.trim().length > 0) {
      return directMessage;
    }
    const nestedError = result["error"];
    if (isPlainRecord(nestedError)) {
      const nestedMessage = nestedError["message"];
      if (typeof nestedMessage === "string" && nestedMessage.trim().length > 0) {
        return nestedMessage;
      }
    }
  }
  return "Tool execution failed";
}

export function verifyTurnReceipts(input: VerifyTurnReceiptsInput): ConfirmationOutcome {
  const expectedSet = new Set(input.expectedTools);
  if (expectedSet.size === 0) {
    return { kind: "unconfirmed", retried: false };
  }

  let awaitingOutcome:
    | {
        readonly kind: "awaiting_human_confirmation";
        readonly confirmation: PendingConfirmationView;
      }
    | undefined;
  let rejectedOutcome: { readonly kind: "rejected"; readonly reason: string } | undefined;

  for (let i = input.calls.length - 1; i >= 0; i -= 1) {
    const call = input.calls[i];
    if (call === undefined || !expectedSet.has(call.toolName)) {
      continue;
    }

    if (call.isError === true) {
      if (rejectedOutcome === undefined) {
        rejectedOutcome = {
          kind: "rejected",
          reason: extractErrorReason(call.result),
        };
      }
      continue;
    }

    const candidate = stripUiCardEnvelope(call.result);
    const parsed = actionExecutionResultSchema.safeParse(candidate);
    if (!parsed.success) {
      continue;
    }

    const result = parsed.data;
    switch (result.status) {
      case "executed":
        return {
          kind: "confirmed",
          receipt: {
            receiptId: result.receiptId,
            toolName: call.toolName,
            entity: result.entity,
            action: result.action,
            ids: result.ids,
            done: true,
            status: "executed",
          },
        };
      case "awaiting_human_confirmation":
        if (awaitingOutcome === undefined) {
          awaitingOutcome = {
            kind: "awaiting_human_confirmation",
            confirmation: result.confirmation,
          };
        }
        break;
      case "guard_rejected":
        if (rejectedOutcome === undefined) {
          rejectedOutcome = {
            kind: "rejected",
            reason: result.reason,
          };
        }
        break;
      default: {
        const _exhaustive: never = result;
        return _exhaustive;
      }
    }
  }

  if (awaitingOutcome !== undefined) {
    return awaitingOutcome;
  }
  if (rejectedOutcome !== undefined) {
    return rejectedOutcome;
  }
  return { kind: "unconfirmed", retried: false };
}

export async function confirmedAction<TExtra = unknown>(
  input: ConfirmedActionInput<TExtra>,
): Promise<ConfirmedActionResult<TExtra>> {
  const first = await input.runTurn({ isRetry: false });
  const firstOutcome = verifyTurnReceipts({
    calls: first.calls,
    expectedTools: input.expectedTools,
  });

  if (firstOutcome.kind !== "unconfirmed") {
    return {
      turn: first,
      outcome: firstOutcome,
      attempts: 1,
    };
  }

  // Never re-submit when any tool call was already attempted in the turn.
  if (first.calls.length > 0 || !input.shouldRetryWhenZeroCalls(first)) {
    return {
      turn: first,
      outcome: firstOutcome,
      attempts: 1,
    };
  }

  const second = await input.runTurn({ isRetry: true });
  const secondOutcome = verifyTurnReceipts({
    calls: second.calls,
    expectedTools: input.expectedTools,
  });

  if (secondOutcome.kind === "unconfirmed") {
    return {
      turn: second,
      outcome: { kind: "unconfirmed", retried: true },
      attempts: 2,
    };
  }

  return {
    turn: second,
    outcome: secondOutcome,
    attempts: 2,
  };
}

function canonicalizeJson(value: unknown): string {
  if (value === null) {
    return "null";
  }
  if (typeof value === "string" || typeof value === "boolean") {
    return JSON.stringify(value);
  }
  if (typeof value === "number") {
    return Number.isFinite(value) ? JSON.stringify(value) : "null";
  }
  if (Array.isArray(value)) {
    const items = value.map((item) =>
      item === undefined ? "null" : canonicalizeJson(item),
    );
    return `[${items.join(",")}]`;
  }
  if (typeof value === "object") {
    const record: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value)) {
      if (entry !== undefined) {
        record[key] = entry;
      }
    }
    const keys = Object.keys(record).sort();
    const entries = keys.map((key) => `${JSON.stringify(key)}:${canonicalizeJson(record[key])}`);
    return `{${entries.join(",")}}`;
  }
  return "null";
}

function toHex(buffer: ArrayBuffer): string {
  const bytes = new Uint8Array(buffer);
  let out = "";
  for (const byte of bytes) {
    out += byte.toString(16).padStart(2, "0");
  }
  return out;
}

export async function computePayloadHash(input: PayloadHashInput): Promise<string> {
  const canonical = canonicalizeJson({
    entity: input.entity,
    action: input.action,
    ids: input.ids,
    params: input.params,
    ...(input.rows !== undefined ? { rows: input.rows } : {}),
  });
  const encoded = new TextEncoder().encode(canonical);
  const digest = await globalThis.crypto.subtle.digest("SHA-256", encoded);
  return toHex(digest);
}
