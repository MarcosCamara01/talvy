import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import {
  createTalvyRuntime,
  defineEntity,
  isTalvyError,
  resolvePage,
  type EntityAdapter,
  type OptimizationConfig,
  type SelectToolResult,
  type TalvyContext,
  type TalvyRuntime,
} from "../src/index.js";
import { createInMemoryTestStore } from "./helpers/in-memory-store.js";

const ctx: TalvyContext = {
  tenantId: "tenant_acme",
  userId: "user_1",
  sessionId: "sess_1",
  roles: ["member"],
};

const ALL_ROWS = Array.from({ length: 57 }, (_, index) => ({ id: index + 1, title: `Note ${index + 1}` }));
const ALL_IDS = ALL_ROWS.map((row) => row.id);

type NoteAdapter = EntityAdapter<Record<string, unknown>, null>;

const rowAccess: Pick<NoteAdapter, "loadByIds" | "transaction"> = {
  async loadByIds({ ids }) {
    return ALL_ROWS.filter((row) => ids.includes(row.id));
  },
  async transaction(fn) {
    return fn(null);
  },
};

const pagedAdapter: NoteAdapter = {
  ...rowAccess,
  async select({ limit, offset = 0 }) {
    const rows = ALL_ROWS.slice(offset, offset + limit);
    const { page, countQueries } = await resolvePage({
      offset,
      limit,
      rowCount: rows.length,
      countMatching: async () => ALL_ROWS.length,
    });
    return { rows, ids: rows.map((row) => row.id), total: rows.length, sqlQueries: 1 + countQueries, ...page };
  },
};

function createNotesRuntime(options: { adapter?: NoteAdapter; optimization?: OptimizationConfig } = {}) {
  return createTalvyRuntime({
    entities: [
      defineEntity({
        name: "notes",
        schema: z.object({ id: z.number().int(), title: z.string() }),
        expose: ["id", "title"],
        adapter: options.adapter ?? pagedAdapter,
      }),
    ],
    store: createInMemoryTestStore(),
    ...(options.optimization !== undefined ? { optimization: options.optimization } : {}),
  });
}

async function selectNotes(runtime: TalvyRuntime, args: Record<string, unknown>): Promise<SelectToolResult> {
  const output = await runtime.callTool(ctx, "talvy_query", { entity: "notes", ...args });
  if (!("cols" in output)) {
    throw new Error("Expected a select result");
  }
  return output;
}

function rowIds(page: SelectToolResult): readonly unknown[] {
  const idIndex = page.cols.indexOf("id");
  return page.rows.map((row) => row[idIndex]);
}

describe("resolvePage", () => {
  const countOf = (value: unknown) => vi.fn(async () => value);

  it.each([
    { name: "an empty result", offset: 0, rowCount: 0, totalCount: 0 },
    { name: "a short first page", offset: 0, rowCount: 7, totalCount: 7 },
    { name: "a short last page", offset: 50, rowCount: 7, totalCount: 57 },
  ])("knows the total of $name without counting", async ({ offset, rowCount, totalCount }) => {
    const countMatching = countOf(999);
    expect(await resolvePage({ offset, limit: 10, rowCount, countMatching })).toEqual({
      page: { offset, totalCount, hasMore: false },
      countQueries: 0,
    });
    expect(countMatching).not.toHaveBeenCalled();
  });

  it.each([
    { name: "a full page with more to read", offset: 10, rowCount: 10, counted: 57, totalCount: 57, hasMore: true },
    { name: "a full page that is the last one", offset: 40, rowCount: 10, counted: 50, totalCount: 50, hasMore: false },
    { name: "a page past the end", offset: 80, rowCount: 0, counted: 57, totalCount: 57, hasMore: false },
    { name: "rows deleted before the count", offset: 40, rowCount: 10, counted: 45, totalCount: 50, hasMore: false },
  ])("counts for $name", async ({ offset, rowCount, counted, totalCount, hasMore }) => {
    expect(await resolvePage({ offset, limit: 10, rowCount, countMatching: countOf(counted) })).toEqual({
      page: { offset, totalCount, hasMore },
      countQueries: 1,
    });
  });

  it.each([57, "57", 57n])("reads the count type a driver returns: %o", async (counted) => {
    const { page } = await resolvePage({ offset: 0, limit: 10, rowCount: 10, countMatching: countOf(counted) });
    expect(page.totalCount).toBe(57);
  });

  it.each([undefined, null, "", "many", -1, 1.5, Number.NaN])("refuses to guess from the count %o", async (counted) => {
    await expect(
      resolvePage({ offset: 0, limit: 10, rowCount: 10, countMatching: countOf(counted) }),
    ).rejects.toMatchObject({ code: "INTERNAL_ERROR" });
  });
});

