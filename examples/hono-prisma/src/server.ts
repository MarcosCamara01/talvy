import { serve } from "@hono/node-server";
import { createBillingApp } from "./app.ts";
import { createBillingPrismaClient } from "./db/client.ts";

const port = Number(process.env["PORT"] ?? 3200);
const baseUrl = process.env["APP_URL"] ?? `http://127.0.0.1:${port}`;
const prisma = createBillingPrismaClient();
const app = createBillingApp({ prisma, baseUrl });

const server = serve({ fetch: app.fetch, port }, (info) => {
  console.log(`Hono + Prisma Talvy example listening on http://127.0.0.1:${info.port}`);
});

const shutdown = async (): Promise<void> => {
  server.close();
  await prisma.$disconnect();
};

process.on("SIGINT", () => void shutdown());
process.on("SIGTERM", () => void shutdown());
