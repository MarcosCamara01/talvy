import type { DrizzleSqliteDb } from "@talvy/drizzle";
import { products, suppliers } from "./schema";

export interface SeedSupplier {
  readonly id: number;
  readonly name: string;
  readonly country: string;
  readonly rating: number;
  readonly internalCostMargin: number;
  readonly contactEmail: string;
}

export interface SeedProduct {
  readonly id: number;
  readonly sku: string;
  readonly name: string;
  readonly category: "keyboards" | "audio" | "desks" | "accessories";
  readonly priceCents: number;
  readonly stock: number;
  readonly supplierId: number;
  readonly wholesaleCostCents: number;
}

export const SEED_SUPPLIERS: readonly SeedSupplier[] = [
  {
    id: 1,
    name: "Nordic Acoustics",
    country: "Sweden",
    rating: 4.9,
    internalCostMargin: 0.42,
    contactEmail: "wholesale@nordic-acoustics.internal",
  },
  {
    id: 2,
    name: "Alpine Keyboards",
    country: "Switzerland",
    rating: 4.8,
    internalCostMargin: 0.38,
    contactEmail: "procurement@alpine-keyboards.internal",
  },
  {
    id: 3,
    name: "CraftDesk Studio",
    country: "Denmark",
    rating: 4.7,
    internalCostMargin: 0.45,
    contactEmail: "supply@craftdesk-studio.internal",
  },
  {
    id: 4,
    name: "SignalWorks Labs",
    country: "Germany",
    rating: 4.6,
    internalCostMargin: 0.35,
    contactEmail: "partner@signalworks-labs.internal",
  },
];

export const SEED_PRODUCTS: readonly SeedProduct[] = [
  {
    id: 1,
    sku: "KB-SPLIT-01",
    name: "Split Ergonomic Keyboard",
    category: "keyboards",
    priceCents: 24900,
    stock: 18,
    supplierId: 2,
    wholesaleCostCents: 14800,
  },
  {
    id: 2,
    sku: "AU-MON-02",
    name: "Studio Monitor Headphones",
    category: "audio",
    priceCents: 19900,
    stock: 25,
    supplierId: 1,
    wholesaleCostCents: 11200,
  },
  {
    id: 3,
    sku: "DK-WAL-03",
    name: "Standing Walnut Desk",
    category: "desks",
    priceCents: 74900,
    stock: 7,
    supplierId: 3,
    wholesaleCostCents: 41200,
  },
  {
    id: 4,
    sku: "AC-DOCK-04",
    name: "USB-C Dock Pro",
    category: "accessories",
    priceCents: 12900,
    stock: 34,
    supplierId: 4,
    wholesaleCostCents: 7900,
  },
  {
    id: 5,
    sku: "KB-LOW-05",
    name: "Low-Profile Tactile Keyboard",
    category: "keyboards",
    priceCents: 16900,
    stock: 22,
    supplierId: 2,
    wholesaleCostCents: 9900,
  },
  {
    id: 6,
    sku: "AU-MIC-06",
    name: "USB Condenser Microphone",
    category: "audio",
    priceCents: 14900,
    stock: 19,
    supplierId: 1,
    wholesaleCostCents: 8400,
  },
  {
    id: 7,
    sku: "DK-ARM-07",
    name: "Monitor Arm Dual",
    category: "desks",
    priceCents: 18900,
    stock: 15,
    supplierId: 3,
    wholesaleCostCents: 10200,
  },
  {
    id: 8,
    sku: "AC-MAT-08",
    name: "Acoustic Desk Mat",
    category: "accessories",
    priceCents: 4900,
    stock: 60,
    supplierId: 4,
    wholesaleCostCents: 2600,
  },
];

export async function seedStoreIfEmpty(db: DrizzleSqliteDb): Promise<boolean> {
  const existing = await db
    .select({ id: suppliers.id })
    .from(suppliers)
    .limit(1);

  if (existing.length > 0) {
    return false;
  }

  for (const supplier of SEED_SUPPLIERS) {
    await db.insert(suppliers).values(supplier).onConflictDoNothing();
  }

  for (const product of SEED_PRODUCTS) {
    await db.insert(products).values(product).onConflictDoNothing();
  }

  return true;
}
