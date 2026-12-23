import type { SeedProduct, SeedProductDetails, SeedReview, SeedSupplier, StoreSeed } from "./seed-data";

/**
 * 200 products, five categories with eight kinds from five brands each. The same input always gives the same store.
 * `talvy.benchmark.3way.mjs` names the products its tasks are about, and a test checks its answers against this seed.
 */

const SUPPLIERS: readonly (readonly [name: string, country: string, rating: number])[] = [
  ["Nordlys Audio", "Norway", 4.7],
  ["Harbor Sound Supply", "United Kingdom", 4.4],
  ["Celesta Acoustics", "Austria", 4.6],
  ["Kestrel Input Devices", "Canada", 4.5],
  ["Meridian Keyworks", "Switzerland", 4.8],
  ["Clearfield Displays", "Germany", 4.3],
  ["Pixelhaus Distribution", "Netherlands", 4.2],
  ["Sunrise Panel Trading", "South Korea", 4.6],
  ["Ironvale Storage", "Ireland", 4.5],
  ["Tidewater Data Supply", "Denmark", 4.1],
  ["Fernwood Accessories", "Portugal", 4.4],
  ["Junction Cable Works", "Taiwan", 4.0],
];

type BenchmarkCategory = Exclude<SeedProduct["category"], "desks">;

interface CategoryPlan {
  readonly category: BenchmarkCategory;
  readonly skuPrefix: string;
  readonly brands: readonly string[];
  readonly supplierIds: readonly number[];
  readonly kinds: readonly (readonly [name: string, basePriceUsd: number, description: string])[];
}

const CATEGORIES: readonly CategoryPlan[] = [
  {
    category: "audio",
    skuPrefix: "AU",
    brands: ["Aria", "Solstice", "Drift", "Cobalt", "Juniper"],
    supplierIds: [1, 2, 3],
    kinds: [
      ["Studio Headphones", 149, "Closed-back headphones with 40 mm drivers and a detachable three-meter cable."],
      ["Wireless Earbuds", 99, "True wireless earbuds with active noise cancelling and a 28-hour charging case."],
      ["Bookshelf Speakers", 219, "Pair of powered two-way speakers with a five-inch woofer and an optical input."],
      ["USB Microphone", 109, "Cardioid condenser microphone with a mute button and a jack for live monitoring."],
      ["Audio Interface", 169, "Two-in, two-out USB-C interface with 24-bit converters and phantom power."],
      ["Soundbar", 259, "Slim 2.1 soundbar with a wireless subwoofer and HDMI eARC."],
      ["Portable Speaker", 69, "Splash-proof Bluetooth speaker that plays for 18 hours on one charge."],
      ["Headphone Amplifier", 129, "Desktop amplifier with a balanced output and a large volume knob."],
    ],
  },
  {
    category: "keyboards",
    skuPrefix: "KB",
    brands: ["Quill", "Basalt", "Tandem", "Ember", "Lark"],
    supplierIds: [4, 5],
    kinds: [
      ["Mechanical Keyboard", 129, "Tenkeyless board with hot-swappable switches and PBT keycaps."],
      ["Low-Profile Keyboard", 109, "Thin aluminium board with short-travel switches and a braided cable."],
      ["Split Keyboard", 239, "Two-piece ergonomic board with tenting feet and padded wrist rests."],
      ["Compact Keyboard", 89, "65 percent board that keeps the arrow keys and fits in a backpack."],
      ["Wireless Keyboard", 79, "Bluetooth board that pairs with three devices and charges over USB-C."],
      ["Full-Size Keyboard", 119, "Board with a number pad, media keys and a two-port USB hub."],
      ["Silent Keyboard", 99, "Dampened switches and a foam-filled case for shared offices."],
      ["Gaming Keyboard", 159, "Linear switches, per-key lighting and a 1,000 Hz polling rate."],
    ],
  },
  {
    category: "displays",
    skuPrefix: "DS",
    brands: ["Vista", "Halo", "Cinder", "Mosaic", "Atlas"],
    supplierIds: [6, 7, 8],
    kinds: [
      ["24-inch Monitor", 169, "Full HD IPS panel with a height-adjustable stand and thin bezels."],
      ["27-inch 4K Monitor", 399, "4K IPS panel that charges a laptop with 65 W over its USB-C cable."],
      ["32-inch 4K Monitor", 599, "Large 4K panel with HDR and picture-by-picture for two computers."],
      ["34-inch Ultrawide Monitor", 649, "Curved 3440 x 1440 panel with a built-in KVM switch."],
      ["Portable Monitor", 219, "15.6-inch travel screen with a folding cover that doubles as a stand."],
      ["27-inch Gaming Monitor", 349, "1440p panel with a 165 Hz refresh rate and a one-millisecond response."],
      ["Color-Accurate Monitor", 799, "Factory-calibrated 27-inch panel that covers 99 percent of DCI-P3."],
      ["Touchscreen Monitor", 289, "22-inch ten-point touch panel with a stand that folds flat."],
    ],
  },
  {
    category: "storage",
    skuPrefix: "ST",
    brands: ["Granite", "Flint", "Harbor", "Summit", "Rook"],
    supplierIds: [9, 10],
    kinds: [
      ["Portable SSD 1TB", 109, "Pocket-size drive with 1,050 MB/s transfers and a rubber shell."],
      ["Portable SSD 2TB", 189, "Pocket-size drive with 2,000 MB/s transfers and hardware encryption."],
      ["NVMe Drive 1TB", 99, "PCIe 4.0 drive for laptops and desktops with a five-year warranty."],
      ["NVMe Drive 4TB", 329, "PCIe 4.0 drive with a DRAM cache and a low-profile heatsink."],
      ["External Hard Drive 8TB", 179, "Desktop drive for backups with a USB-C and a USB-A cable."],
      ["NAS Enclosure 2-Bay", 249, "Two-bay network storage with 2.5 Gb Ethernet and snapshots."],
      ["NAS Enclosure 4-Bay", 449, "Four-bay network storage with two M.2 slots for caching."],
      ["USB Flash Drive 256GB", 29, "Metal thumb drive with a USB-C and a USB-A connector."],
    ],
  },
  {
    category: "accessories",
    skuPrefix: "AC",
    brands: ["Birch", "Tether", "Pivot", "Nimbus", "Slate"],
    supplierIds: [11, 12],
    kinds: [
      ["USB-C Dock", 159, "Eleven-port dock that drives two 4K screens and charges with 96 W."],
      ["USB-C Hub", 49, "Seven-port travel hub with HDMI, an SD reader and pass-through charging."],
      ["Laptop Stand", 45, "Folding aluminium stand with six heights and rubber feet."],
      ["Monitor Arm", 119, "Gas-spring arm for screens up to 34 inches and 9 kg."],
      ["Desk Mat", 29, "Stitched 90 x 40 cm mat with a water-repellent top."],
      ["Webcam", 89, "1440p camera with two microphones and a privacy shutter."],
      ["Cable Organizer", 15, "Weighted tray that keeps six cables within reach."],
      ["Wireless Mouse", 59, "Six-button mouse with a silent wheel that lasts 70 days on a charge."],
    ],
  },
];

