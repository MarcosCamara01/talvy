import type { AnyCompiledEntity, EntityId, TalvyContext } from "@talvy/core";
import { createPrismaEntity, definePrismaAction } from "@talvy/prisma";
import { z } from "zod";
import type { BillingPrismaClient } from "../db/client.ts";

const BILLING_READ_ROLES = new Set(["billing_reader", "billing_admin"]);

function canReadBilling(ctx: TalvyContext): boolean {
  return ctx.roles.some((role) => BILLING_READ_ROLES.has(role));
}

function toNumericIds(ids: readonly EntityId[]): number[] {
  return ids.map((id) => {
    const parsed = typeof id === "number" ? id : Number(id);
    if (!Number.isInteger(parsed)) {
      throw new Error(`Invalid numeric invoice id: ${String(id)}`);
    }
    return parsed;
  });
}

const customerSchema = z.object({
  id: z.number().int(),
  name: z.string(),
  status: z.enum(["active", "delinquent", "archived"]),
});

const invoiceSchema = z.object({
  id: z.number().int(),
  customerId: z.number().int(),
  number: z.string(),
  status: z.enum(["open", "paid", "void"]),
  amountCents: z.number().int(),
  currency: z.string(),
  issuedAt: z.number().int(),
  customer: customerSchema,
});

const exposedInvoiceRowSchema = z.object({
  number: z.string(),
  status: z.enum(["open", "paid", "void"]),
});

export function createBillingEntities(
  prisma: BillingPrismaClient,
): readonly AnyCompiledEntity<TalvyContext>[] {
  const customersEntity = createPrismaEntity({
    name: "customers",
    prisma,
    model: "customer",
    schema: customerSchema,
    expose: ["id", "name", "status"],
    scope: (ctx) => ({ workspaceId: ctx.tenantId }),
    authorizeRead: canReadBilling,
    defaultOrderBy: { field: "id", direction: "asc" },
    filters: {
      status: ["eq", "in"],
      name: ["eq", "contains"],
    },
    description: "Workspace billing customers. Email addresses and tax ID hashes are excluded.",
  });

  const invoicesEntity = createPrismaEntity({
    name: "invoices",
    prisma,
    model: "invoice",
    schema: invoiceSchema,
    expose: ["id", "customerId", "number", "status", "amountCents", "currency", "issuedAt"],
    scope: (ctx) => ({ workspaceId: ctx.tenantId }),
    authorizeRead: canReadBilling,
    defaultOrderBy: { field: "id", direction: "asc" },
    filters: {
      id: ["in"],
      status: ["eq", "in"],
      number: ["eq", "contains"],
      amountCents: ["gte", "lte"],
    },
    relations: {
      customer: {
        model: "customer",
        localKey: "customerId",
        targetKey: "id",
        cardinality: "one",
        lazy: false,
        expose: ["id", "name", "status"],
        scope: (ctx) => ({ workspaceId: ctx.tenantId }),
      },
    },
    description: "Workspace invoices with customer summary. Billing secrets are excluded.",
    actions: {
      voidInvoice: definePrismaAction(prisma, {
        risk: "irreversible",
        description: "Permanently void one or more open invoices.",
        params: {
          reason: z.string().trim().min(3).max(200),
        },
        authorize: ({ ctx }) => ctx.roles.includes("billing_admin"),
        guard: ({ rows }) => {
          const parsedRows = rows.map((row) => exposedInvoiceRowSchema.parse(row));
          const nonOpen = parsedRows.filter((row) => row.status !== "open");
          if (nonOpen.length > 0) {
            return {
              ok: false,
              reason: `Only open invoices can be voided. Non-open: ${nonOpen.map((row) => row.number).join(", ")}.`,
            };
          }
          return { ok: true };
        },
        summarize: ({ rows, params }) => {
          const numbers = rows.map((row) => exposedInvoiceRowSchema.parse(row).number).join(", ");
          return `Void invoice(s) ${numbers} (${params.reason})`;
        },
        execute: async ({ ctx, ids, tx }) => {
          const numericIds = toNumericIds(ids);
          const updated = await tx.invoice.updateMany({
            where: {
              id: { in: numericIds },
              workspaceId: ctx.tenantId,
              status: "open",
            },
            data: { status: "void" },
          });
          return { voidedCount: updated.count };
        },
      }),
    },
  });

  return [customersEntity, invoicesEntity];
}
