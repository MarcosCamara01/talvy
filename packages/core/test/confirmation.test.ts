import { describe, expect, it, vi } from "vitest";
import {
  computePayloadHash,
  confirmedAction,
  verifyTurnReceipts,
  type ToolCallRecord,
} from "../src/index.js";

describe("verifyTurnReceipts", () => {
  it.each([0, 1])("does not let the receipt of one action hide that nobody knows about another", (unknownAt) => {
    const base = { entity: "orders", action: "refund", ids: ["o1"] };
    const calls = [{ toolName: "talvy_act", args: {}, result: { ...base, status: "executed", done: true, receiptId: "r1" } }];
    calls.splice(unknownAt, 0, {
      toolName: "talvy_act",
      args: {},
      result: { ...base, status: "outcome_unknown", done: false, receiptId: "r2", reason: "Nobody knows" } as never,
    });

    expect(verifyTurnReceipts({ expectedTools: ["talvy_act"], calls })).toEqual({
      kind: "outcome_unknown",
      receiptId: "r2",
      reason: "Nobody knows",
    });
  });

  it("confirms when an expected tool returns a valid executed receipt", () => {
    const calls: ToolCallRecord[] = [
      {
        toolName: "products_commit",
        args: { ids: [1, 2], action: "add_to_cart" },
        result: {
          status: "executed",
          done: true,
          receiptId: "rcpt_123",
          entity: "products",
          action: "add_to_cart",
          ids: [1, 2],
          total: null,
        },
      },
    ];

    const outcome = verifyTurnReceipts({
      calls,
      expectedTools: ["products_commit", "products_apply_selection"],
    });

    expect(outcome).toEqual({
      kind: "confirmed",
      receipt: {
        receiptId: "rcpt_123",
        toolName: "products_commit",
        entity: "products",
        action: "add_to_cart",
        ids: [1, 2],
        done: true,
        status: "executed",
      },
    });
  });

  it("returns awaiting_human_confirmation for staged irreversible actions even with _talvyCard envelope", () => {
    const confirmation = {
      confirmationId: "conf_1",
      entity: "orders",
      action: "checkout",
      summary: "Place order for 2 items",
      ids: [10, 11],
      total: null,
      expiresAt: "2026-12-22T00:05:00.000Z",
    };

    const calls: ToolCallRecord[] = [
      {
        toolName: "orders_commit",
        args: { ids: [10, 11], action: "checkout" },
        result: {
          status: "awaiting_human_confirmation",
          done: false,
          confirmation,
          _talvyCard: {
            kind: "talvy_card",
            entity: "orders",
            query: { action: "checkout", ids: [10, 11] },
            rows: [],
            ids: [10, 11],
            total: null,
            aggregate: { kind: "count" },
            count: 0,
            pendingConfirmation: confirmation,
          },
        },
      },
    ];

    const outcome = verifyTurnReceipts({
      calls,
      expectedTools: ["orders_commit"],
    });

    expect(outcome).toEqual({
      kind: "awaiting_human_confirmation",
      confirmation,
    });
  });

  it("returns rejected for guard_rejected results and tool errors", () => {
    const guardOutcome = verifyTurnReceipts({
      calls: [
        {
          toolName: "products_commit",
          args: { ids: [1], action: "add_to_cart" },
          result: {
            status: "guard_rejected",
            done: false,
            reason: "Item out of stock",
            total: null,
          },
        },
      ],
      expectedTools: ["products_commit"],
    });

    expect(guardOutcome).toEqual({
      kind: "rejected",
      reason: "Item out of stock",
    });

    const errorOutcome = verifyTurnReceipts({
      calls: [
        {
          toolName: "products_commit",
          args: { ids: [1], action: "add_to_cart" },
          isError: true,
          result: { error: { code: "FORBIDDEN", message: "Missing buyer role" } },
        },
      ],
      expectedTools: ["products_commit"],
    });

    expect(errorOutcome).toEqual({
      kind: "rejected",
      reason: "Missing buyer role",
    });
  });

  it("never accepts prose-only turns, unrelated tools, or forged receipts", () => {
    expect(
      verifyTurnReceipts({
        calls: [],
        expectedTools: ["products_commit"],
      }),
    ).toEqual({ kind: "unconfirmed", retried: false });

    expect(
      verifyTurnReceipts({
        calls: [
          {
            toolName: "products_select",
            args: {},
            result: {
              status: "executed",
              done: true,
              receiptId: "rcpt_wrong_tool",
              entity: "products",
              action: "add_to_cart",
              ids: [1],
              total: null,
            },
          },
        ],
        expectedTools: ["products_commit"],
      }),
    ).toEqual({ kind: "unconfirmed", retried: false });

    expect(
      verifyTurnReceipts({
        calls: [
          {
            toolName: "products_commit",
            args: {},
            result: { status: "executed", done: true },
          },
        ],
        expectedTools: ["products_commit"],
      }),
    ).toEqual({ kind: "unconfirmed", retried: false });
  });
});

