import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { DrizzleSqliteDb } from "@talvy/drizzle";
import { and, eq } from "drizzle-orm";
import { openOpsDatabase } from "./client.js";
import { accounts, organizations, tickets } from "./schema.js";

export interface SeededOpsIds {
  readonly atlasOrgId: string;
  readonly beaconOrgId: string;
  readonly atlasActiveAccountId: number;
  readonly atlasClosedAccountId: number;
  readonly atlasOpenTicketId: number;
  readonly beaconActiveAccountId: number;
  readonly beaconOpenTicketId: number;
}

function fixturePrivateValue(scope: string): string {
  return ["fixture", "private", scope].join("-");
}

export async function seedOpsDatabase(
  db: DrizzleSqliteDb,
): Promise<SeededOpsIds> {
  const now = Math.floor(Date.now() / 1000);

  await db
    .insert(organizations)
    .values([
      {
        id: "org_atlas",
        name: "Atlas Ops",
        tier: "enterprise",
        webhookSecret: fixturePrivateValue("atlas-webhook"),
        createdAt: now - 86_400,
      },
      {
        id: "org_beacon",
        name: "Beacon Support",
        tier: "priority",
        webhookSecret: fixturePrivateValue("beacon-webhook"),
        createdAt: now - 86_400,
      },
    ])
    .onConflictDoNothing();

  const findOrCreateAccount = async (input: {
    readonly orgId: string;
    readonly name: string;
    readonly plan: string;
    readonly status: "active" | "suspended" | "closed";
    readonly internalApiKey: string;
  }): Promise<number> => {
    const existing = await db
      .select({ id: accounts.id })
      .from(accounts)
      .where(and(eq(accounts.orgId, input.orgId), eq(accounts.name, input.name)))
      .limit(1);
    if (existing[0] !== undefined) {
      return existing[0].id;
    }
    const inserted = await db
      .insert(accounts)
      .values(input)
      .returning({ id: accounts.id });
    const row = inserted[0];
    if (row === undefined) {
      throw new Error(`Failed to insert account ${input.name}`);
    }
    return row.id;
  };

  const atlasActiveAccountId = await findOrCreateAccount({
    orgId: "org_atlas",
    name: "Meridian Freight",
    plan: "enterprise",
    status: "active",
    internalApiKey: fixturePrivateValue("meridian-account-key"),
  });

  const atlasClosedAccountId = await findOrCreateAccount({
    orgId: "org_atlas",
    name: "Legacy Relay",
    plan: "starter",
    status: "closed",
    internalApiKey: fixturePrivateValue("legacy-account-key"),
  });

  const beaconActiveAccountId = await findOrCreateAccount({
    orgId: "org_beacon",
    name: "Harbor Retail",
    plan: "growth",
    status: "active",
    internalApiKey: fixturePrivateValue("harbor-account-key"),
  });

  const findOrCreateTicket = async (input: {
    readonly orgId: string;
    readonly accountId: number;
    readonly subject: string;
    readonly priority: "low" | "normal" | "high" | "urgent";
    readonly status: "open" | "escalated" | "resolved";
    readonly internalNotes: string;
    readonly createdAt: number;
  }): Promise<number> => {
    const existing = await db
      .select({ id: tickets.id })
      .from(tickets)
      .where(and(eq(tickets.orgId, input.orgId), eq(tickets.subject, input.subject)))
      .limit(1);
    if (existing[0] !== undefined) {
      return existing[0].id;
    }
    const inserted = await db
      .insert(tickets)
      .values(input)
      .returning({ id: tickets.id });
    const row = inserted[0];
    if (row === undefined) {
      throw new Error(`Failed to insert ticket ${input.subject}`);
    }
    return row.id;
  };

  const atlasOpenTicketId = await findOrCreateTicket({
    orgId: "org_atlas",
    accountId: atlasActiveAccountId,
    subject: "Webhook delivery timeout on eu-west",
    priority: "high",
    status: "open",
    internalNotes: "private-runbook-atlas-edge-node-4",
    createdAt: now - 3_600,
  });

  const beaconOpenTicketId = await findOrCreateTicket({
    orgId: "org_beacon",
    accountId: beaconActiveAccountId,
    subject: "POS sync delay after store rotation",
    priority: "normal",
    status: "open",
    internalNotes: "private-runbook-beacon-queue-9",
    createdAt: now - 1_800,
  });

  return {
    atlasOrgId: "org_atlas",
    beaconOrgId: "org_beacon",
    atlasActiveAccountId,
    atlasClosedAccountId,
    atlasOpenTicketId,
    beaconActiveAccountId,
    beaconOpenTicketId,
  };
}

const isEntrypoint =
  process.argv[1] !== undefined &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isEntrypoint) {
  const handle = await openOpsDatabase();
  try {
    const seeded = await seedOpsDatabase(handle.db);
    console.log("Seeded ops database:", seeded);
  } finally {
    handle.close();
  }
}
