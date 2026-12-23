import { TalvyError } from "./errors.js";

/**
 * Largest `offset` a query accepts. SQL reads and discards every skipped row, so an unbounded offset would let one
 * request scan a whole table. Past this point a narrower filter is the better tool.
 */
export const MAX_QUERY_OFFSET = 10_000;

export interface PageInfo {
  /** Matching rows skipped before this page. */
  readonly offset: number;
  /** Rows that match the filters and scope, whatever `limit` and `offset` are. */
  readonly totalCount: number;
  /** Whether matching rows remain after this page. */
  readonly hasMore: boolean;
}

export interface ResolvePageInput {
  readonly offset: number;
  readonly limit: number;
  /** Rows the page query returned. */
  readonly rowCount: number;
  /** Counts the matching rows with the filters and scope of the page query. Runs only when the page cannot tell. */
  readonly countMatching: () => Promise<unknown>;
}

export interface ResolvedPage {
  readonly page: PageInfo;
  /** Queries spent on counting, to add to the adapter's `sqlQueries`. */
  readonly countQueries: number;
}

function parseCount(raw: unknown): number {
  const isNumeric =
    typeof raw === "number" || typeof raw === "bigint" || (typeof raw === "string" && raw.trim() !== "");
  const count = isNumeric ? Number(raw) : Number.NaN;
  if (!Number.isSafeInteger(count) || count < 0) {
    throw new TalvyError("INTERNAL_ERROR", "The database returned an invalid row count");
  }
  return count;
}

/** Turns one page of rows into `offset`, `totalCount` and `hasMore`, counting only when the page is not the last one. */
export async function resolvePage(input: ResolvePageInput): Promise<ResolvedPage> {
  const { offset, limit, rowCount, countMatching } = input;
  const seen = offset + rowCount;

  // A short page ends the result set. An empty page past the start does not say how far past the end it is.
  if (rowCount < limit && (rowCount > 0 || offset === 0)) {
    return { page: { offset, totalCount: seen, hasMore: false }, countQueries: 0 };
  }

  const counted = parseCount(await countMatching());
  // Rows can disappear between the two queries. The rows already read still count.
  const totalCount = rowCount > 0 ? Math.max(counted, seen) : counted;
  return { page: { offset, totalCount, hasMore: seen < totalCount }, countQueries: 1 };
}
