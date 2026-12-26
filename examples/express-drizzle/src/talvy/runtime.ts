import {
  createTalvyRuntime,
  type TalvyContext,
  type TalvyRuntime,
} from "@talvy/core";
import { createDrizzleSessionStore, type DrizzleSqliteDb } from "@talvy/drizzle";
import { createOpsEntities } from "./entities.js";

export function createOpsRuntime(
  db: DrizzleSqliteDb,
): TalvyRuntime<TalvyContext> {
  const store = createDrizzleSessionStore(db);
  const entities = createOpsEntities(db);
  return createTalvyRuntime<TalvyContext>({
    entities,
    store,
    optimization: {
      maxResponseTokens: 1200,
      deduplicate: true,
    },
  });
}
