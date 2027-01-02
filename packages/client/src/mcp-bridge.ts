import {
  DEFAULT_HTTP_STATUS_BY_CODE,
  TalvyError,
  TalvyPostCommitError,
  talvyErrorEnvelopeSchema,
  type TalvyErrorCode,
} from "@talvy/core/client";
import { z } from "zod";
import { parseUrlSafe } from "./browser-utils.js";
import {
  talvyActionResponseSchema,
  talvyQueryResponseSchema,
  talvyStateResponseSchema,
} from "./protocol.js";
import type { TalvyClientTransport } from "./rpc.js";

export interface McpTargetWindow {
  postMessage(message: unknown, targetOrigin: string): void;
}

export interface McpAppTransportOptions {
  readonly targetWindow?: McpTargetWindow;
  readonly targetOrigin?: string;
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
}

type McpRpcMethod =
  | "talvy/query"
  | "talvy/action"
  | "talvy/confirm"
  | "talvy/state";

interface PendingRpcCall {
  readonly resolve: (value: unknown) => void;
  readonly reject: (reason: unknown) => void;
  readonly timer: ReturnType<typeof setTimeout>;
  readonly expectedSource: unknown;
}

const DEFAULT_TIMEOUT_MS = 15_000;

const jsonRpcErrorSchema = z.strictObject({
  code: z.union([z.number(), z.string()]),
  message: z.string(),
  data: z.unknown().optional(),
});

const jsonRpcResponseSchema = z.strictObject({
  jsonrpc: z.literal("2.0"),
  id: z.string().min(1),
  result: z.unknown().optional(),
  error: jsonRpcErrorSchema.optional(),
}).refine(({ result, error }) => (result !== undefined) !== (error !== undefined));

const errorCodeDataSchema = z.object({
  code: z.string().min(1),
});

function isTalvyErrorCode(value: string): value is TalvyErrorCode {
  return Object.prototype.hasOwnProperty.call(DEFAULT_HTTP_STATUS_BY_CODE, value);
}

function extractTalvyErrorCode(
  code: number | string,
  data: unknown,
): TalvyErrorCode {
  if (typeof code === "string" && isTalvyErrorCode(code)) {
    return code;
  }
  const parsedData = errorCodeDataSchema.safeParse(data);
  if (parsedData.success && isTalvyErrorCode(parsedData.data.code)) {
    return parsedData.data.code;
  }
  return "INTERNAL_ERROR";
}

function parseRpcResult<T>(
  schema: z.ZodType<T>,
  payload: unknown,
  method: McpRpcMethod,
): T {
  const parsed = schema.safeParse(payload);
  if (!parsed.success) {
    throw new TalvyError(
      "INTERNAL_ERROR",
      `Invalid MCP Apps response for ${method}`,
      { details: parsed.error.issues },
    );
  }
  return parsed.data;
}

function isValidHttpOrigin(value: string): boolean {
  const parsed = parseUrlSafe(value);
  return (
    parsed !== null &&
    (parsed.protocol === "http:" || parsed.protocol === "https:") &&
    parsed.origin === value &&
    parsed.username === "" &&
    parsed.password === ""
  );
}