const PRICE_FACTORS = [0.7, 0.85, 1, 1.2, 1.45] as const;
const CENTS_OFF = [0, 1, 5, 10, 50] as const;

/** Two of the four cheapest audio products are sold out, so whoever ignores the stock gets a wrong answer. */
const STOCK_BY_NAME: Readonly<Record<string, number>> = {
  "Drift Portable Speaker": 0,
  "Cobalt Portable Speaker": 0,
  "Cinder 34-inch Ultrawide Monitor": 14,
  "Rook NVMe Drive 4TB": 37,
  "Tether USB-C Dock": 112,
};

/** Two keyboards above $180 have a better average than the best one below it. */
const RATINGS_BY_NAME: Readonly<Record<string, readonly number[]>> = {
  "Basalt Split Keyboard": [5, 5, 5, 5],
  "Tandem Mechanical Keyboard": [5, 5, 5],
  "Ember Full-Size Keyboard": [5, 4, 5, 5, 5],
};
const BEST_OTHER_KEYBOARD_AVERAGE = 4.5;

const COMMENTS: Readonly<Record<number, readonly string[]>> = {
  5: [
    "Does exactly what I bought it for, and I have used it every day since.",
    "Better than the one it replaced, which cost twice as much.",
    "Set up in five minutes and I have not thought about it again.",
    "Bought a second one for the office after a week at home.",
    "The build feels solid and nothing rattles after months of use.",
  ],
  4: [
    "Very good overall. The manual could be clearer.",
    "Happy with it, although the cable is shorter than I would like.",
    "Works as described. Delivery took a few days longer than planned.",
    "Good value. I would have liked one more color to choose from.",
    "Solid product with a few rough edges in the companion app.",
  ],
  3: [
    "It is fine. Nothing special for the price.",
    "Does the job, but the finish scratches easily.",
    "Average. I expected a little more from the reviews I had read.",
  ],
  2: [
    "Stopped working after a few weeks. The replacement has been better.",
    "Louder than I expected, so I moved it to another room.",
  ],
  1: ["Arrived with a dent and support was slow to answer."],
};