describe("paged selects through the runtime", () => {
  it("visits every row exactly once by following hasMore", async () => {
    const runtime = createNotesRuntime();
    const visited: unknown[] = [];
    let page = await selectNotes(runtime, { limit: 25 });
    visited.push(...rowIds(page));
    while (page.hasMore === true) {
      page = await selectNotes(runtime, { limit: 25, offset: (page.offset ?? 0) + page.count });
      visited.push(...rowIds(page));
    }
    expect(visited).toEqual(ALL_IDS);
    expect(page).toMatchObject({ offset: 50, count: 7, totalCount: 57 });
    expect(page.hasMore).toBeUndefined();
    expect(page._talvyCard).toMatchObject({ offset: 50, count: 7, total: 7, totalCount: 57, hasMore: false });
  });

  it("reports the page on the card, the tool result, the ledger and the UI event", async () => {
    const runtime = createNotesRuntime();

    const first = await selectNotes(runtime, { limit: 10 });
    expect(first).toMatchObject({ totalCount: 57, hasMore: true });
    expect(first._talvyCard).toMatchObject({ offset: 0, totalCount: 57, hasMore: true });
    expect(first._talvyCard.query).not.toHaveProperty("offset");

    const { card } = await runtime.query(ctx, "notes", { limit: 10, offset: 10 }, { actor: "human" });
    expect(card).toMatchObject({ offset: 10, totalCount: 57, hasMore: true, query: { limit: 10, offset: 10 } });

    const { recentSelections } = await runtime.ledger.getSnapshot(ctx);
    expect(recentSelections.map(({ offset, totalCount }) => ({ offset, totalCount }))).toEqual([
      { offset: undefined, totalCount: 57 },
      { offset: 10, totalCount: 57 },
    ]);
    const [event] = await runtime.store.listRecentUiEvents(ctx, 1);
    expect(event?.summary).toMatchObject({ offset: 10, totalCount: 57 });
  });

  it("keeps working with an adapter that does not paginate, and refuses to fake a page", async () => {
    const select = vi.fn(async () => ({ rows: ALL_ROWS.slice(0, 5), ids: ALL_IDS.slice(0, 5), total: 5, sqlQueries: 1 }));
    const runtime = createNotesRuntime({ adapter: { ...rowAccess, select } });

    const first = await selectNotes(runtime, { limit: 5 });
    expect(first.count).toBe(5);
    for (const field of ["offset", "totalCount", "hasMore"]) {
      expect(first).not.toHaveProperty(field);
      expect(first._talvyCard).not.toHaveProperty(field);
    }

    await expect(selectNotes(runtime, { limit: 5, offset: 5 })).rejects.toMatchObject({ code: "INVALID_ENTITY" });
    expect(await runtime.store.listLedgerEntries(ctx, {})).toHaveLength(1);
  });

  it("derives hasMore for an adapter that only counts", async () => {
    const runtime = createNotesRuntime({
      adapter: {
        ...rowAccess,
        select: async ({ limit, offset = 0 }) => {
          const rows = ALL_ROWS.slice(offset, offset + limit);
          return { rows, ids: rows.map((row) => row.id), total: null, sqlQueries: 2, offset, totalCount: 57 };
        },
      },
    });
    expect(await selectNotes(runtime, { limit: 10, offset: 40 })).toMatchObject({ hasMore: true });
    const last = await selectNotes(runtime, { limit: 10, offset: 47 });
    expect(last.hasMore).toBeUndefined();
    expect(last._talvyCard.hasMore).toBe(false);
  });
});

