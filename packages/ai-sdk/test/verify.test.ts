import { describe, expect, it } from "vitest";
import {
  extractToolCallsFromSteps,
  verifyAiSdkResult,
  type AiSdkStepLike,
} from "../src/index.js";

describe("extractToolCallsFromSteps and verifyAiSdkResult", () => {
  it("does not confirm a mismatched or ambiguous tool call", () => {
    const call = { toolName: "talvy_act", toolCallId: "one", input: { entity: "products", action: "restock" } };
    const output = {
      status: "executed", done: true, receiptId: "receipt", entity: "products", action: "restock", ids: [1],
    };
    const result = { toolName: call.toolName, toolCallId: call.toolCallId, output };
    for (const step of [
      { toolCalls: [{ ...call, toolName: "talvy_query" }], toolResults: [result] },
      { toolCalls: [call], toolResults: [{ ...result, toolCallId: "other" }] },
      { toolCalls: [call], toolResults: [{ ...result, output: { ...output, action: "delete" } }] },
      { toolCalls: [call], toolResults: [{ ...result, output: { ...output, entity: "other" } }] },
      { toolCalls: [call, call], toolResults: [result] },
      { toolCalls: [call], toolResults: [result, result] },
    ]) {
      expect(verifyAiSdkResult({ steps: [step], expectedWriteTools: ["talvy_act"] }).kind).not.toBe("confirmed");
    }
  });

  it("keeps stream diagnostics out of the ledger and rejection reason", () => {
    const steps = [{ content: [{
      type: "tool-error", toolName: "talvy_act", toolCallId: "one",
      error: { message: "private SQL", stack: "private trace", cause: "private" },
    }] }];
    const records = extractToolCallsFromSteps(steps);
    expect(records[0]?.isError).toBe(true);
    expect(JSON.stringify(records)).not.toContain("private");
    expect(verifyAiSdkResult({ steps, expectedWriteTools: ["talvy_act"] })).toEqual({
      kind: "rejected", reason: "Tool execution failed",
    });
  });

  it("drops diagnostics even when a failed tool returns them as output", () => {
    const output = {
      isError: true, error: { code: "INTERNAL_ERROR", message: "private SQL", details: "private" },
    };
    const steps = [{ toolResults: [{ toolName: "talvy_act", output }] }];
    expect(JSON.stringify(extractToolCallsFromSteps(steps))).not.toContain("private");
  });

  it("verifies a confirmed mutation receipt from AI SDK v7 toolResults (output property)", () => {
    const steps: readonly AiSdkStepLike[] = [
      {
        toolCalls: [
          {
            toolCallId: "tc_1",
            toolName: "products_commit",
            input: { ids: [1, 2], action: "restock", params: { stock: 25 } },
          },
        ],
        toolResults: [
          {
            type: "tool-result",
            toolCallId: "tc_1",
            toolName: "products_commit",
            input: { ids: [1, 2], action: "restock", params: { stock: 25 } },
            output: {
              status: "executed",
              done: true,
              receiptId: "rcpt_123",
              entity: "products",
              action: "restock",
              ids: [1, 2],
              total: null,
            },
          },
        ],
      },
    ];

    const calls = extractToolCallsFromSteps(steps);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.toolName).toBe("products_commit");
    expect(calls[0]?.args).toEqual({
      ids: [1, 2],
      action: "restock",
      params: { stock: 25 },
    });

    const outcome = verifyAiSdkResult({
      steps,
      expectedWriteTools: ["products_commit", "products_apply_selection"],
    });

    expect(outcome).toEqual({
      kind: "confirmed",
      receipt: {
        receiptId: "rcpt_123",
        toolName: "products_commit",
        entity: "products",
        action: "restock",
        ids: [1, 2],
        done: true,
        status: "executed",
      },
    });
  });

  it("verifies awaiting_human_confirmation when an irreversible action stages a confirmation card", () => {
    const confirmation = {
      confirmationId: "conf_abc",
      entity: "products",
      action: "archive",
      summary: "Archive 1 product",
      ids: [1],
      total: null,
      expiresAt: "2026-12-22T01:00:00.000Z",
    };

    const steps: readonly AiSdkStepLike[] = [
      {
        toolResults: [
          {
            toolCallId: "tc_2",
            toolName: "products_commit",
            args: { ids: [1], action: "archive" },
            result: {
              status: "awaiting_human_confirmation",
              done: false,
              confirmation,
              _talvyCard: {
                kind: "talvy_card",
                entity: "products",
                query: { action: "archive", ids: [1] },
                rows: [{ id: 1, name: "Mug" }],
                ids: [1],
                total: null,
                aggregate: { kind: "count" },
                count: 1,
                pendingConfirmation: confirmation,
              },
            },
          },
        ],
      },
    ];

    const outcome = verifyAiSdkResult({
      steps,
      expectedWriteTools: ["products_commit"],
    });

    expect(outcome).toEqual({
      kind: "awaiting_human_confirmation",
      confirmation,
    });
  });

  it("leaves cards out of the records, because they repeat the rows, but keeps the card field of another tool", () => {
    const row = { id: 1, name: "Mug" };
    const card = {
      kind: "talvy_card",
      entity: "products",
      query: {},
      rows: [row],
      ids: [1],
      total: 1,
      aggregate: { kind: "count" },
      count: 1,
    };
    const confirmation = {
      confirmationId: "conf_abc",
      entity: "products",
      action: "archive",
      summary: "Archive 1 product",
      ids: [1],
      total: null,
      expiresAt: "2026-12-22T01:00:00.000Z",
    };
    const outputs = {
      products_select: { entity: "products", count: 1, preview: [row], _talvyCard: card },
      products_commit: { status: "awaiting_human_confirmation", done: false, confirmation, card, _talvyCard: card },
      payment_method: { card: { brand: "visa", last4: "4242" } },
    };

    const records = extractToolCallsFromSteps([
      { toolResults: Object.entries(outputs).map(([toolName, output]) => ({ toolName, input: {}, output })) },
    ]);

    expect(records.map((record) => record.result)).toEqual([
      { entity: "products", count: 1, preview: [row] },
      { status: "awaiting_human_confirmation", done: false, confirmation },
      outputs.payment_method,
    ]);
  });

  it("verifies rejected outcome for guard_rejected and TalvyError tool outputs", () => {
    const guardSteps: readonly AiSdkStepLike[] = [
      {
        toolResults: [
          {
            toolCallId: "tc_guard",
            toolName: "products_apply_selection",
            input: { ref: "ref_1", action: "discount" },
            output: {
              status: "guard_rejected",
              done: false,
              reason: "Cannot discount out-of-stock product",
              total: null,
            },
          },
        ],
      },
    ];

    expect(
      verifyAiSdkResult({
        steps: guardSteps,
        expectedWriteTools: ["products_apply_selection"],
      }),
    ).toEqual({
      kind: "rejected",
      reason: "Cannot discount out-of-stock product",
    });

    const talvyErrSteps: readonly AiSdkStepLike[] = [
      {
        toolResults: [
          {
            toolCallId: "tc_err",
            toolName: "products_commit",
            input: { ids: [1], action: "restock" },
            output: {
              isError: true,
              error: {
                code: "FORBIDDEN",
                message: 'Not authorized to execute "restock" on entity "products"',
              },
            },
          },
        ],
      },
    ];

    expect(
      verifyAiSdkResult({
        steps: talvyErrSteps,
        expectedWriteTools: ["products_commit"],
      }),
    ).toEqual({
      kind: "rejected",
      reason: 'Not authorized to execute "restock" on entity "products"',
    });
  });

  it("returns unconfirmed when model emits prose with zero write tool calls", () => {
    const emptySteps: readonly AiSdkStepLike[] = [
      {
        toolCalls: [],
        toolResults: [],
      },
    ];

    expect(
      verifyAiSdkResult({
        steps: emptySteps,
        expectedWriteTools: ["products_commit", "products_apply_selection"],
      }),
    ).toEqual({
      kind: "unconfirmed",
      retried: false,
    });

    const readOnlySteps: readonly AiSdkStepLike[] = [
      {
        toolResults: [
          {
            toolCallId: "tc_read",
            toolName: "products_select",
            input: {},
            output: {
              entity: "products",
              count: 1,
              total: 1,
              aggregate: { kind: "count" },
              ids: [1],
            },
          },
        ],
      },
    ];

    expect(
      verifyAiSdkResult({
        steps: readOnlySteps,
        expectedWriteTools: ["products_commit"],
      }),
    ).toEqual({
      kind: "unconfirmed",
      retried: false,
    });
  });
});
