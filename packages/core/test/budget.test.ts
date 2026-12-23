import { describe, expect, it, vi } from "vitest";
import {
  budgetBatchOutput,
  budgetExpandOutput,
  budgetSelectOutput,
  decodeColumnarRows,
  defaultEstimateTokens,
  encodeColumnarRows,
  fingerprintRow,
  isTalvyError,
  type BatchSelectToolResult,
  type CardDescriptor,
  type ExpandToolResult,
  type SelectToolResult,
} from "../src/index.js";

function makeCard(rows: readonly Record<string, unknown>[], ids: readonly number[]): CardDescriptor {
  return {
    kind: "talvy_card",
    entity: "products",
    query: { limit: rows.length },
    rows,
    ids,
    total: rows.length,
    aggregate: { kind: "count" },
    count: rows.length,
    ref: "r1",
  };
}

function makeSelectOutput(
  rowsInput?: readonly Record<string, unknown>[],
  overrides?: Partial<SelectToolResult>,
): SelectToolResult {
  const rows = rowsInput ?? [
    { id: 1, name: "Mechanical Keyboard", description: "Compact tactile keyboard", price: 120 },
    { id: 2, name: "Ergonomic Mouse", description: "Wireless vertical mouse", price: 85 },
    { id: 3, name: "USB-C Dock", description: "12-port aluminum hub", price: 95 },
  ];
  const ids = rows.map((row) => Number(row["id"]));
  const table = encodeColumnarRows(rows);
  return {
    entity: "products",
    count: rows.length,
    total: rows.length,
    aggregate: { kind: "count" },
    ref: "r1",
    cols: table.cols,
    rows: table.rows,
    _talvyCard: makeCard(rows, ids),
    ...overrides,
  };
}

describe("defaultEstimateTokens and pluggable estimator", () => {
  it("computes ceil(text.length / 3.5)", () => {
    expect(defaultEstimateTokens("")).toBe(0);
    expect(defaultEstimateTokens("abc")).toBe(1);
    expect(defaultEstimateTokens("1234567")).toBe(2);
    expect(defaultEstimateTokens("12345678")).toBe(3);
  });

  it("uses custom estimateTokens callback when provided", () => {
    const output = makeSelectOutput();
    const customEstimator = vi.fn((text: string) => text.length);

    const result = budgetSelectOutput({
      output,
      maxResponseTokens: 10_000,
      estimateTokens: customEstimator,
    });

    expect(customEstimator).toHaveBeenCalledTimes(1);
    expect(result).toBe(output);
  });

  it("rejects non-positive or non-integer maxResponseTokens", () => {
    const output = makeSelectOutput();

    for (const invalid of [0, -10, 12.5]) {
      try {
        budgetSelectOutput({ output, maxResponseTokens: invalid });
        throw new Error("Expected TalvyError");
      } catch (err) {
        expect(isTalvyError(err)).toBe(true);
        if (isTalvyError(err)) {
          expect(err.code).toBe("INVALID_INPUT");
        }
      }
    }
  });
});

