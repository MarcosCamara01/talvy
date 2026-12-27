import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createBillingPrismaClient, type BillingPrismaClient } from "./client.ts";

export interface SeededBillingIds {
  readonly northwindWorkspaceId: string;
  readonly solsticeWorkspaceId: string;
  readonly northwindOpenInvoiceId: number;
  readonly northwindPaidInvoiceId: number;
  readonly solsticeOpenInvoiceId: number;
}

function fixturePrivateValue(scope: string): string {
  return ["fixture", "private", scope].join("-");
}

export async function seedBillingDatabase(
  prisma: BillingPrismaClient,
): Promise<SeededBillingIds> {
  const now = Math.floor(Date.now() / 1000);

  await prisma.workspace.upsert({
    where: { id: "ws_northwind" },
    update: { name: "Northwind Cloud", plan: "enterprise" },
    create: {
      id: "ws_northwind",
      name: "Northwind Cloud",
      plan: "enterprise",
      billingSecret: fixturePrivateValue("northwind-workspace"),
      createdAt: now - 86_400,
    },
  });

  await prisma.workspace.upsert({
    where: { id: "ws_solstice" },
    update: { name: "Solstice Media", plan: "growth" },
    create: {
      id: "ws_solstice",
      name: "Solstice Media",
      plan: "growth",
      billingSecret: fixturePrivateValue("solstice-workspace"),
      createdAt: now - 86_400,
    },
  });

  const existingAda = await prisma.customer.findFirst({
    where: { workspaceId: "ws_northwind", email: "finance@ada-logistics.example" },
  });
  const ada =
    existingAda ??
    (await prisma.customer.create({
      data: {
        workspaceId: "ws_northwind",
        name: "Ada Logistics",
        email: "finance@ada-logistics.example",
        status: "active",
        taxIdHash: "taxhash-ada-northwind-001",
      },
    }));

  const existingCobalt = await prisma.customer.findFirst({
    where: { workspaceId: "ws_northwind", email: "ap@cobalt-labs.example" },
  });
  const cobalt =
    existingCobalt ??
    (await prisma.customer.create({
      data: {
        workspaceId: "ws_northwind",
        name: "Cobalt Labs",
        email: "ap@cobalt-labs.example",
        status: "active",
        taxIdHash: "taxhash-cobalt-northwind-002",
      },
    }));

  const existingSolsticeCustomer = await prisma.customer.findFirst({
    where: { workspaceId: "ws_solstice", email: "billing@solstice-studio.example" },
  });
  const solsticeCustomer =
    existingSolsticeCustomer ??
    (await prisma.customer.create({
      data: {
        workspaceId: "ws_solstice",
        name: "Solstice Studio",
        email: "billing@solstice-studio.example",
        status: "active",
        taxIdHash: "taxhash-solstice-studio-003",
      },
    }));

  const nwOpen = await prisma.invoice.upsert({
    where: { number: "INV-NW-1001" },
    update: {},
    create: {
      workspaceId: "ws_northwind",
      customerId: ada.id,
      number: "INV-NW-1001",
      status: "open",
      amountCents: 125_000,
      currency: "USD",
      billingSecret: fixturePrivateValue("inv-nw-1001"),
      issuedAt: now - 7_200,
    },
  });

  const nwPaid = await prisma.invoice.upsert({
    where: { number: "INV-NW-1002" },
    update: {},
    create: {
      workspaceId: "ws_northwind",
      customerId: cobalt.id,
      number: "INV-NW-1002",
      status: "paid",
      amountCents: 49_000,
      currency: "USD",
      billingSecret: fixturePrivateValue("inv-nw-1002"),
      issuedAt: now - 43_200,
    },
  });

  const slOpen = await prisma.invoice.upsert({
    where: { number: "INV-SL-2001" },
    update: {},
    create: {
      workspaceId: "ws_solstice",
      customerId: solsticeCustomer.id,
      number: "INV-SL-2001",
      status: "open",
      amountCents: 88_000,
      currency: "USD",
      billingSecret: fixturePrivateValue("inv-sl-2001"),
      issuedAt: now - 3_600,
    },
  });

  return {
    northwindWorkspaceId: "ws_northwind",
    solsticeWorkspaceId: "ws_solstice",
    northwindOpenInvoiceId: nwOpen.id,
    northwindPaidInvoiceId: nwPaid.id,
    solsticeOpenInvoiceId: slOpen.id,
  };
}

const isEntrypoint =
  process.argv[1] !== undefined &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isEntrypoint) {
  const prisma = createBillingPrismaClient();
  try {
    const seeded = await seedBillingDatabase(prisma);
    console.log("Seeded billing database:", seeded);
  } finally {
    await prisma.$disconnect();
  }
}
