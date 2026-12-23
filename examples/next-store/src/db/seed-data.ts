import type { DrizzleSqliteDb } from "@talvy/drizzle";
import { productDetails, products, reviews, suppliers } from "./schema";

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
  readonly category: "keyboards" | "audio" | "desks" | "accessories" | "displays" | "storage";
  readonly priceCents: number;
  readonly stock: number;
  readonly supplierId: number;
  readonly wholesaleCostCents: number;
}

export interface SeedReview {
  readonly id: number;
  readonly productId: number;
  readonly authorName: string;
  readonly rating: number;
  readonly comment: string;
  readonly reviewerEmail: string;
  readonly createdAt: number;
}

export interface SeedProductDetails {
  readonly productId: number;
  readonly description: string;
}

export interface StoreSeed {
  readonly suppliers: readonly SeedSupplier[];
  readonly products: readonly SeedProduct[];
  readonly reviews: readonly SeedReview[];
  readonly details: readonly SeedProductDetails[];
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
    stock: 0,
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

export const SEED_REVIEWS: readonly SeedReview[] = [
  {
    id: 1,
    productId: 1,
    authorName: "Alice Carter",
    rating: 5,
    comment: "Split layout eliminated wrist strain within the first week.",
    reviewerEmail: "alice.reviewer@personal.internal",
    createdAt: 1735689600000,
  },
  {
    id: 2,
    productId: 1,
    authorName: "Bob Morales",
    rating: 4,
    comment: "Tenting kit is rock solid and the keycaps feel crisp.",
    reviewerEmail: "bob.reviewer@personal.internal",
    createdAt: 1735776000000,
  },
  {
    id: 3,
    productId: 2,
    authorName: "Claire Jensen",
    rating: 5,
    comment: "Flat neutral frequency response makes mixing effortless.",
    reviewerEmail: "claire.reviewer@personal.internal",
    createdAt: 1735862400000,
  },
  {
    id: 4,
    productId: 2,
    authorName: "David Park",
    rating: 5,
    comment: "Plush ear pads stay comfortable through eight-hour editing sessions.",
    reviewerEmail: "david.reviewer@personal.internal",
    createdAt: 1735948800000,
  },
  {
    id: 5,
    productId: 2,
    authorName: "Elena Vance",
    rating: 4,
    comment: "Detailed mids and clean isolation with zero clamp fatigue.",
    reviewerEmail: "elena.reviewer@personal.internal",
    createdAt: 1736035200000,
  },
  {
    id: 6,
    productId: 3,
    authorName: "Frank Lindholm",
    rating: 5,
    comment: "Solid walnut top and whisper-quiet dual motors.",
    reviewerEmail: "frank.reviewer@personal.internal",
    createdAt: 1736121600000,
  },
  {
    id: 7,
    productId: 5,
    authorName: "Grace Okafor",
    rating: 4,
    comment: "Snappy low-profile switches that travel easily in a backpack.",
    reviewerEmail: "grace.reviewer@personal.internal",
    createdAt: 1736208000000,
  },
  {
    id: 8,
    productId: 6,
    authorName: "Henry Kim",
    rating: 5,
    comment: "Clear vocal capture right out of the box over USB-C.",
    reviewerEmail: "henry.reviewer@personal.internal",
    createdAt: 1736294400000,
  },
];

const DEMO_SEED: StoreSeed = {
  suppliers: SEED_SUPPLIERS,
  products: SEED_PRODUCTS,
  reviews: SEED_REVIEWS,
  details: [],
};

export async function seedStoreIfEmpty(db: DrizzleSqliteDb, seed: StoreSeed = DEMO_SEED): Promise<boolean> {
  let seeded = false;

  const existingSuppliers = await db
    .select({ id: suppliers.id })
    .from(suppliers)
    .limit(1);

  if (existingSuppliers.length === 0) {
    await db.insert(suppliers).values([...seed.suppliers]).onConflictDoNothing();
    await db.insert(products).values([...seed.products]).onConflictDoNothing();
    if (seed.details.length > 0) {
      await db.insert(productDetails).values([...seed.details]).onConflictDoNothing();
    }

    seeded = true;
  }

  const existingReviews = await db
    .select({ id: reviews.id })
    .from(reviews)
    .limit(1);

  if (existingReviews.length === 0) {
    await db.insert(reviews).values([...seed.reviews]).onConflictDoNothing();

    seeded = true;
  }

  return seeded;
}