describe("budgetSelectOutput progressive degradation and _talvyCard preservation", () => {
  it("deduplicates unchanged columnar rows into seenIds without mutating _talvyCard", () => {
    const rows = [
      { id: 1, name: "Mechanical Keyboard", description: "Compact tactile keyboard", price: 120 },
      { id: 2, name: "Ergonomic Mouse", description: "Wireless vertical mouse", price: 85 },
      { id: 3, name: "USB-C Dock", description: "12-port aluminum hub", price: 95 },
    ];
    const output = makeSelectOutput(rows);
    const [row1, row2, row3] = rows;
    if (row1 === undefined || row2 === undefined || row3 === undefined) {
      throw new Error("Expected rows");
    }

    const rowFingerprints = new Map<string, string>([
      ["1", fingerprintRow(row1)],
      ["2", fingerprintRow(row2)],
      ["3", fingerprintRow(row3)],
    ]);
    const seenRowFingerprints = new Map<string, string>([
      ["1", fingerprintRow(row1)],
      ["2", fingerprintRow({ ...row2, price: 999 })],
    ]);

    const result = budgetSelectOutput({
      output,
      seenRowFingerprints,
      rowFingerprints,
    });

    expect(result.seenIds).toEqual([1]);
    expect(decodeColumnarRows({ cols: result.cols, rows: result.rows })).toEqual([row2, row3]);
    expect(result._talvyCard).toBe(output._talvyCard);
    expect(result._talvyCard.rows).toHaveLength(3);
    expect(result._talvyCard.rows[0]).toEqual(row1);
  });

  it("clips strings longer than 120 chars inside columnar rows before trimming rows", () => {
    const longDescription = "A".repeat(400);
    const rows = [
      { id: 1, name: "Keyboard", description: longDescription, meta: { note: "B".repeat(250) } },
      { id: 2, name: "Mouse", description: "Short description", meta: null },
    ];
    const output = makeSelectOutput(rows);

    const { _talvyCard: _ignored, ...llmBefore } = output;
    const tokensBefore = defaultEstimateTokens(JSON.stringify(llmBefore));

    const clippedTargetBudget = Math.floor(tokensBefore * 0.65);
    const result = budgetSelectOutput({
      output,
      maxResponseTokens: clippedTargetBudget,
    });

    const decoded = decodeColumnarRows({ cols: result.cols, rows: result.rows });
    expect(decoded).toHaveLength(2);
    const firstRow = decoded[0];
    expect(typeof firstRow?.["description"]).toBe("string");
    if (typeof firstRow?.["description"] === "string") {
      expect(firstRow["description"].length).toBeLessThanOrEqual(120);
      expect(firstRow["description"].endsWith("…")).toBe(true);
    }
    const nestedMeta = firstRow?.["meta"];
    expect(typeof nestedMeta === "object" && nestedMeta !== null).toBe(true);
    if (typeof nestedMeta === "object" && nestedMeta !== null && "note" in nestedMeta) {
      expect(typeof nestedMeta.note === "string" && nestedMeta.note.length <= 120).toBe(true);
    }
    expect(result.truncated).toBeUndefined();
    expect(result._talvyCard).toBe(output._talvyCard);
    expect(result._talvyCard.rows[0]?.["description"]).toBe(longDescription);
  });

  it("progressively trims columnar rows and attaches truncated metadata while preserving _talvyCard", () => {
    const rows = Array.from({ length: 12 }, (_, i) => ({
      id: i + 1,
      name: `Product number ${i + 1}`,
      summary: `Summary payload for item ${i + 1} with extra text`,
    }));
    const output = makeSelectOutput(rows);

    const result = budgetSelectOutput({
      output,
      maxResponseTokens: 130,
    });

    expect(result.count).toBe(12);
    expect(result.total).toBe(12);
    expect(result.ref).toBe("r1");
    expect(result.rows.length).toBeGreaterThan(0);
    expect(result.rows.length).toBeLessThan(12);
    expect(result.truncated).toEqual({
      shownIds: result.rows.length,
      totalIds: 12,
      hint: "Use narrower filters, fields projection, or smaller limit to inspect remaining records.",
    });
    expect(result._talvyCard).toBe(output._talvyCard);
    expect(result._talvyCard.rows).toHaveLength(12);
  });

  it("falls back to zero rows with truncated metadata under an extreme token budget", () => {
    const rows = Array.from({ length: 40 }, (_, i) => ({ id: i + 1, name: `Item ${i + 1}` }));
    const output = makeSelectOutput(rows);

    const result = budgetSelectOutput({
      output,
      maxResponseTokens: 10,
    });

    expect(result.rows).toEqual([]);
    expect(result.truncated).toEqual({
      shownIds: 0,
      totalIds: 40,
      hint: "Use narrower filters, fields projection, or smaller limit to inspect remaining records.",
    });
    expect(result._talvyCard).toBe(output._talvyCard);
    expect(result._talvyCard.rows).toHaveLength(40);
  });

  it("ignores _talvyCard size when calculating token budget", () => {
    const hugeCardRows = Array.from({ length: 200 }, (_, i) => ({
      id: i + 1,
      name: `Product ${i + 1}`,
      blob: "Z".repeat(500),
    }));
    const output = makeSelectOutput(
      [
        { id: 1, name: "A" },
        { id: 2, name: "B" },
      ],
      { _talvyCard: makeCard(hugeCardRows, [1, 2]) },
    );

    const result = budgetSelectOutput({
      output,
      maxResponseTokens: 100,
    });

    expect(result).toBe(output);
    expect(result.rows).toHaveLength(2);
    expect(result.truncated).toBeUndefined();
    expect(result._talvyCard).toBe(output._talvyCard);
    expect(result._talvyCard.rows).toHaveLength(200);
  });

  it("enforces a shared maxResponseTokens budget across batch results", () => {
    const batchRowsA = Array.from({ length: 10 }, (_, i) => ({
      id: i + 1,
      name: `Alpha item ${i + 1}`,
      note: "Detail payload text for alpha batch entry",
    }));
    const batchRowsB = Array.from({ length: 10 }, (_, i) => ({
      id: i + 101,
      name: `Beta item ${i + 1}`,
      note: "Detail payload text for beta batch entry",
    }));
    const selectA = makeSelectOutput(batchRowsA);
    const selectB = makeSelectOutput(batchRowsB, { ref: "r2" });
    const { _talvyCard: cardA, ...itemA } = selectA;
    const { _talvyCard: _cardB, ...itemB } = selectB;

    const batch: BatchSelectToolResult = {
      results: [itemA, itemB],
      _talvyCard: cardA,
    };

    const budgeted = budgetBatchOutput({ output: batch, maxResponseTokens: 120 });
    expect(budgeted._talvyCard).toBe(cardA);
    const totalShown = budgeted.results.reduce((acc, item) => acc + item.rows.length, 0);
    expect(totalShown).toBeLessThan(20);
  });
});