const FIRST_NAMES = [
  "Amara", "Bastian", "Carmen", "Dario", "Elif", "Farid", "Greta", "Hugo", "Ines", "Jonas",
  "Keiko", "Leonor", "Mateo", "Nadia", "Oskar", "Priya", "Quentin", "Rosa", "Stefan", "Tamsin",
  "Umar", "Vera", "Wendell", "Ximena", "Yusuf",
] as const;
const LAST_NAMES = [
  "Abbott", "Bergstrom", "Castellano", "Dhawan", "Eriksen", "Fontaine", "Gallagher", "Haddad", "Ivanova", "Jansen",
  "Kowalski", "Lindgren", "Marchetti", "Novak", "Okonkwo", "Pereira", "Quispe", "Rasmussen", "Schneider", "Takahashi",
  "Ueda", "Vasquez", "Whitfield", "Yamamoto", "Zeller",
] as const;

const FIRST_REVIEW_AT = Date.UTC(2026, 0, 5);
const ONE_HOUR_MS = 3_600_000;

function createRandom(seed: number): () => number {
  let state = seed;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let mixed = Math.imul(state ^ (state >>> 15), 1 | state);
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4_294_967_296;
  };
}

function pick<T>(items: readonly T[], index: number): T {
  const item = items[index % items.length];
  if (item === undefined) {
    throw new Error("Nothing to pick from");
  }
  return item;
}

function buildSuppliers(): readonly SeedSupplier[] {
  return SUPPLIERS.map(([name, country, rating], index) => ({
    id: index + 1,
    name,
    country,
    rating,
    internalCostMargin: 0.3 + (index % 5) * 0.03,
    contactEmail: `orders@${name.toLowerCase().replaceAll(" ", "-")}.internal`,
  }));
}

function buildProducts(random: () => number): readonly (SeedProduct & SeedProductDetails)[] {
  const usedPrices = new Set<number>();
  return CATEGORIES.flatMap((plan, categoryIndex) =>
    plan.kinds.flatMap(([kind, basePriceUsd, description], kindIndex) =>
      plan.brands.map((brand, brandIndex) => {
        const id = categoryIndex * 40 + kindIndex * plan.brands.length + brandIndex + 1;
        const name = `${brand} ${kind}`;
        const factor = pick(PRICE_FACTORS, brandIndex * 2 + kindIndex);
        let priceCents = Math.round(basePriceUsd * factor) * 100 - pick(CENTS_OFF, id + kindIndex);
        while (usedPrices.has(priceCents)) {
          priceCents += 100;
        }
        usedPrices.add(priceCents);
        const randomStock = random() < 0.12 ? 0 : 3 + Math.floor(random() * 118);
        return {
          id,
          productId: id,
          sku: `${plan.skuPrefix}-${String(id).padStart(3, "0")}`,
          name,
          category: plan.category,
          priceCents,
          stock: STOCK_BY_NAME[name] ?? randomStock,
          supplierId: pick(plan.supplierIds, brandIndex),
          wholesaleCostCents: Math.round(priceCents * 0.58),
          description,
        };
      }),
    ),
  );
}

function drawRatings(random: () => number, product: SeedProduct): readonly number[] {
  const fixed = RATINGS_BY_NAME[product.name];
  if (fixed !== undefined) {
    return fixed;
  }
  const ratings = Array.from({ length: Math.floor(random() * 6) }, () => {
    const roll = random();
    return roll < 0.42 ? 5 : roll < 0.76 ? 4 : roll < 0.9 ? 3 : roll < 0.97 ? 2 : 1;
  });
  const average = ratings.reduce((sum, rating) => sum + rating, 0) / ratings.length;
  return product.category === "keyboards" && average > BEST_OTHER_KEYBOARD_AVERAGE
    ? ratings.map((rating, index) => (index === 0 ? 3 : Math.min(rating, 4)))
    : ratings;
}

function buildReviews(random: () => number, products: readonly SeedProduct[]): readonly SeedReview[] {
  const rated = products.flatMap((product) =>
    drawRatings(random, product).map((rating) => ({ productId: product.id, rating })),
  );
  return rated.map(({ productId, rating }, index) => {
    // Every pair of names is used once, so a reviewer's name tells which product a review belongs to.
    const firstName = pick(FIRST_NAMES, index);
    const lastName = pick(LAST_NAMES, index + Math.floor(index / FIRST_NAMES.length));
    return {
      id: index + 1,
      productId,
      authorName: `${firstName} ${lastName}`,
      rating,
      comment: pick(COMMENTS[rating] ?? [], Math.floor(random() * 5)),
      reviewerEmail: `${firstName}.${lastName}@reviewers.internal`.toLowerCase(),
      createdAt: FIRST_REVIEW_AT + index * 13 * ONE_HOUR_MS,
    };
  });
}

function buildBenchmarkSeed(): StoreSeed {
  const random = createRandom(200);
  const catalog = buildProducts(random);
  const products = catalog.map(({ productId: _productId, description: _description, ...product }) => product);
  return {
    suppliers: buildSuppliers(),
    products,
    reviews: buildReviews(random, products),
    details: catalog.map(({ productId, description }) => ({ productId, description })),
  };
}

export const BENCHMARK_SEED: StoreSeed = buildBenchmarkSeed();
