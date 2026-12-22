export const count = (n: number): string => n.toLocaleString("en-US");
export const dollars = (cents: number): string => `$${(cents / 100).toFixed(2)}`;
/** Breaks a query before each clause and leaves the rest as SQLite received it. */
export const breakSql = (sql: string): string => sql.replace(/ (from|where|order by|limit) /g, "\n$1 ");
/** For `data-longest`, which keeps room for every text that can take a place. */
export const longest = (texts: readonly string[]): string => texts.reduce((a, b) => (b.length > a.length ? b : a), "");