describe("budgetExpandOutput progressive degradation and _talvyCard preservation", () => {
  it("clips long strings inside expanded child objects before trimming items", () => {
    const longBody = "X".repeat(450);
    const card = makeCard([{ id: 1, name: "Item 1" }], [1]);
    const output: ExpandToolResult = {
      entity: "products",
      relations: ["reviews"],
      items: [
        {
          id: 1,
          data: {
            reviews: [{ id: 10, rating: 5, body: longBody }],
          },
        },
        {
          id: 2,
          data: {
            reviews: [{ id: 11, rating: 4, body: "Great item" }],
          },
        },
      ],
      sqlQueries: 1,
      _talvyCard: card,
    };

    const { _talvyCard: _ignored, ...llmBefore } = output;
    const beforeTokens = defaultEstimateTokens(JSON.stringify(llmBefore));

    const result = budgetExpandOutput({
      output,
      maxResponseTokens: Math.floor(beforeTokens * 0.6),
    });

    expect(result.items).toHaveLength(2);
    expect(result.truncated).toBeUndefined();
    const firstReviews = result.items[0]?.data["reviews"];
    expect(Array.isArray(firstReviews)).toBe(true);
    if (Array.isArray(firstReviews)) {
      const firstEntry: unknown = firstReviews[0];
      expect(typeof firstEntry === "object" && firstEntry !== null && "body" in firstEntry).toBe(
        true,
      );
      if (typeof firstEntry === "object" && firstEntry !== null && "body" in firstEntry) {
        expect(typeof firstEntry.body === "string" && firstEntry.body.length <= 120).toBe(true);
      }
    }
    expect(result._talvyCard).toBe(card);
  });

  it("trims items count and attaches truncated info when still over budget", () => {
    const card = makeCard([{ id: 1, name: "Item 1" }], [1]);
    const output: ExpandToolResult = {
      entity: "products",
      relations: ["reviews"],
      items: Array.from({ length: 12 }, (_, i) => ({
        id: i + 1,
        data: {
          reviews: [
            { id: i * 10 + 1, rating: 5, body: `Review body for product ${i + 1}` },
          ],
        },
      })),
      sqlQueries: 1,
      _talvyCard: card,
    };

    const result = budgetExpandOutput({
      output,
      maxResponseTokens: 90,
    });

    expect(result.items.length).toBeLessThan(12);
    expect(result.truncated).toBeDefined();
    expect(result.truncated?.shownIds).toBe(result.items.length);
    expect(result.truncated?.totalIds).toBe(12);
    expect(result._talvyCard).toBe(card);
  });
});
