import {
  createTalvyRuntime,
  type TalvyContext,
  type TalvyRuntime,
} from "@talvy/core";
import { createPrismaSessionStore } from "@talvy/prisma";
import type { BillingPrismaClient } from "../db/client.ts";
import { createBillingEntities } from "./entities.ts";

export function createBillingRuntime(
  prisma: BillingPrismaClient,
): TalvyRuntime<TalvyContext> {
  const store = createPrismaSessionStore(prisma);
  const entities = createBillingEntities(prisma);
  return createTalvyRuntime<TalvyContext>({
    entities,
    store,
    optimization: {
      maxResponseTokens: 1200,
      deduplicate: true,
    },
  });
}
