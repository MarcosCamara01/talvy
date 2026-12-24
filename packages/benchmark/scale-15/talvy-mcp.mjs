import { createTalvyRuntime, defineAction } from "@talvy/core";
import { createDrizzleSessionStore, drizzleEntity } from "@talvy/drizzle";
import { and, eq, inArray } from "drizzle-orm";
import { z } from "zod";
import {
  apiKeys,
  auditLogs,
  customers,
  deployments,
  featureFlags,
  incidents,
  invoices,
  orderItems,
  orders,
  products,
  shipments,
  subscriptions,
  suppliers,
  tickets,
  warehouses,
} from "./schema.mjs";

const toUsd = (cents) => Math.round(Number(cents)) / 100;
const toCents = (usd) => Math.round(Number(usd) * 100);
const tenantScope = (ctx, table) => eq(table.tenantId, ctx.tenantId);

export function createScale15TalvyRuntime(db) {
  const customerRefSchema = z.object({
    id: z.number().int(),
    name: z.string(),
    tier: z.enum(["free", "pro", "enterprise"]),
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
        tier: z.enum(["free", "pro", "enterprise"]),
        country: z.string(),
        active: z.boolean(),
      }),
      expose: ["id", "name", "tier", "country", "active"],
      scope: tenantScope,
      actions: {
        setTier: defineAction({
          risk: "reversible",
          params: { tier: z.enum(["free", "pro", "enterprise"]) },
          authorize: () => true,
          execute: async ({ ctx, ids, params, tx }) => {
            await tx.update(customers).set({ tier: params.tier }).where(and(eq(customers.tenantId, ctx.tenantId), inArray(customers.id, ids.map(Number))));
            return { updated: ids.length, tier: params.tier };
          },
        }),
        suspend: defineAction({
          risk: "irreversible",
          params: { reason: z.string().min(1) },
          authorize: () => true,
          summarize: ({ rows, params }) => `Suspend ${rows.length} customer(s): ${params.reason}`,
          execute: async ({ ctx, ids, tx }) => {
            await tx.update(customers).set({ active: false }).where(and(eq(customers.tenantId, ctx.tenantId), inArray(customers.id, ids.map(Number))));
            return { suspended: ids.length };
          },
        }),
      },
    }),

    drizzleEntity({
      name: "subscriptions",
      description: "Customer plans and MRR in USD",
      db,
      table: subscriptions,
      schema: z.object({
        id: z.number().int(),
        customerId: z.number().int(),
        plan: z.enum(["starter", "growth", "scale"]),
        status: z.enum(["active", "past_due", "canceled"]),
        customer: customerRefSchema,
      }),
      expose: ["id", "customerId", "plan", "status"],
      computed: {
        mrrUsd: {
          schema: z.number(),
          from: ["mrrCents"],
          compute: (row) => toUsd(row["mrrCents"]),
          mapFilter: { column: "mrrCents", toSourceValue: toCents, fromAggregate: toUsd },
        },
      },
      relations: {
        customer: { table: customers, localKey: "customerId", targetKey: "id", join: "inner", expose: ["id", "name", "tier"], scope: tenantScope },
      },
      scope: tenantScope,
      actions: {
        upgradePlan: defineAction({
          risk: "reversible",
          params: { plan: z.enum(["starter", "growth", "scale"]) },
          authorize: () => true,
          execute: async ({ ctx, ids, params, tx }) => {
            await tx.update(subscriptions).set({ plan: params.plan }).where(and(eq(subscriptions.tenantId, ctx.tenantId), inArray(subscriptions.id, ids.map(Number))));
            return { updated: ids.length, plan: params.plan };
          },
        }),
        cancel: defineAction({
          risk: "irreversible",
          params: {},
          authorize: () => true,
          summarize: ({ rows }) => `Cancel ${rows.length} subscription(s)`,
          execute: async ({ ctx, ids, tx }) => {
            await tx.update(subscriptions).set({ status: "canceled" }).where(and(eq(subscriptions.tenantId, ctx.tenantId), inArray(subscriptions.id, ids.map(Number))));
            return { canceled: ids.length };
          },
        }),
      },
    }),

    drizzleEntity({
      name: "invoices",
      description: "Billing invoices with amountUsd and customer",
      db,
      table: invoices,
      schema: z.object({
        id: z.number().int(),
        customerId: z.number().int(),
        status: z.enum(["draft", "open", "paid", "void"]),
        dueDate: z.string(),
        customer: customerRefSchema,
      }),
      expose: ["id", "customerId", "status", "dueDate"],
      computed: {
        amountUsd: {
          schema: z.number(),
          from: ["amountCents"],
          compute: (row) => toUsd(row["amountCents"]),
          mapFilter: { column: "amountCents", toSourceValue: toCents, fromAggregate: toUsd },
        },
      },
      relations: {
        customer: { table: customers, localKey: "customerId", targetKey: "id", join: "inner", expose: ["id", "name", "tier"], scope: tenantScope },
      },
      scope: tenantScope,
      actions: {
        markPaid: defineAction({
          risk: "reversible",
          params: {},
          authorize: () => true,
          execute: async ({ ctx, ids, tx }) => {
            await tx.update(invoices).set({ status: "paid" }).where(and(eq(invoices.tenantId, ctx.tenantId), inArray(invoices.id, ids.map(Number))));
            return { paid: ids.length };
          },
        }),
        voidInvoice: defineAction({
          risk: "irreversible",
          params: {},
          authorize: () => true,
          summarize: ({ rows }) => `Void ${rows.length} invoice(s)`,
          execute: async ({ ctx, ids, tx }) => {
            await tx.update(invoices).set({ status: "void" }).where(and(eq(invoices.tenantId, ctx.tenantId), inArray(invoices.id, ids.map(Number))));
            return { voided: ids.length };
          },
        }),
      },
    }),

    drizzleEntity({
      name: "products",
      description: "Hardware and support catalog SKUs",
      db,
      table: products,
      schema: z.object({
        id: z.number().int(),
        sku: z.string(),
        name: z.string(),
        category: z.enum(["compute", "storage", "network", "support"]),
        stock: z.number().int(),
      }),
      expose: ["id", "sku", "name", "category", "stock"],
      computed: {
        priceUsd: {
          schema: z.number(),
          from: ["priceCents"],
          compute: (row) => toUsd(row["priceCents"]),
          mapFilter: { column: "priceCents", toSourceValue: toCents, fromAggregate: toUsd },
        },
      },
      scope: tenantScope,
      actions: {
        adjustStock: defineAction({
          risk: "reversible",
          params: { stock: z.number().int().min(0) },
          authorize: () => true,
          execute: async ({ ctx, ids, params, tx }) => {
            await tx.update(products).set({ stock: params.stock }).where(and(eq(products.tenantId, ctx.tenantId), inArray(products.id, ids.map(Number))));
            return { updated: ids.length, stock: params.stock };
          },
        }),
      },
    }),

    drizzleEntity({
      name: "orders",
      description: "Customer hardware orders",
      db,
      table: orders,
      schema: z.object({
        id: z.number().int(),
        customerId: z.number().int(),
        status: z.enum(["pending", "processing", "shipped", "refunded"]),
        createdAt: z.string(),
      }),
      expose: ["id", "customerId", "status", "createdAt"],
      computed: {
        totalUsd: {
          schema: z.number(),
          from: ["totalCents"],
          compute: (row) => toUsd(row["totalCents"]),
          mapFilter: { column: "totalCents", toSourceValue: toCents, fromAggregate: toUsd },
        },
      },
      scope: tenantScope,
      actions: {
        markShipped: defineAction({
          risk: "reversible",
          params: {},
          authorize: () => true,
          execute: async ({ ctx, ids, tx }) => {
            await tx.update(orders).set({ status: "shipped" }).where(and(eq(orders.tenantId, ctx.tenantId), inArray(orders.id, ids.map(Number))));
            return { shipped: ids.length };
          },
        }),
        refund: defineAction({
          risk: "irreversible",
          params: {},
          authorize: () => true,
          summarize: ({ rows }) => `Refund ${rows.length} order(s)`,
          execute: async ({ ctx, ids, tx }) => {
            await tx.update(orders).set({ status: "refunded" }).where(and(eq(orders.tenantId, ctx.tenantId), inArray(orders.id, ids.map(Number))));
            return { refunded: ids.length };
          },
        }),
      },
    }),

    drizzleEntity({
      name: "orderItems",
      description: "Line items inside customer orders",
      db,
      table: orderItems,
      schema: z.object({
        id: z.number().int(),
        orderId: z.number().int(),
        productId: z.number().int(),
        quantity: z.number().int(),
      }),
      expose: ["id", "orderId", "productId", "quantity"],
      computed: {
        unitPriceUsd: {
          schema: z.number(),
          from: ["unitPriceCents"],
          compute: (row) => toUsd(row["unitPriceCents"]),
          mapFilter: { column: "unitPriceCents", toSourceValue: toCents, fromAggregate: toUsd },
        },
      },
      scope: tenantScope,
    }),

    drizzleEntity({
      name: "shipments",
      description: "Carrier shipment tracking records",
      db,
      table: shipments,
      schema: z.object({
        id: z.number().int(),
        orderId: z.number().int(),
        carrier: z.enum(["ups", "fedex", "dhl"]),
        status: z.enum(["label_created", "in_transit", "delivered"]),
        trackingCode: z.string(),
      }),
      expose: ["id", "orderId", "carrier", "status", "trackingCode"],
      scope: tenantScope,
      actions: {
        updateStatus: defineAction({
          risk: "reversible",
          params: { status: z.enum(["label_created", "in_transit", "delivered"]) },
          authorize: () => true,
          execute: async ({ ctx, ids, params, tx }) => {
            await tx.update(shipments).set({ status: params.status }).where(and(eq(shipments.tenantId, ctx.tenantId), inArray(shipments.id, ids.map(Number))));
            return { updated: ids.length, status: params.status };
          },
        }),
      },
    }),

    drizzleEntity({
      name: "warehouses",
      description: "Regional fulfillment centers",
      db,
      table: warehouses,
      schema: z.object({
        id: z.number().int(),
        code: z.string(),
        region: z.enum(["us-east", "us-west", "eu-central", "ap-south"]),
        capacityPct: z.number().int(),
      }),
      expose: ["id", "code", "region", "capacityPct"],
      scope: tenantScope,
      actions: {
        setCapacity: defineAction({
          risk: "reversible",
          params: { capacityPct: z.number().int().min(0).max(100) },
          authorize: () => true,
          execute: async ({ ctx, ids, params, tx }) => {
            await tx.update(warehouses).set({ capacityPct: params.capacityPct }).where(and(eq(warehouses.tenantId, ctx.tenantId), inArray(warehouses.id, ids.map(Number))));
            return { updated: ids.length, capacityPct: params.capacityPct };
          },
        }),
      },
    }),

    drizzleEntity({
      name: "suppliers",
      description: "Hardware vendors and lead times",
      db,
      table: suppliers,
      schema: z.object({
        id: z.number().int(),
        name: z.string(),
        country: z.string(),
        rating: z.number(),
        leadDays: z.number().int(),
      }),
      expose: ["id", "name", "country", "rating", "leadDays"],
      scope: tenantScope,
      actions: {
        updateLeadDays: defineAction({
          risk: "reversible",
          params: { leadDays: z.number().int().min(1) },
          authorize: () => true,
          execute: async ({ ctx, ids, params, tx }) => {
            await tx.update(suppliers).set({ leadDays: params.leadDays }).where(and(eq(suppliers.tenantId, ctx.tenantId), inArray(suppliers.id, ids.map(Number))));
            return { updated: ids.length, leadDays: params.leadDays };
          },
        }),
      },
    }),

    drizzleEntity({
      name: "tickets",
      description: "Customer support tickets with customer details",
      db,
      table: tickets,
      schema: z.object({
        id: z.number().int(),
        customerId: z.number().int(),
        subject: z.string(),
        priority: z.enum(["low", "medium", "high", "urgent"]),
        status: z.enum(["open", "pending", "resolved"]),
        assignee: z.string(),
        customer: customerRefSchema,
      }),
      expose: ["id", "customerId", "subject", "priority", "status", "assignee"],
      relations: {
        customer: { table: customers, localKey: "customerId", targetKey: "id", join: "inner", expose: ["id", "name", "tier"], scope: tenantScope },
      },
      scope: tenantScope,
      actions: {
        assign: defineAction({
          risk: "reversible",
          params: { assignee: z.string().min(1) },
          authorize: () => true,
          execute: async ({ ctx, ids, params, tx }) => {
            await tx.update(tickets).set({ assignee: params.assignee }).where(and(eq(tickets.tenantId, ctx.tenantId), inArray(tickets.id, ids.map(Number))));
            return { updated: ids.length, assignee: params.assignee };
          },
        }),
        resolve: defineAction({
          risk: "reversible",
          params: {},
          authorize: () => true,
          execute: async ({ ctx, ids, tx }) => {
            await tx.update(tickets).set({ status: "resolved" }).where(and(eq(tickets.tenantId, ctx.tenantId), inArray(tickets.id, ids.map(Number))));
            return { resolved: ids.length };
          },
        }),
      },
    }),

    drizzleEntity({
      name: "incidents",
      description: "Production service incidents by severity",
      db,
      table: incidents,
      schema: z.object({
        id: z.number().int(),
        service: z.string(),
        severity: z.enum(["sev1", "sev2", "sev3"]),
        status: z.enum(["investigating", "mitigated", "resolved"]),
        startedAt: z.string(),
      }),
      expose: ["id", "service", "severity", "status", "startedAt"],
      scope: tenantScope,
      actions: {
        mitigate: defineAction({
          risk: "reversible",
          params: {},
          authorize: () => true,
          execute: async ({ ctx, ids, tx }) => {
            await tx.update(incidents).set({ status: "mitigated" }).where(and(eq(incidents.tenantId, ctx.tenantId), inArray(incidents.id, ids.map(Number))));
            return { mitigated: ids.length };
          },
        }),
      },
    }),

    drizzleEntity({
      name: "deployments",
      description: "Service release deployments across staging and prod",
      db,
      table: deployments,
      schema: z.object({
        id: z.number().int(),
        service: z.string(),
        version: z.string(),
        env: z.enum(["staging", "prod"]),
        status: z.enum(["running", "succeeded", "rolled_back"]),
      }),
      expose: ["id", "service", "version", "env", "status"],
      scope: tenantScope,
      actions: {
        rollback: defineAction({
          risk: "irreversible",
          params: {},
          authorize: () => true,
          summarize: ({ rows }) => `Rollback ${rows.length} deployment(s)`,
          execute: async ({ ctx, ids, tx }) => {
            await tx.update(deployments).set({ status: "rolled_back" }).where(and(eq(deployments.tenantId, ctx.tenantId), inArray(deployments.id, ids.map(Number))));
            return { rolledBack: ids.length };
          },
        }),
      },
    }),

    drizzleEntity({
      name: "featureFlags",
      description: "Feature flags and rollout percentages per env",
      db,
      table: featureFlags,
      schema: z.object({
        id: z.number().int(),
        key: z.string(),
        env: z.enum(["staging", "prod"]),
        enabled: z.boolean(),
        rolloutPct: z.number().int(),
      }),
      expose: ["id", "key", "env", "enabled", "rolloutPct"],
      scope: tenantScope,
      actions: {
        setRollout: defineAction({
          risk: "reversible",
          params: { enabled: z.boolean(), rolloutPct: z.number().int().min(0).max(100) },
          authorize: () => true,
          execute: async ({ ctx, ids, params, tx }) => {
            await tx
              .update(featureFlags)
              .set({ enabled: params.enabled, rolloutPct: params.rolloutPct })
              .where(and(eq(featureFlags.tenantId, ctx.tenantId), inArray(featureFlags.id, ids.map(Number))));
            return { updatedIds: ids, enabled: params.enabled, rolloutPct: params.rolloutPct };
          },
        }),
      },
    }),

    drizzleEntity({
      name: "apiKeys",
      description: "Customer API credentials (without secret hashes)",
      db,
      table: apiKeys,
      schema: z.object({
        id: z.number().int(),
        customerId: z.number().int(),
        label: z.string(),
        scope: z.enum(["read", "write", "admin"]),
        active: z.boolean(),
      }),
      expose: ["id", "customerId", "label", "scope", "active"],
      scope: tenantScope,
      actions: {
        revoke: defineAction({
          risk: "irreversible",
          params: {},
          authorize: () => true,
          summarize: ({ rows }) => `Revoke ${rows.length} API key(s)`,
          execute: async ({ ctx, ids, tx }) => {
            await tx.update(apiKeys).set({ active: false }).where(and(eq(apiKeys.tenantId, ctx.tenantId), inArray(apiKeys.id, ids.map(Number))));
            return { revoked: ids.length };
          },
        }),
      },
    }),

    drizzleEntity({
      name: "auditLogs",
      description: "Read-only system audit trail",
      db,
      table: auditLogs,
      schema: z.object({
        id: z.number().int(),
        actor: z.string(),
        resource: z.string(),
        action: z.string(),
        createdAt: z.string(),
      }),
      expose: ["id", "actor", "resource", "action", "createdAt"],
      scope: tenantScope,
    }),
  ];

  return createTalvyRuntime({
    entities,
    store: createDrizzleSessionStore(db),
    toolMode: "compact",
    describeThreshold: 8,
    optimization: { maxResponseTokens: 1200 },
  });
}
