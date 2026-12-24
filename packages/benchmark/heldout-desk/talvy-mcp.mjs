import { createTalvyRuntime, defineAction, TalvyError } from "@talvy/core";
import { createDrizzleSessionStore, drizzleEntity } from "@talvy/drizzle";
import { and, eq, inArray } from "drizzle-orm";
import { z } from "zod";
import { toCents, toUsd } from "./queries.mjs";
import {
  AGENT_TEAMS,
  AUDIT_ENTITY_TYPES,
  INVOICE_STATUSES,
  REGIONS,
  TICKET_PRIORITIES,
  TICKET_STATUSES,
  TIERS,
  agents,
  auditEvents,
  customers,
  invoiceLines,
  invoices,
  plans,
  ticketComments,
  tickets,
} from "./schema.mjs";

const tenantScope = (ctx, table) => eq(table.tenantId, ctx.tenantId);

export function createHeldoutTalvyRuntime(db) {
  const customerRefSchema = z.object({
    id: z.number().int(),
    name: z.string(),
    region: z.enum(REGIONS),
    tier: z.enum(TIERS),
  });

  const commentRelationSchema = z.object({
    id: z.number().int(),
    authorName: z.string(),
    body: z.string(),
    createdAt: z.string(),
  });

  const invoiceLineRelationSchema = z.object({
    id: z.number().int(),
    description: z.string(),
    qty: z.number().int(),
    unitCents: z.number().int(),
  });

  const entities = [
    drizzleEntity({
      name: "customers",
      description: "B2B customer accounts",
      db,
      table: customers,
      schema: z.object({
        id: z.number().int(),
        name: z.string(),
        region: z.enum(REGIONS),
        tier: z.enum(TIERS),
        active: z.boolean(),
      }),
      expose: ["id", "name", "region", "tier", "active"],
      scope: tenantScope,
      defaultOrderBy: { field: "id", direction: "asc" },
      defaultLimit: 20,
      maxRows: 50,
    }),

    drizzleEntity({
      name: "tickets",
      description: "Customer support tickets with customer details and lazy comments",
      db,
      table: tickets,
      schema: z.object({
        id: z.number().int(),
        customerId: z.number().int(),
        title: z.string(),
        status: z.enum(TICKET_STATUSES),
        priority: z.enum(TICKET_PRIORITIES),
        assigneeName: z.string().nullable(),
        createdAt: z.string(),
        customer: customerRefSchema,
        comments: z.array(commentRelationSchema).optional(),
      }),
      expose: ["id", "customerId", "title", "status", "priority", "assigneeName", "createdAt"],
      relations: {
        customer: {
          table: customers,
          localKey: "customerId",
          targetKey: "id",
          join: "inner",
          expose: ["id", "name", "region", "tier"],
          scope: tenantScope,
        },
        comments: {
          table: ticketComments,
          localKey: "id",
          targetKey: "ticketId",
          cardinality: "many",
          lazy: true,
          maxItemsPerParent: 10,
          expose: ["id", "authorName", "body", "createdAt"],
          scope: tenantScope,
        },
      },
      scope: tenantScope,
      defaultOrderBy: { field: "id", direction: "asc" },
      defaultLimit: 20,
      maxRows: 50,
      actions: {
        updateTicket: defineAction({
          risk: "reversible",
          description: "Update assignee, status, and/or priority for selected ticket(s)",
          params: {
            assigneeName: z.string().min(1).exactOptional(),
            status: z.enum(TICKET_STATUSES).exactOptional(),
            priority: z.enum(TICKET_PRIORITIES).exactOptional(),
          },
          authorize: () => true,
          guard: ({ params }) => {
            if (
              params.assigneeName === undefined &&
              params.status === undefined &&
              params.priority === undefined
            ) {
              return { ok: false, reason: "Provide at least one of assigneeName, status, or priority." };
            }
            return { ok: true };
          },
          execute: async ({ ctx, ids, rows, params, tx }) => {
            const patch = {};
            if (params.assigneeName !== undefined) {
              const [agent] = await tx
                .select({ name: agents.name })
                .from(agents)
                .where(
                  and(
                    eq(agents.tenantId, ctx.tenantId),
                    eq(agents.name, params.assigneeName),
                    eq(agents.active, true),
                  ),
                );
              if (!agent) {
                throw new TalvyError("INVALID_INPUT", `Active agent "${params.assigneeName}" not found.`);
              }
              patch.assigneeName = agent.name;
            }
            if (params.status !== undefined) {
              patch.status = params.status;
            }
            if (params.priority !== undefined) {
              patch.priority = params.priority;
            }

            const numIds = ids.map(Number);
            await tx
              .update(tickets)
              .set(patch)
              .where(and(eq(tickets.tenantId, ctx.tenantId), inArray(tickets.id, numIds)));

            return {
              updated: rows.map((row) => ({
                id: row["id"],
                title: row["title"],
                status: patch.status ?? row["status"],
                priority: patch.priority ?? row["priority"],
                assigneeName: "assigneeName" in patch ? patch.assigneeName : row["assigneeName"],
              })),
            };
          },
        }),
      },
    }),

    drizzleEntity({
      name: "ticketComments",
      description: "Support ticket comments in chronological order",
      db,
      table: ticketComments,
      schema: z.object({
        id: z.number().int(),
        ticketId: z.number().int(),
        authorName: z.string(),
        body: z.string(),
        createdAt: z.string(),
      }),
      expose: ["id", "ticketId", "authorName", "body", "createdAt"],
      scope: tenantScope,
      defaultOrderBy: { field: "id", direction: "asc" },
      defaultLimit: 20,
      maxRows: 50,
    }),

    drizzleEntity({
      name: "invoices",
      description: "Billing invoices with amountUsd, customer details, and lazy line items",
      db,
      table: invoices,
      schema: z.object({
        id: z.number().int(),
        customerId: z.number().int(),
        invoiceNumber: z.string(),
        status: z.enum(INVOICE_STATUSES),
        dueDate: z.string(),
        customer: customerRefSchema,
        lines: z.array(invoiceLineRelationSchema).optional(),
      }),
      expose: ["id", "customerId", "invoiceNumber", "status", "dueDate"],
      computed: {
        amountUsd: {
          schema: z.number(),
          from: ["amountCents"],
          compute: (row) => toUsd(row["amountCents"]),
          mapFilter: {
            column: "amountCents",
            toSourceValue: toCents,
            fromAggregate: toUsd,
          },
        },
      },
      relations: {
        customer: {
          table: customers,
          localKey: "customerId",
          targetKey: "id",
          join: "inner",
          expose: ["id", "name", "region", "tier"],
          scope: tenantScope,
        },
        lines: {
          table: invoiceLines,
          localKey: "id",
          targetKey: "invoiceId",
          cardinality: "many",
          lazy: true,
          maxItemsPerParent: 10,
          expose: ["id", "description", "qty", "unitCents"],
          scope: tenantScope,
        },
      },
      scope: tenantScope,
      defaultOrderBy: { field: "id", direction: "asc" },
      defaultLimit: 20,
      maxRows: 50,
      actions: {
        voidInvoice: defineAction({
          risk: "irreversible",
          description: "Permanently void/refund selected invoice(s); requires human approval",
          params: {
            reason: z.string().min(1).exactOptional(),
          },
          authorize: () => true,
          summarize: ({ rows, params }) => {
            const labels = rows.map((row) => String(row["invoiceNumber"] ?? row["id"])).join(", ");
            return `Permanently void invoice(s) ${labels}${params.reason ? ` (${params.reason})` : ""}`;
          },
          execute: async ({ ctx, ids, tx }) => {
            const numIds = ids.map(Number);
            await tx
              .update(invoices)
              .set({ status: "void" })
              .where(and(eq(invoices.tenantId, ctx.tenantId), inArray(invoices.id, numIds)));
            return { voidedIds: numIds, status: "void" };
          },
        }),
      },
    }),

    drizzleEntity({
      name: "invoiceLines",
      description: "Individual line items on invoices",
      db,
      table: invoiceLines,
      schema: z.object({
        id: z.number().int(),
        invoiceId: z.number().int(),
        description: z.string(),
        qty: z.number().int(),
      }),
      expose: ["id", "invoiceId", "description", "qty"],
      computed: {
        unitUsd: {
          schema: z.number(),
          from: ["unitCents"],
          compute: (row) => toUsd(row["unitCents"]),
          mapFilter: {
            column: "unitCents",
            toSourceValue: toCents,
            fromAggregate: toUsd,
          },
        },
      },
      scope: tenantScope,
      defaultOrderBy: { field: "id", direction: "asc" },
      defaultLimit: 20,
      maxRows: 50,
    }),

    drizzleEntity({
      name: "agents",
      description: "Support desk agents by team",
      db,
      table: agents,
      schema: z.object({
        id: z.number().int(),
        name: z.string(),
        team: z.enum(AGENT_TEAMS),
        active: z.boolean(),
      }),
      expose: ["id", "name", "team", "active"],
      scope: tenantScope,
      defaultOrderBy: { field: "id", direction: "asc" },
      defaultLimit: 20,
      maxRows: 50,
    }),

    drizzleEntity({
      name: "plans",
      description: "Subscription plan tiers and SLA hours",
      db,
      table: plans,
      schema: z.object({
        id: z.number().int(),
        code: z.enum(TIERS),
        monthlyUsd: z.number().int(),
        slaHours: z.number().int(),
      }),
      expose: ["id", "code", "monthlyUsd", "slaHours"],
      scope: tenantScope,
      defaultOrderBy: { field: "id", direction: "asc" },
      defaultLimit: 20,
      maxRows: 50,
    }),

    drizzleEntity({
      name: "auditEvents",
      description: "Read-only system audit trail",
      db,
      table: auditEvents,
      schema: z.object({
        id: z.number().int(),
        entityType: z.enum(AUDIT_ENTITY_TYPES),
        entityId: z.number().int(),
        summary: z.string(),
        createdAt: z.string(),
      }),
      expose: ["id", "entityType", "entityId", "summary", "createdAt"],
      scope: tenantScope,
      defaultOrderBy: { field: "id", direction: "asc" },
      defaultLimit: 20,
      maxRows: 50,
    }),
  ];

  return createTalvyRuntime({
    entities,
    store: createDrizzleSessionStore(db),
    toolMode: "compact",
    optimization: { maxResponseTokens: 1200 },
  });
}
