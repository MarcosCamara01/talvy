import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { and, eq, gte, lte } from "drizzle-orm";
import { z } from "zod";
import {
  TENANT_ID,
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
const reply = (body) => ({ content: [{ type: "text", text: JSON.stringify(body) }] });
const fail = (message) => ({ content: [{ type: "text", text: message }], isError: true });

export function createScale15BaselineMcpServer(db) {
  const server = new McpServer({ name: "scale15-handwritten", version: "1.0.0" });

  // 1. customers (list, get, set_tier, suspend)
  server.registerTool(
    "list_customers",
    {
      description: "List customers with optional tier, country, or active status filters.",
      inputSchema: {
        tier: z.enum(["free", "pro", "enterprise"]).optional(),
        country: z.string().optional(),
        active: z.boolean().optional(),
      },
      annotations: { readOnlyHint: true },
    },
    async ({ tier, country, active }) => {
      const conds = [eq(customers.tenantId, TENANT_ID)];
      if (tier !== undefined) conds.push(eq(customers.tier, tier));
      if (country !== undefined) conds.push(eq(customers.country, country));
      if (active !== undefined) conds.push(eq(customers.active, active));
      const rows = await db
        .select({ id: customers.id, name: customers.name, tier: customers.tier, country: customers.country, active: customers.active })
        .from(customers)
        .where(and(...conds));
      return reply({ customers: rows });
    },
  );
  server.registerTool(
    "get_customer",
    {
      description: "Get one customer by id.",
      inputSchema: { id: z.number().int() },
      annotations: { readOnlyHint: true },
    },
    async ({ id }) => {
      const [row] = await db
        .select({ id: customers.id, name: customers.name, tier: customers.tier, country: customers.country, active: customers.active })
        .from(customers)
        .where(and(eq(customers.tenantId, TENANT_ID), eq(customers.id, id)));
      return row ? reply(row) : fail(`Customer ${id} not found.`);
    },
  );
  server.registerTool(
    "set_customer_tier",
    {
      description: "Update a customer's tier.",
      inputSchema: { customer_id: z.number().int(), tier: z.enum(["free", "pro", "enterprise"]) },
    },
    async ({ customer_id, tier }) => {
      await db.update(customers).set({ tier }).where(and(eq(customers.tenantId, TENANT_ID), eq(customers.id, customer_id)));
      return reply({ customer_id, tier });
    },
  );

  // 2. subscriptions (list, get, upgrade)
  server.registerTool(
    "list_subscriptions",
    {
      description: "List customer subscriptions with plan, status, and MRR in USD.",
      inputSchema: {
        customer_id: z.number().int().optional(),
        plan: z.enum(["starter", "growth", "scale"]).optional(),
        status: z.enum(["active", "past_due", "canceled"]).optional(),
      },
      annotations: { readOnlyHint: true },
    },
    async ({ customer_id, plan, status }) => {
      const conds = [eq(subscriptions.tenantId, TENANT_ID)];
      if (customer_id !== undefined) conds.push(eq(subscriptions.customerId, customer_id));
      if (plan !== undefined) conds.push(eq(subscriptions.plan, plan));
      if (status !== undefined) conds.push(eq(subscriptions.status, status));
      const rows = await db.select().from(subscriptions).where(and(...conds));
      return reply({
        subscriptions: rows.map((r) => ({
          id: r.id,
          customer_id: r.customerId,
          plan: r.plan,
          status: r.status,
          mrr_usd: toUsd(r.mrrCents),
        })),
      });
    },
  );
  server.registerTool(
    "get_subscription",
    {
      description: "Get one subscription by id.",
      inputSchema: { id: z.number().int() },
      annotations: { readOnlyHint: true },
    },
    async ({ id }) => {
      const [r] = await db.select().from(subscriptions).where(and(eq(subscriptions.tenantId, TENANT_ID), eq(subscriptions.id, id)));
      return r ? reply({ id: r.id, customer_id: r.customerId, plan: r.plan, status: r.status, mrr_usd: toUsd(r.mrrCents) }) : fail(`Subscription ${id} not found.`);
    },
  );
  server.registerTool(
    "upgrade_subscription",
    {
      description: "Upgrade a subscription to a new plan.",
      inputSchema: { subscription_id: z.number().int(), plan: z.enum(["starter", "growth", "scale"]) },
    },
    async ({ subscription_id, plan }) => {
      await db.update(subscriptions).set({ plan }).where(and(eq(subscriptions.tenantId, TENANT_ID), eq(subscriptions.id, subscription_id)));
      return reply({ subscription_id, plan });
    },
  );

  // 3. invoices (list, get, mark_paid)
  server.registerTool(
    "list_invoices",
    {
      description: "List invoices with status, USD amount range, and customer id filters.",
      inputSchema: {
        customer_id: z.number().int().optional(),
        status: z.enum(["draft", "open", "paid", "void"]).optional(),
        min_amount_usd: z.number().min(0).optional(),
        max_amount_usd: z.number().min(0).optional(),
      },
      annotations: { readOnlyHint: true },
    },
    async ({ customer_id, status, min_amount_usd, max_amount_usd }) => {
      const conds = [eq(invoices.tenantId, TENANT_ID)];
      if (customer_id !== undefined) conds.push(eq(invoices.customerId, customer_id));
      if (status !== undefined) conds.push(eq(invoices.status, status));
      if (min_amount_usd !== undefined) conds.push(gte(invoices.amountCents, toCents(min_amount_usd)));
      if (max_amount_usd !== undefined) conds.push(lte(invoices.amountCents, toCents(max_amount_usd)));
      const rows = await db.select().from(invoices).where(and(...conds));
      return reply({
        invoices: rows.map((r) => ({
          id: r.id,
          customer_id: r.customerId,
          status: r.status,
          amount_usd: toUsd(r.amountCents),
          due_date: r.dueDate,
        })),
      });
    },
  );
  server.registerTool(
    "get_invoice",
    {
      description: "Get one invoice by id.",
      inputSchema: { id: z.number().int() },
      annotations: { readOnlyHint: true },
    },
    async ({ id }) => {
      const [r] = await db.select().from(invoices).where(and(eq(invoices.tenantId, TENANT_ID), eq(invoices.id, id)));
      return r ? reply({ id: r.id, customer_id: r.customerId, status: r.status, amount_usd: toUsd(r.amountCents), due_date: r.dueDate }) : fail(`Invoice ${id} not found.`);
    },
  );
  server.registerTool(
    "mark_invoice_paid",
    {
      description: "Mark an invoice as paid.",
      inputSchema: { invoice_id: z.number().int() },
    },
    async ({ invoice_id }) => {
      await db.update(invoices).set({ status: "paid" }).where(and(eq(invoices.tenantId, TENANT_ID), eq(invoices.id, invoice_id)));
      return reply({ invoice_id, status: "paid" });
    },
  );

  // 4. products (list, get, adjust_stock)
  server.registerTool(
    "list_products",
    {
      description: "List hardware and support products with optional category filter.",
      inputSchema: { category: z.enum(["compute", "storage", "network", "support"]).optional() },
      annotations: { readOnlyHint: true },
    },
    async ({ category }) => {
      const conds = [eq(products.tenantId, TENANT_ID)];
      if (category !== undefined) conds.push(eq(products.category, category));
      const rows = await db.select().from(products).where(and(...conds));
      return reply({ products: rows.map((r) => ({ id: r.id, sku: r.sku, name: r.name, category: r.category, price_usd: toUsd(r.priceCents), stock: r.stock })) });
    },
  );
  server.registerTool(
    "get_product",
    {
      description: "Get one product by id.",
      inputSchema: { id: z.number().int() },
      annotations: { readOnlyHint: true },
    },
    async ({ id }) => {
      const [r] = await db.select().from(products).where(and(eq(products.tenantId, TENANT_ID), eq(products.id, id)));
      return r ? reply({ id: r.id, sku: r.sku, name: r.name, category: r.category, price_usd: toUsd(r.priceCents), stock: r.stock }) : fail(`Product ${id} not found.`);
    },
  );
  server.registerTool(
    "adjust_product_stock",
    {
      description: "Set inventory stock count for a product.",
      inputSchema: { product_id: z.number().int(), stock: z.number().int().min(0) },
    },
    async ({ product_id, stock }) => {
      await db.update(products).set({ stock }).where(and(eq(products.tenantId, TENANT_ID), eq(products.id, product_id)));
      return reply({ product_id, stock });
    },
  );

  // 5. orders (list, get, mark_shipped)
  server.registerTool(
    "list_orders",
    {
      description: "List customer orders with optional status or customer filter.",
      inputSchema: { customer_id: z.number().int().optional(), status: z.enum(["pending", "processing", "shipped", "refunded"]).optional() },
      annotations: { readOnlyHint: true },
    },
    async ({ customer_id, status }) => {
      const conds = [eq(orders.tenantId, TENANT_ID)];
      if (customer_id !== undefined) conds.push(eq(orders.customerId, customer_id));
      if (status !== undefined) conds.push(eq(orders.status, status));
      const rows = await db.select().from(orders).where(and(...conds));
      return reply({ orders: rows.map((r) => ({ id: r.id, customer_id: r.customerId, status: r.status, total_usd: toUsd(r.totalCents), created_at: r.createdAt })) });
    },
  );
  server.registerTool(
    "get_order",
    {
      description: "Get one order by id.",
      inputSchema: { id: z.number().int() },
      annotations: { readOnlyHint: true },
    },
    async ({ id }) => {
      const [r] = await db.select().from(orders).where(and(eq(orders.tenantId, TENANT_ID), eq(orders.id, id)));
      return r ? reply({ id: r.id, customer_id: r.customerId, status: r.status, total_usd: toUsd(r.totalCents), created_at: r.createdAt }) : fail(`Order ${id} not found.`);
    },
  );
  server.registerTool(
    "mark_order_shipped",
    {
      description: "Mark an order as shipped.",
      inputSchema: { order_id: z.number().int() },
    },
    async ({ order_id }) => {
      await db.update(orders).set({ status: "shipped" }).where(and(eq(orders.tenantId, TENANT_ID), eq(orders.id, order_id)));
      return reply({ order_id, status: "shipped" });
    },
  );

  // 6. order_items (list, get)
  server.registerTool(
    "list_order_items",
    {
      description: "List line items for orders.",
      inputSchema: { order_id: z.number().int().optional() },
      annotations: { readOnlyHint: true },
    },
    async ({ order_id }) => {
      const conds = [eq(orderItems.tenantId, TENANT_ID)];
      if (order_id !== undefined) conds.push(eq(orderItems.orderId, order_id));
      const rows = await db.select().from(orderItems).where(and(...conds));
      return reply({ order_items: rows.map((r) => ({ id: r.id, order_id: r.orderId, product_id: r.productId, quantity: r.quantity, unit_price_usd: toUsd(r.unitPriceCents) })) });
    },
  );
  server.registerTool(
    "get_order_item",
    {
      description: "Get one order item by id.",
      inputSchema: { id: z.number().int() },
      annotations: { readOnlyHint: true },
    },
    async ({ id }) => {
      const [r] = await db.select().from(orderItems).where(and(eq(orderItems.tenantId, TENANT_ID), eq(orderItems.id, id)));
      return r ? reply({ id: r.id, order_id: r.orderId, product_id: r.productId, quantity: r.quantity, unit_price_usd: toUsd(r.unitPriceCents) }) : fail(`Order item ${id} not found.`);
    },
  );

  // 7. shipments (list, get, update_status)
  server.registerTool(
    "list_shipments",
    {
      description: "List shipments with optional carrier or status filter.",
      inputSchema: { carrier: z.enum(["ups", "fedex", "dhl"]).optional(), status: z.enum(["label_created", "in_transit", "delivered"]).optional() },
      annotations: { readOnlyHint: true },
    },
    async ({ carrier, status }) => {
      const conds = [eq(shipments.tenantId, TENANT_ID)];
      if (carrier !== undefined) conds.push(eq(shipments.carrier, carrier));
      if (status !== undefined) conds.push(eq(shipments.status, status));
      const rows = await db.select().from(shipments).where(and(...conds));
      return reply({ shipments: rows.map(({ tenantId: _t, ...r }) => r) });
    },
  );
  server.registerTool(
    "get_shipment",
    {
      description: "Get one shipment by id.",
      inputSchema: { id: z.number().int() },
      annotations: { readOnlyHint: true },
    },
    async ({ id }) => {
      const [r] = await db.select().from(shipments).where(and(eq(shipments.tenantId, TENANT_ID), eq(shipments.id, id)));
      return r ? reply({ id: r.id, orderId: r.orderId, carrier: r.carrier, status: r.status, trackingCode: r.trackingCode }) : fail(`Shipment ${id} not found.`);
    },
  );
  server.registerTool(
    "update_shipment_status",
    {
      description: "Update a shipment's delivery status.",
      inputSchema: { shipment_id: z.number().int(), status: z.enum(["label_created", "in_transit", "delivered"]) },
    },
    async ({ shipment_id, status }) => {
      await db.update(shipments).set({ status }).where(and(eq(shipments.tenantId, TENANT_ID), eq(shipments.id, shipment_id)));
      return reply({ shipment_id, status });
    },
  );

  // 8. warehouses (list, get, set_capacity)
  server.registerTool(
    "list_warehouses",
    {
      description: "List regional warehouses.",
      inputSchema: { region: z.enum(["us-east", "us-west", "eu-central", "ap-south"]).optional() },
      annotations: { readOnlyHint: true },
    },
    async ({ region }) => {
      const conds = [eq(warehouses.tenantId, TENANT_ID)];
      if (region !== undefined) conds.push(eq(warehouses.region, region));
      const rows = await db.select().from(warehouses).where(and(...conds));
      return reply({ warehouses: rows.map(({ tenantId: _t, ...r }) => r) });
    },
  );
  server.registerTool(
    "get_warehouse",
    {
      description: "Get one warehouse by id.",
      inputSchema: { id: z.number().int() },
      annotations: { readOnlyHint: true },
    },
    async ({ id }) => {
      const [r] = await db.select().from(warehouses).where(and(eq(warehouses.tenantId, TENANT_ID), eq(warehouses.id, id)));
      return r ? reply({ id: r.id, code: r.code, region: r.region, capacityPct: r.capacityPct }) : fail(`Warehouse ${id} not found.`);
    },
  );
  server.registerTool(
    "set_warehouse_capacity",
    {
      description: "Update capacity utilization percentage for a warehouse.",
      inputSchema: { warehouse_id: z.number().int(), capacity_pct: z.number().int().min(0).max(100) },
    },
    async ({ warehouse_id, capacity_pct }) => {
      await db.update(warehouses).set({ capacityPct: capacity_pct }).where(and(eq(warehouses.tenantId, TENANT_ID), eq(warehouses.id, warehouse_id)));
      return reply({ warehouse_id, capacity_pct });
    },
  );

  // 9. suppliers (list, get, update_lead_days)
  server.registerTool(
    "list_suppliers",
    {
      description: "List hardware suppliers and lead times.",
      inputSchema: { country: z.string().optional() },
      annotations: { readOnlyHint: true },
    },
    async ({ country }) => {
      const conds = [eq(suppliers.tenantId, TENANT_ID)];
      if (country !== undefined) conds.push(eq(suppliers.country, country));
      const rows = await db
        .select({ id: suppliers.id, name: suppliers.name, country: suppliers.country, rating: suppliers.rating, leadDays: suppliers.leadDays })
        .from(suppliers)
        .where(and(...conds));
      return reply({ suppliers: rows });
    },
  );
  server.registerTool(
    "get_supplier",
    {
      description: "Get one supplier by id.",
      inputSchema: { id: z.number().int() },
      annotations: { readOnlyHint: true },
    },
    async ({ id }) => {
      const [r] = await db
        .select({ id: suppliers.id, name: suppliers.name, country: suppliers.country, rating: suppliers.rating, leadDays: suppliers.leadDays })
        .from(suppliers)
        .where(and(eq(suppliers.tenantId, TENANT_ID), eq(suppliers.id, id)));
      return r ? reply(r) : fail(`Supplier ${id} not found.`);
    },
  );
  server.registerTool(
    "update_supplier_lead_days",
    {
      description: "Update supplier lead time in days.",
      inputSchema: { supplier_id: z.number().int(), lead_days: z.number().int().min(1) },
    },
    async ({ supplier_id, lead_days }) => {
      await db.update(suppliers).set({ leadDays: lead_days }).where(and(eq(suppliers.tenantId, TENANT_ID), eq(suppliers.id, supplier_id)));
      return reply({ supplier_id, lead_days });
    },
  );

  // 10. tickets (list, get, assign, resolve)
  server.registerTool(
    "list_tickets",
    {
      description: "List customer support tickets filtered by priority, status, or customer id.",
      inputSchema: {
        customer_id: z.number().int().optional(),
        priority: z.enum(["low", "medium", "high", "urgent"]).optional(),
        status: z.enum(["open", "pending", "resolved"]).optional(),
      },
      annotations: { readOnlyHint: true },
    },
    async ({ customer_id, priority, status }) => {
      const conds = [eq(tickets.tenantId, TENANT_ID)];
      if (customer_id !== undefined) conds.push(eq(tickets.customerId, customer_id));
      if (priority !== undefined) conds.push(eq(tickets.priority, priority));
      if (status !== undefined) conds.push(eq(tickets.status, status));
      const rows = await db.select().from(tickets).where(and(...conds));
      return reply({ tickets: rows.map(({ tenantId: _t, ...r }) => r) });
    },
  );
  server.registerTool(
    "get_ticket",
    {
      description: "Get one support ticket by id.",
      inputSchema: { id: z.number().int() },
      annotations: { readOnlyHint: true },
    },
    async ({ id }) => {
      const [r] = await db.select().from(tickets).where(and(eq(tickets.tenantId, TENANT_ID), eq(tickets.id, id)));
      return r ? reply({ id: r.id, customerId: r.customerId, subject: r.subject, priority: r.priority, status: r.status, assignee: r.assignee }) : fail(`Ticket ${id} not found.`);
    },
  );
  server.registerTool(
    "assign_ticket",
    {
      description: "Assign a support ticket to an engineer.",
      inputSchema: { ticket_id: z.number().int(), assignee: z.string().min(1) },
    },
    async ({ ticket_id, assignee }) => {
      await db.update(tickets).set({ assignee }).where(and(eq(tickets.tenantId, TENANT_ID), eq(tickets.id, ticket_id)));
      return reply({ ticket_id, assignee });
    },
  );
  server.registerTool(
    "resolve_ticket",
    {
      description: "Resolve a support ticket.",
      inputSchema: { ticket_id: z.number().int() },
    },
    async ({ ticket_id }) => {
      await db.update(tickets).set({ status: "resolved" }).where(and(eq(tickets.tenantId, TENANT_ID), eq(tickets.id, ticket_id)));
      return reply({ ticket_id, status: "resolved" });
    },
  );

  // 11. incidents (list, get, mitigate)
  server.registerTool(
    "list_incidents",
    {
      description: "List service incidents filtered by service, severity, or status.",
      inputSchema: {
        service: z.string().optional(),
        severity: z.enum(["sev1", "sev2", "sev3"]).optional(),
        status: z.enum(["investigating", "mitigated", "resolved"]).optional(),
      },
      annotations: { readOnlyHint: true },
    },
    async ({ service, severity, status }) => {
      const conds = [eq(incidents.tenantId, TENANT_ID)];
      if (service !== undefined) conds.push(eq(incidents.service, service));
      if (severity !== undefined) conds.push(eq(incidents.severity, severity));
      if (status !== undefined) conds.push(eq(incidents.status, status));
      const rows = await db.select().from(incidents).where(and(...conds));
      return reply({ incidents: rows.map(({ tenantId: _t, ...r }) => r) });
    },
  );
  server.registerTool(
    "get_incident",
    {
      description: "Get one incident by id.",
      inputSchema: { id: z.number().int() },
      annotations: { readOnlyHint: true },
    },
    async ({ id }) => {
      const [r] = await db.select().from(incidents).where(and(eq(incidents.tenantId, TENANT_ID), eq(incidents.id, id)));
      return r ? reply({ id: r.id, service: r.service, severity: r.severity, status: r.status, startedAt: r.startedAt }) : fail(`Incident ${id} not found.`);
    },
  );
  server.registerTool(
    "mitigate_incident",
    {
      description: "Mark an incident as mitigated.",
      inputSchema: { incident_id: z.number().int() },
    },
    async ({ incident_id }) => {
      await db.update(incidents).set({ status: "mitigated" }).where(and(eq(incidents.tenantId, TENANT_ID), eq(incidents.id, incident_id)));
      return reply({ incident_id, status: "mitigated" });
    },
  );

  // 12. deployments (list, get)
  server.registerTool(
    "list_deployments",
    {
      description: "List service deployments across staging and prod.",
      inputSchema: {
        service: z.string().optional(),
        env: z.enum(["staging", "prod"]).optional(),
        status: z.enum(["running", "succeeded", "rolled_back"]).optional(),
      },
      annotations: { readOnlyHint: true },
    },
    async ({ service, env, status }) => {
      const conds = [eq(deployments.tenantId, TENANT_ID)];
      if (service !== undefined) conds.push(eq(deployments.service, service));
      if (env !== undefined) conds.push(eq(deployments.env, env));
      if (status !== undefined) conds.push(eq(deployments.status, status));
      const rows = await db.select().from(deployments).where(and(...conds));
      return reply({ deployments: rows.map(({ tenantId: _t, ...r }) => r) });
    },
  );
  server.registerTool(
    "get_deployment",
    {
      description: "Get one deployment by id.",
      inputSchema: { id: z.number().int() },
      annotations: { readOnlyHint: true },
    },
    async ({ id }) => {
      const [r] = await db.select().from(deployments).where(and(eq(deployments.tenantId, TENANT_ID), eq(deployments.id, id)));
      return r ? reply({ id: r.id, service: r.service, version: r.version, env: r.env, status: r.status }) : fail(`Deployment ${id} not found.`);
    },
  );

  // 13. feature_flags (list, get, set_rollout)
  server.registerTool(
    "list_feature_flags",
    {
      description: "List feature flags filtered by key or environment.",
      inputSchema: { key: z.string().optional(), env: z.enum(["staging", "prod"]).optional() },
      annotations: { readOnlyHint: true },
    },
    async ({ key, env }) => {
      const conds = [eq(featureFlags.tenantId, TENANT_ID)];
      if (key !== undefined) conds.push(eq(featureFlags.key, key));
      if (env !== undefined) conds.push(eq(featureFlags.env, env));
      const rows = await db.select().from(featureFlags).where(and(...conds));
      return reply({ feature_flags: rows.map(({ tenantId: _t, ...r }) => r) });
    },
  );
  server.registerTool(
    "set_feature_flag_rollout",
    {
      description: "Enable or disable a feature flag by id and set its rollout percentage (0 to 100).",
      inputSchema: {
        flag_id: z.number().int(),
        enabled: z.boolean(),
        rollout_pct: z.number().int().min(0).max(100),
      },
    },
    async ({ flag_id, enabled, rollout_pct }) => {
      const [existing] = await db.select().from(featureFlags).where(and(eq(featureFlags.tenantId, TENANT_ID), eq(featureFlags.id, flag_id)));
      if (!existing) return fail(`Feature flag ${flag_id} not found.`);
      await db.update(featureFlags).set({ enabled, rolloutPct: rollout_pct }).where(and(eq(featureFlags.tenantId, TENANT_ID), eq(featureFlags.id, flag_id)));
      return reply({ id: flag_id, key: existing.key, env: existing.env, enabled, rollout_pct });
    },
  );

  // 14. api_keys (list, revoke)
  server.registerTool(
    "list_api_keys",
    {
      description: "List customer API keys (excluding secret hashes).",
      inputSchema: { customer_id: z.number().int().optional(), active: z.boolean().optional() },
      annotations: { readOnlyHint: true },
    },
    async ({ customer_id, active }) => {
      const conds = [eq(apiKeys.tenantId, TENANT_ID)];
      if (customer_id !== undefined) conds.push(eq(apiKeys.customerId, customer_id));
      if (active !== undefined) conds.push(eq(apiKeys.active, active));
      const rows = await db
        .select({ id: apiKeys.id, customerId: apiKeys.customerId, label: apiKeys.label, scope: apiKeys.scope, active: apiKeys.active })
        .from(apiKeys)
        .where(and(...conds));
      return reply({ api_keys: rows });
    },
  );
  server.registerTool(
    "revoke_api_key",
    {
      description: "Deactivate an API key by id.",
      inputSchema: { api_key_id: z.number().int() },
    },
    async ({ api_key_id }) => {
      await db.update(apiKeys).set({ active: false }).where(and(eq(apiKeys.tenantId, TENANT_ID), eq(apiKeys.id, api_key_id)));
      return reply({ api_key_id, active: false });
    },
  );

  // 15. audit_logs (list)
  server.registerTool(
    "list_audit_logs",
    {
      description: "List recent audit log entries.",
      inputSchema: { actor: z.string().optional(), resource: z.string().optional() },
      annotations: { readOnlyHint: true },
    },
    async ({ actor, resource }) => {
      const conds = [eq(auditLogs.tenantId, TENANT_ID)];
      if (actor !== undefined) conds.push(eq(auditLogs.actor, actor));
      if (resource !== undefined) conds.push(eq(auditLogs.resource, resource));
      const rows = await db.select().from(auditLogs).where(and(...conds));
      return reply({ audit_logs: rows.map(({ tenantId: _t, ...r }) => r) });
    },
  );

  return server;
}
