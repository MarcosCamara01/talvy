import { describe, expect, it } from "vitest";
import {
  decodeColumnarRows,
  encodeColumnarRows,
  isColumnarTable,
} from "../src/index.js";

describe("columnar row encoding and decoding", () => {
  it("encodes and decodes rows round-trip while preserving column order", () => {
    const rows = [
      { id: 1, name: "Keyboard", price: 120, inStock: true },
      { id: 2, name: "Mouse", price: 85, inStock: false },
    ];
    const encoded = encodeColumnarRows(rows);
    expect(encoded).toEqual({
      cols: ["id", "name", "price", "inStock"],
      rows: [
        [1, "Keyboard", 120, true],
        [2, "Mouse", 85, false],
      ],
    });
    expect(isColumnarTable(encoded)).toBe(true);
    expect(decodeColumnarRows(encoded)).toEqual(rows);
  });

  it("flattens nested one-relations to dot-paths, encodes many-relations as nested columnar tables, and appends _actions", () => {
    const rows = [
      {
        id: 1,
        name: "A",
        supplier: { name: "Acme" },
        reviews: [{ id: 10, rating: 5 }],
      },
      {
        id: 2,
        name: "B",
        supplier: null,
        reviews: [],
        _actions: ["view"],
      },
    ];
    const encoded = encodeColumnarRows(rows, {
      fields: ["id", "name", "supplier.name"],
      include: ["reviews"],
      relationColumns: { reviews: ["id", "rating"] },
    });
    expect(encoded.cols).toEqual(["id", "name", "supplier.name", "reviews", "_actions"]);
    expect(encoded.rows).toEqual([
      [1, "A", "Acme", { cols: ["id", "rating"], rows: [[10, 5]] }, null],
      [2, "B", null, [], ["view"]],
    ]);
    expect(decodeColumnarRows(encoded)).toEqual([
      { id: 1, name: "A", supplier: { name: "Acme" }, reviews: [{ id: 10, rating: 5 }] },
      { id: 2, name: "B", supplier: null, reviews: [], _actions: ["view"] },
    ]);
  });

  it("returns empty cols/rows for empty input", () => {
    expect(encodeColumnarRows([])).toEqual({ cols: [], rows: [] });
    expect(decodeColumnarRows({ cols: ["id"], rows: [] })).toEqual([]);
  });

  it("validates columnar table shape with isColumnarTable", () => {
    expect(isColumnarTable({ cols: ["id"], rows: [[1]] })).toBe(true);
    expect(isColumnarTable({ cols: [123], rows: [[1]] })).toBe(false);
    expect(isColumnarTable({ cols: ["id"], rows: [{ id: 1 }] })).toBe(false);
    expect(isColumnarTable(null)).toBe(false);
  });

  it("handles mixed-null relation rows without duplicating columns and preserves null relations on decode", () => {
    const rows = [
      { id: 1, customer: null },
      { id: 2, customer: { id: 10, name: "Acme" } },
      { id: 3, customer: { id: 11, name: null } },
    ];
    const encoded = encodeColumnarRows(rows);
    expect(encoded).toEqual({
      cols: ["id", "customer.id", "customer.name"],
      rows: [
        [1, null, null],
        [2, 10, "Acme"],
        [3, 11, null],
      ],
    });
    expect(decodeColumnarRows(encoded)).toEqual(rows);
  });
});