describe("paged selects with response optimization", () => {
  it("tells the model where to continue when a page does not fit the token budget", async () => {
    const runtime = createNotesRuntime({ optimization: { maxResponseTokens: 70 } });
    const visited: unknown[] = [];
    let truncatedPages = 0;
    let page = await selectNotes(runtime, { limit: 57 });

    for (;;) {
      visited.push(...rowIds(page));
      let offset = page.offset ?? 0;
      if (page.truncated !== undefined) {
        truncatedPages += 1;
        offset += page.truncated.shownIds;
        expect(page.truncated.hint).toBe(`Repeat the query with offset ${offset} to get the remaining records.`);
      } else if (page.hasMore === true) {
        offset += page.count;
      } else {
        break;
      }
      expect(offset).toBeGreaterThan(page.offset ?? 0);
      page = await selectNotes(runtime, { limit: 57, offset });
    }
    expect(visited).toEqual(ALL_IDS);
    expect(truncatedPages).toBeGreaterThan(0);
  });

  it("never suggests repeating the offset that just came back empty", async () => {
    const runtime = createNotesRuntime({ optimization: { maxResponseTokens: 1 } });
    const page = await selectNotes(runtime, { limit: 30, offset: 20 });
    expect(page.truncated).toEqual({
      shownIds: 0,
      totalIds: 30,
      hint: "Use narrower filters, fields projection, or smaller limit to inspect remaining records.",
    });
  });

  it("marks only rows the model already saw, whichever page they came from", async () => {
    const runtime = createNotesRuntime({ optimization: { deduplicate: true } });

    const page1 = await selectNotes(runtime, { limit: 3 });
    expect(page1.seenIds).toBeUndefined();
    expect(rowIds(page1)).toEqual([1, 2, 3]);

    const page2 = await selectNotes(runtime, { limit: 3, offset: 3 });
    expect(page2.seenIds).toBeUndefined();
    expect(rowIds(page2)).toEqual([4, 5, 6]);

    const overlapAll = await selectNotes(runtime, { limit: 3, offset: 2 });
    expect(overlapAll.seenIds).toEqual([3, 4, 5]);
    expect(overlapAll.rows).toEqual([]);

    const overlapOne = await selectNotes(runtime, { limit: 3, offset: 5 });
    expect(overlapOne.seenIds).toEqual([6]);
    expect(rowIds(overlapOne)).toEqual([7, 8]);
  });
});

describe("offset input", () => {
  const catchCode = (run: () => unknown): unknown => {
    try {
      run();
      return "accepted";
    } catch (error) {
      return isTalvyError(error) ? error.code : error;
    }
  };

  it("accepts whole numbers from 0 to 10000 and nothing else", () => {
    const notes = createNotesRuntime().getEntity("notes");
    expect(notes?.parseFilter({}).offset).toBe(0);
    expect(notes?.parseFilter({ offset: 10_000 }).offset).toBe(10_000);
    expect(notes?.parseFilter({ offset: "20" }).offset).toBe(20);
    expect(notes?.parseFilter({ offset: null }).offset).toBe(0);
    for (const offset of [-1, 1.5, 10_001, "20x", Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(catchCode(() => notes?.parseFilter({ offset })), String(offset)).toBe("INVALID_INPUT");
    }
  });

  it("is part of the select tool contract", () => {
    const [select] = createNotesRuntime().getToolDescriptors();
    expect(select?.jsonSchema).toMatchObject({
      properties: { offset: { type: "integer", minimum: 0, maximum: 10_000 } },
    });
    expect(select?.description).toContain("Page with offset if hasMore.");
  });

  it("rejects an entity whose own filter would shadow it", () => {
    const define = (filters?: { title: ["contains"] }) =>
      defineEntity({
        name: "notes",
        schema: z.object({ id: z.number().int(), title: z.string(), offset: z.number() }),
        expose: ["id", "title", "offset"],
        adapter: pagedAdapter,
        ...(filters !== undefined ? { filters } : {}),
      });
    expect(catchCode(() => define())).toBe("INVALID_ENTITY");
    expect(define({ title: ["contains"] }).expose).toContain("offset");
  });
});
