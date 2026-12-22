import { z } from "zod";

/** Every column of the demo table, with the audio row the lanes show. */
export const COLUMNS = [
  { name: "id", value: "6" },
  { name: "sku", value: "AU-MIC-06" },
  { name: "name", value: "USB Condenser Microphone" },
  { name: "category", value: "audio" },
  { name: "priceCents", value: "14900" },
  { name: "stock", value: "19" },
  { name: "supplierId", value: "1" },
  { name: "wholesaleCostCents", value: "8400" },
] as const;

export type ColumnName = (typeof COLUMNS)[number]["name"];

export const columnNameSchema = z.enum(COLUMNS.map((column) => column.name) as [ColumnName, ...ColumnName[]]);

export const DEFAULT_EXPOSED: readonly ColumnName[] = ["id", "sku", "name", "category", "priceCents", "stock"];

/** What `talvy init` leaves out of this table on its own. */
export const SENSITIVE: ColumnName = "wholesaleCostCents";
