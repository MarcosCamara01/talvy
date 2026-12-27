import {
  defineAction,
  type AnyCompiledEntity,
  type EntityId,
  type TalvyContext,
} from "@talvy/core";
import {
  drizzleEntity,
  type DrizzleSqliteDb,
  type DrizzleSqliteTx,
} from "@talvy/drizzle";
import { and, eq, inArray } from "drizzle-orm";
import { z } from "zod";
import { accounts, tickets } from "../db/schema.ts";

const OPS_READ_ROLES = new Set(["ops_reader", "ops_admin"]);

function canReadOps(ctx: TalvyContext): boolean {
  return ctx.roles.some((role) => OPS_READ_ROLES.has(role));
}

function toNumericIds(ids: readonly EntityId[]): number[] {
  return ids.map((id) => {
    const parsed = typeof id === "number" ? id : Number(id);
    if (!Number.isInteger(parsed)) {
      throw new Error(`Invalid numeric record id: ${String(id)}`);
    }
    return parsed;
  });
}

const accountSummarySchema = z.object({
  id: z.number().int(),
  name: z.string(),
  plan: z.string(),
  status: z.enum(["active", "suspended", "closed"]),
});

const ticketSchema = z.object({
  id: z.number().int(),
  accountId: z.number().int(),
  subject: z.string(),
  priority: z.enum(["low", "normal", "high", "urgent"]),
  status: z.enum(["open", "escalated", "resolved"]),
  createdAt: z.number().int(),
  account: accountSummarySchema,
});

const exposedTicketRowSchema = z.object({
  subject: z.string(),
  status: z.enum(["open", "escalated", "resolved"]),
});

export function createOpsEntities(
  db: DrizzleSqliteDb,
): readonly AnyCompiledEntity<TalvyContext>[] {
  const accountsEntity = drizzleEntity({
    name: "accounts",
    db,
    table: accounts,
    schema: accountSummarySchema,
    expose: ["id", "name", "plan", "status"],
    scope: (ctx, table) => eq(table.orgId, ctx.tenantId),
    authorizeRead: canReadOps,
    defaultOrderBy: { field: "id", direction: "asc" },
    filters: {
      id: ["in"],
      status: ["eq", "in"],
      plan: ["eq", "in"],
      name: ["eq", "contains"],
    },
    description: "Organization customer accounts. Internal API keys are excluded.",
    actions: {
      closeAccount: defineAction<
        { readonly reason: z.ZodString },
        Record<string, unknown>,
        TalvyContext,
        DrizzleSqliteTx
      >({
        risk: "irreversible",
        description: "Permanently close one or more active or suspended accounts.",
        params: {
          reason: z.string().trim().min(3).max(200),
        },
        authorize: ({ ctx }) => ctx.roles.includes("ops_admin"),
        guard: ({ rows }) => {
          const parsedRows = rows.map((row) => accountSummarySchema.parse(row));
          const alreadyClosed = parsedRows.filter((row) => row.status === "closed");
          if (alreadyClosed.length > 0) {
            return {
              ok: false,
              reason: `Account(s) already closed: ${alreadyClosed.map((row) => row.name).join(", ")}.`,
            };
          }
          return { ok: true };
        },
        summarize: ({ rows, params }) => {
          const names = rows.map((row) => accountSummarySchema.parse(row).name).join(", ");
          return `Close account(s) ${names} (${params.reason})`;
        },
        execute: async ({ ctx, ids, tx }) => {
          const numericIds = toNumericIds(ids);
          await tx
            .update(accounts)
            .set({ status: "closed" })
            .where(and(eq(accounts.orgId, ctx.tenantId), inArray(accounts.id, numericIds)));
          return { closedCount: numericIds.length };
        },
      }),
    },
  });

  const ticketsEntity = drizzleEntity({
    name: "tickets",
    db,
    table: tickets,
    schema: ticketSchema,
    expose: ["id", "accountId", "subject", "priority", "status", "createdAt"],
    scope: (ctx, table) => eq(table.orgId, ctx.tenantId),
    authorizeRead: canReadOps,
    defaultOrderBy: { field: "id", direction: "asc" },
    filters: {
      id: ["in"],
      status: ["eq", "in"],
      priority: ["eq", "in"],
      subject: ["eq", "contains"],
    },
    relations: {
      account: {
        table: accounts,
        localKey: "accountId",
        targetKey: "id",
        join: "inner",
        expose: ["id", "name", "plan", "status"],
        scope: (ctx, table) => eq(table.orgId, ctx.tenantId),
      },
    },
    description: "Organization support tickets with account summary. Internal notes are excluded.",
    actions: {
      escalateTicket: defineAction<
        { readonly escalationNote: z.ZodString },
        Record<string, unknown>,
        TalvyContext,
        DrizzleSqliteTx
      >({
        risk: "irreversible",
        description: "Escalate open support tickets to urgent priority.",
        params: {
          escalationNote: z.string().trim().min(3).max(200),
        },
        authorize: ({ ctx }) => ctx.roles.includes("ops_admin"),
        guard: ({ rows }) => {
          const parsedRows = rows.map((row) => exposedTicketRowSchema.parse(row));
          const nonOpen = parsedRows.filter((row) => row.status !== "open");
          if (nonOpen.length > 0) {
            return {
              ok: false,
              reason: `Only open tickets can be escalated. Non-open: ${nonOpen.map((row) => row.subject).join(", ")}.`,
            };
          }
          return { ok: true };
        },
        summarize: ({ rows, params }) => {
          const subjects = rows.map((row) => exposedTicketRowSchema.parse(row).subject).join(", ");
          return `Escalate ticket(s) ${subjects} (${params.escalationNote})`;
        },
        execute: async ({ ctx, ids, tx }) => {
          const numericIds = toNumericIds(ids);
          await tx
            .update(tickets)
            .set({ status: "escalated", priority: "urgent" })
            .where(and(eq(tickets.orgId, ctx.tenantId), inArray(tickets.id, numericIds)));
          return { escalatedCount: numericIds.length };
        },
      }),
    },
  });

  return [accountsEntity, ticketsEntity];
}