export function createMcpAppTransport(
  options?: McpAppTransportOptions,
): TalvyClientTransport {
  const explicitTargetOrigin = options?.targetOrigin;
  const targetOrigin = explicitTargetOrigin ?? globalThis.location?.origin;
  const signal = options?.signal;
  const timeoutMs = options?.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const pending = new Map<string, PendingRpcCall>();
  let listening = false;

  function detachListenerIfIdle(): void {
    if (listening && pending.size === 0 && typeof window !== "undefined") {
      window.removeEventListener("message", handleMessage);
      listening = false;
    }
  }

  signal?.addEventListener("abort", () => {
    for (const entry of pending.values()) {
      clearTimeout(entry.timer);
      entry.reject(signal.reason);
    }
    pending.clear();
    detachListenerIfIdle();
  }, { once: true });

  function handleMessage(event: MessageEvent<unknown>): void {
    if (event.origin !== targetOrigin) return;
    const parsed = jsonRpcResponseSchema.safeParse(event.data);
    if (!parsed.success) {
      return;
    }

    const entry = pending.get(parsed.data.id);
    if (entry === undefined) {
      return;
    }

    if (event.source !== entry.expectedSource) {
      return;
    }

    pending.delete(parsed.data.id);
    clearTimeout(entry.timer);
    detachListenerIfIdle();

    if (parsed.data.error !== undefined) {
      const failure = talvyErrorEnvelopeSchema.safeParse({ error: parsed.data.error.data });
      if (failure.success && "committed" in failure.data.error) {
        entry.reject(new TalvyPostCommitError(failure.data.error.receiptId));
        return;
      }
      const errorCode = extractTalvyErrorCode(
        parsed.data.error.code,
        parsed.data.error.data,
      );
      entry.reject(
        new TalvyError(errorCode, parsed.data.error.message, {
          details: parsed.data.error.data,
        }),
      );
      return;
    }

    entry.resolve(parsed.data.result);
  }

  function resolveTargetWindow(): McpTargetWindow {
    if (options?.targetWindow !== undefined) {
      return options.targetWindow;
    }
    if (typeof window !== "undefined" && window.parent !== undefined) {
      return window.parent;
    }
    throw new TalvyError(
      "INTERNAL_ERROR",
      "MCP Apps bridge requires a browser window environment",
    );
  }

  function sendRequest<T>(
    method: McpRpcMethod,
    params: unknown,
    schema: z.ZodType<T>,
  ): Promise<T> {
    if (typeof window === "undefined") {
      return Promise.reject(
        new TalvyError(
          "INTERNAL_ERROR",
          "MCP Apps bridge requires a browser window environment",
        ),
      );
    }

    if (signal?.aborted) return Promise.reject(signal.reason);
    if (
      explicitTargetOrigin === undefined &&
      (!targetOrigin || targetOrigin === "null")
    ) {
      return Promise.reject(
        new TalvyError(
          "INVALID_INPUT",
          'MCP Apps bridge cannot infer targetOrigin from an opaque/sandboxed origin ("null"); pass an explicit targetOrigin option (or target-origin attribute on <talvy-card>)',
        ),
      );
    }
    if (!targetOrigin || !isValidHttpOrigin(targetOrigin)) {
      return Promise.reject(
        new TalvyError(
          "INVALID_INPUT",
          'MCP Apps requires a specific http/https targetOrigin (cannot be "*" or "null")',
        ),
      );
    }
    const target = resolveTargetWindow();
    const id = `talvy-mcp-${crypto.randomUUID()}`;

    if (!listening) {
      window.addEventListener("message", handleMessage);
      listening = true;
    }

    return new Promise<unknown>((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        detachListenerIfIdle();
        reject(
          new TalvyError(
            "INTERNAL_ERROR",
            `MCP Apps request ${method} timed out after ${timeoutMs}ms`,
          ),
        );
      }, timeoutMs);

      pending.set(id, {
        resolve,
        reject,
        timer,
        expectedSource: target,
      });

      try {
        target.postMessage(
          {
            jsonrpc: "2.0",
            id,
            method,
            params,
          },
          targetOrigin,
        );
      } catch (error) {
        pending.delete(id);
        clearTimeout(timer);
        detachListenerIfIdle();
        reject(
          new TalvyError(
            "INTERNAL_ERROR",
            `Failed to post MCP Apps message for ${method}`,
            { cause: error },
          ),
        );
      }
    }).then((result) => parseRpcResult(schema, result, method));
  }

  return {
    query(req) {
      return sendRequest("talvy/query", req, talvyQueryResponseSchema);
    },
    act(req) {
      return sendRequest("talvy/action", req, talvyActionResponseSchema);
    },
    confirm(req) {
      return sendRequest("talvy/confirm", req, talvyActionResponseSchema);
    },
    getState() {
      return sendRequest("talvy/state", {}, talvyStateResponseSchema);
    },
  };
}
