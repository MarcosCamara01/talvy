import { describe, expect, it, vi } from "vitest";
import {
  budgetExpandOutput,
  budgetSelectOutput,
  defaultEstimateTokens,
  fingerprintRow,
  isTalvyError,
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
    ref: "ref_1",
  };
}

function makeSelectOutput(overrides?: Partial<SelectToolResult>): SelectToolResult {
  const rows = [
    { id: 1, name: "Mechanical Keyboard", description: "Compact tactile keyboard", price: 120 },
    { id: 2, name: "Ergonomic Mouse", description: "Wireless vertical mouse", price: 85 },
    { id: 3, name: "USB-C Dock", description: "12-port aluminum hub", price: 95 },
  ];
  const ids = [1, 2, 3];
  return {
    entity: "products",
    count: rows.length,
    total: rows.length,
    aggregate: { kind: "count" },
    ids,
    ref: "ref_1",
    preview: rows,
    expandable: ["reviews"],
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
  it("deduplicates unchanged preview rows without mutating _talvyCard", () => {
    const output = makeSelectOutput();
    const row1 = output.preview?.[0];
    const row2 = output.preview?.[1];
    const row3 = output.preview?.[2];
    if (row1 === undefined || row2 === undefined || row3 === undefined) {
      throw new Error("Expected preview rows");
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

    expect(result.preview).toEqual([{ id: 1, _seen: true }, row2, row3]);
    expect(result._talvyCard).toBe(output._talvyCard);
    expect(result._talvyCard.rows).toHaveLength(3);
    expect(result._talvyCard.rows[0]).toEqual(row1);
  });

  it("clips strings longer than 120 chars inside preview before trimming rows", () => {
    const longDescription = "A".repeat(400);
    const rows = [
      { id: 1, name: "Keyboard", description: longDescription, meta: { note: "B".repeat(250) } },
      { id: 2, name: "Mouse", description: "Short description" },
    ];
    const output = makeSelectOutput({
      count: 2,
      total: 2,
      ids: [1, 2],
      preview: rows,
      _talvyCard: makeCard(rows, [1, 2]),
    });

    const { _talvyCard: _ignored, ...llmBefore } = output;
    const tokensBefore = defaultEstimateTokens(JSON.stringify(llmBefore));

    // Tight enough to require string clipping, large enough to keep both preview rows after clipping.
    const clippedTargetBudget = Math.floor(tokensBefore * 0.65);
    const result = budgetSelectOutput({
      output,
      maxResponseTokens: clippedTargetBudget,
    });

    expect(result.preview).toHaveLength(2);
    const firstPreview = result.preview?.[0];
    expect(typeof firstPreview?.["description"]).toBe("string");
    if (typeof firstPreview?.["description"] === "string") {
      expect(firstPreview["description"].length).toBeLessThanOrEqual(120);
      expect(firstPreview["description"].endsWith("…")).toBe(true);
    }
    const nestedMeta = firstPreview?.["meta"];
    expect(typeof nestedMeta === "object" && nestedMeta !== null).toBe(true);
    if (typeof nestedMeta === "object" && nestedMeta !== null && "note" in nestedMeta) {
      expect(typeof nestedMeta.note === "string" && nestedMeta.note.length <= 120).toBe(true);
    }
    expect(result.truncated).toBeUndefined();
    expect(result._talvyCard).toBe(output._talvyCard);
    expect(result._talvyCard.rows[0]?.["description"]).toBe(longDescription);
  });

  it("progressively trims preview rows while keeping ids, total, count, ref, and expandable", () => {
    const rows = Array.from({ length: 6 }, (_, i) => ({
      id: i + 1,
      name: `Product number ${i + 1}`,
      summary: `Summary payload for item ${i + 1}`,
    }));
    const ids = rows.map((row) => row.id);
    const output = makeSelectOutput({
      count: rows.length,
      total: rows.length,
      ids,
      preview: rows,
      _talvyCard: makeCard(rows, ids),
    });

    // Budget large enough for metadata + ids + ~2 preview rows, but not all 6.
    const result = budgetSelectOutput({
      output,
      maxResponseTokens: 85,
    });

    expect(result.ids).toEqual(ids);
    expect(result.count).toBe(6);
    expect(result.total).toBe(6);
    expect(result.ref).toBe("ref_1");
    expect(result.expandable).toEqual(["reviews"]);
    expect(result.truncated).toBeUndefined();
    expect(result.preview !== undefined && result.preview.length < 6).toBe(true);
    expect(result._talvyCard).toBe(output._talvyCard);
    expect(result._talvyCard.rows).toHaveLength(6);
  });

  it("trims ids and attaches truncated metadata when still over budget after dropping preview", () => {
    const ids = Array.from({ length: 80 }, (_, i) => i + 1);
    const rows = ids.map((id) => ({ id, name: `Item ${id}` }));
    const output = makeSelectOutput({
      count: ids.length,
      total: ids.length,
      ids,
      preview: rows.slice(0, 5),
      _talvyCard: makeCard(rows, ids),
    });

    const result = budgetSelectOutput({
      output,
      maxResponseTokens: 80,
    });

    expect(result.preview).toBeUndefined();
    expect(result.ids.length).toBeGreaterThan(0);
    expect(result.ids.length).toBeLessThan(80);
    expect(result.truncated).toEqual({
      shownIds: result.ids.length,
      totalIds: 80,
      hint: "Use narrower filters or smaller limit to inspect remaining records.",
    });
    expect(result._talvyCard).toBe(output._talvyCard);
    expect(result._talvyCard.ids).toHaveLength(80);
    expect(result._talvyCard.rows).toHaveLength(80);
  });

  it("ignores _talvyCard size when calculating token budget", () => {
    const hugeCardRows = Array.from({ length: 200 }, (_, i) => ({
      id: i + 1,
      name: `Product ${i + 1}`,
      blob: "Z".repeat(500),
    }));
    const output = makeSelectOutput({
      count: 2,
      total: 2,
      ids: [1, 2],
      preview: [
        { id: 1, name: "A" },
        { id: 2, name: "B" },
      ],
      _talvyCard: makeCard(hugeCardRows, [1, 2]),
    });

    const result = budgetSelectOutput({
      output,
      maxResponseTokens: 100,
    });

    expect(result).toBe(output);
    expect(result.preview).toHaveLength(2);
    expect(result.truncated).toBeUndefined();
    expect(result._talvyCard).toBe(output._talvyCard);
    expect(result._talvyCard.rows).toHaveLength(200);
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
