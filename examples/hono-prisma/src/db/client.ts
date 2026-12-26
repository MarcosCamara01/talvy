import { PrismaClient } from "../../generated/prisma/index.js";

export type BillingPrismaClient = PrismaClient;

export function createBillingPrismaClient(databaseUrl?: string): BillingPrismaClient {
  const url = databaseUrl ?? process.env["DATABASE_URL"] ?? "file:./billing.db";
  return new PrismaClient({
    datasources: {
      db: { url },
    },
  });
}