describe("confirmedAction", () => {
  it("confirms in a single attempt when a valid receipt is returned", async () => {
    const runTurn = vi.fn(async () => ({
      text: "Added to cart.",
      calls: [
        {
          toolName: "products_apply_selection",
          args: { ref: "ref_1", action: "add_to_cart" },
          result: {
            status: "executed",
            done: true,
            receiptId: "rcpt_ok_1",
            entity: "products",
            action: "add_to_cart",
            ids: [1],
            total: null,
          },
        },
      ],
    }));

    const result = await confirmedAction({
      runTurn,
      expectedTools: ["products_apply_selection", "products_commit"],
      shouldRetryWhenZeroCalls: () => true,
    });

    expect(runTurn).toHaveBeenCalledTimes(1);
    expect(result.attempts).toBe(1);
    expect(result.outcome.kind).toBe("confirmed");
  });

  it("retries at most once when zero tool calls occurred and shouldRetryWhenZeroCalls returns true", async () => {
    let callCount = 0;
    const runTurn = vi.fn(async ({ isRetry }: { readonly isRetry: boolean }) => {
      callCount += 1;
      if (!isRetry) {
        return { text: "Done! I added the items to your cart.", calls: [] };
      }
      return {
        text: "Now added to your cart.",
        calls: [
          {
            toolName: "products_commit",
            args: { ids: [4], action: "add_to_cart" },
            result: {
              status: "executed",
              done: true,
              receiptId: "rcpt_retry_ok",
              entity: "products",
              action: "add_to_cart",
              ids: [4],
              total: null,
            },
          },
        ],
      };
    });

    const result = await confirmedAction({
      runTurn,
      expectedTools: ["products_commit"],
      shouldRetryWhenZeroCalls: () => true,
    });

    expect(callCount).toBe(2);
    expect(result.attempts).toBe(2);
    expect(result.outcome).toEqual({
      kind: "confirmed",
      receipt: {
        receiptId: "rcpt_retry_ok",
        toolName: "products_commit",
        entity: "products",
        action: "add_to_cart",
        ids: [4],
        done: true,
        status: "executed",
      },
    });
  });

  it("marks outcome unconfirmed with retried=true when retry also produces no receipt", async () => {
    const runTurn = vi.fn(async () => ({
      text: "Claimed done without calling any tool.",
      calls: [],
    }));

    const result = await confirmedAction({
      runTurn,
      expectedTools: ["products_commit"],
      shouldRetryWhenZeroCalls: () => true,
    });

    expect(runTurn).toHaveBeenCalledTimes(2);
    expect(result.attempts).toBe(2);
    expect(result.outcome).toEqual({ kind: "unconfirmed", retried: true });
  });

  it("never retries a failed or already attempted tool call", async () => {
    const runFailedTurn = vi.fn(async () => ({
      text: "Failed to add.",
      calls: [
        {
          toolName: "products_commit",
          args: { ids: [1], action: "add_to_cart" },
          isError: true,
          result: new Error("Database timeout"),
        },
      ],
    }));

    const failedResult = await confirmedAction({
      runTurn: runFailedTurn,
      expectedTools: ["products_commit"],
      shouldRetryWhenZeroCalls: () => true,
    });

    expect(runFailedTurn).toHaveBeenCalledTimes(1);
    expect(failedResult.attempts).toBe(1);
    expect(failedResult.outcome).toEqual({
      kind: "rejected",
      reason: "Database timeout",
    });

    const runMalformedTurn = vi.fn(async () => ({
      text: "Attempted call with unexpected shape.",
      calls: [
        {
          toolName: "products_commit",
          args: { ids: [1], action: "add_to_cart" },
          result: { unexpected: true },
        },
      ],
    }));

    const malformedResult = await confirmedAction({
      runTurn: runMalformedTurn,
      expectedTools: ["products_commit"],
      shouldRetryWhenZeroCalls: () => true,
    });

    expect(runMalformedTurn).toHaveBeenCalledTimes(1);
    expect(malformedResult.attempts).toBe(1);
    expect(malformedResult.outcome).toEqual({
      kind: "unconfirmed",
      retried: false,
    });
  });

  it("returns awaiting_human_confirmation immediately without retrying", async () => {
    const confirmation = {
      confirmationId: "conf_checkout_1",
      entity: "orders",
      action: "checkout",
      summary: "Confirm checkout for $199.00",
      ids: [7],
      total: 199,
      expiresAt: "2026-12-22T00:05:00.000Z",
    };

    const runTurn = vi.fn(async () => ({
      text: "Please confirm your order.",
      calls: [
        {
          toolName: "orders_commit",
          args: { ids: [7], action: "checkout" },
          result: {
            status: "awaiting_human_confirmation",
            done: false,
            confirmation,
          },
        },
      ],
    }));

    const result = await confirmedAction({
      runTurn,
      expectedTools: ["orders_commit"],
      shouldRetryWhenZeroCalls: () => true,
    });

    expect(runTurn).toHaveBeenCalledTimes(1);
    expect(result.attempts).toBe(1);
    expect(result.outcome).toEqual({
      kind: "awaiting_human_confirmation",
      confirmation,
    });
  });
});

describe("computePayloadHash", () => {
  it("produces deterministic SHA-256 hex independent of nested key ordering", async () => {
    const hashA = await computePayloadHash({
      entity: "orders",
      action: "checkout",
      ids: [1, 2],
      params: { shipping: { zip: "10001", city: "New York" }, coupon: "SAVE10" },
    });

    const hashB = await computePayloadHash({
      entity: "orders",
      action: "checkout",
      ids: [1, 2],
      params: { coupon: "SAVE10", shipping: { city: "New York", zip: "10001" } },
    });

    const hashC = await computePayloadHash({
      entity: "orders",
      action: "checkout",
      ids: [1, 3],
      params: { coupon: "SAVE10", shipping: { city: "New York", zip: "10001" } },
    });

    expect(hashA).toMatch(/^[a-f0-9]{64}$/);
    expect(hashA).toBe(hashB);
    expect(hashA).not.toBe(hashC);
  });
});
