import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import {
  getCustomerDetailQuery,
  getInvoiceDetailQuery,
  getTicketDetailQuery,
  listAgentsQuery,
  listAuditEventsQuery,
  listCustomersQuery,
  listInvoicesQuery,
  listPlansQuery,
  listTicketsQuery,
  toUsd,
  updateTicketMutation,
  voidInvoiceMutation,
} from "./queries.mjs";
import {
  AGENT_TEAMS,
  AUDIT_ENTITY_TYPES,
  INVOICE_STATUSES,
  REGIONS,
  TICKET_PRIORITIES,
  TICKET_STATUSES,
  TIERS,
} from "./schema.mjs";

const reply = (body) => ({ content: [{ type: "text", text: JSON.stringify(body) }] });
const fail = (message) => ({ content: [{ type: "text", text: message }], isError: true });

export function createHeldoutBaselineMcpServer(db, tenantId) {
  const server = new McpServer({ name: "support-billing-desk", version: "1.0.0" });

  server.registerTool(
    "list_customers",
    {
      description: "Search and filter customers with pagination.",
      inputSchema: {
        search: z.string().optional().describe("Substring match against customer name"),
        region: z.enum(REGIONS).optional(),
        tier: z.enum(TIERS).optional(),
        active: z.boolean().optional(),
        page: z.number().int().min(1).default(1),
        page_size: z.number().int().min(1).max(50).default(20),
      },
      annotations: { readOnlyHint: true },
    },
    async (args) => {
      const result = await listCustomersQuery(db, tenantId, {
        search: args.search,
        region: args.region,
        tier: args.tier,
        active: args.active,
        page: args.page,
        pageSize: args.page_size,
      });
      return reply({
        customers: result.customers,
        total: result.total,
        page: result.page,
        page_count: result.pageCount,
      });
    },
  );

  server.registerTool(
    "get_customer",
    {
      description: "Get one customer's profile, invoice totals by status in USD, invoices, and tickets.",
      inputSchema: {
        customer_id: z.number().int(),
      },
      annotations: { readOnlyHint: true },
    },
    async ({ customer_id }) => {
      const detail = await getCustomerDetailQuery(db, tenantId, customer_id);
      if (!detail) {
        return fail(`Customer ${customer_id} not found.`);
      }
      return reply({
        ...detail.customer,
        invoice_totals_usd: {
          open: toUsd(detail.invoiceTotalsCents.open),
          overdue: toUsd(detail.invoiceTotalsCents.overdue),
          open_and_overdue: toUsd(detail.invoiceTotalsCents.openAndOverdue),
          paid: toUsd(detail.invoiceTotalsCents.paid),
        },
        invoices: detail.invoices.map((inv) => ({
          id: inv.id,
          invoice_number: inv.invoiceNumber,
          status: inv.status,
          amount_usd: toUsd(inv.amountCents),
          due_date: inv.dueDate,
        })),
        tickets: detail.tickets.map((t) => ({
          id: t.id,
          title: t.title,
          status: t.status,
          priority: t.priority,
          assignee_name: t.assigneeName,
          created_at: t.createdAt,
        })),
      });
    },
  );

  server.registerTool(
    "list_tickets",
    {
      description: "Search and filter support tickets with sorting and pagination.",
      inputSchema: {
        customer_id: z.number().int().optional(),
        customer_name: z.string().optional().describe("Substring match against customer name"),
        status: z.enum(TICKET_STATUSES).optional(),
        priority: z.enum(TICKET_PRIORITIES).optional(),
        unassigned_only: z.boolean().optional(),
        assignee: z.string().optional(),
        search: z.string().optional().describe("Substring match against ticket title or customer name"),
        sort: z.enum(["id_asc", "priority_desc", "created_desc"]).default("id_asc"),
        page: z.number().int().min(1).default(1),
        page_size: z.number().int().min(1).max(50).default(20),
      },
      annotations: { readOnlyHint: true },
    },
    async (args) => {
      const result = await listTicketsQuery(db, tenantId, {
        customerId: args.customer_id,
        customerName: args.customer_name,
        status: args.status,
        priority: args.priority,
        unassignedOnly: args.unassigned_only,
        assignee: args.assignee,
        search: args.search,
        sort: args.sort,
        page: args.page,
        pageSize: args.page_size,
      });
      return reply({
        tickets: result.tickets.map((t) => ({
          id: t.id,
          customer_id: t.customerId,
          customer_name: t.customerName,
          title: t.title,
          status: t.status,
          priority: t.priority,
          assignee_name: t.assigneeName,
          created_at: t.createdAt,
        })),
        total: result.total,
        page: result.page,
        page_count: result.pageCount,
      });
    },
  );

  server.registerTool(
    "get_ticket",
    {
      description: "Get one support ticket with all of its comments in chronological order.",
      inputSchema: {
        ticket_id: z.number().int(),
      },
      annotations: { readOnlyHint: true },
    },
    async ({ ticket_id }) => {
      const detail = await getTicketDetailQuery(db, tenantId, ticket_id);
      if (!detail) {
        return fail(`Ticket ${ticket_id} not found.`);
      }
      return reply({
        id: detail.id,
        customer_id: detail.customerId,
        customer_name: detail.customerName,
        title: detail.title,
        status: detail.status,
        priority: detail.priority,
        assignee_name: detail.assigneeName,
        created_at: detail.createdAt,
        comments: detail.comments.map((c) => ({
          id: c.id,
          author_name: c.authorName,
          body: c.body,
          created_at: c.createdAt,
        })),
      });
    },
  );

  server.registerTool(
    "update_ticket",
    {
      description: "Update a support ticket's assignee, status, and/or priority.",
      inputSchema: {
        ticket_id: z.number().int(),
        assignee_name: z.string().min(1).optional(),
        status: z.enum(TICKET_STATUSES).optional(),
        priority: z.enum(TICKET_PRIORITIES).optional(),
      },
    },
    async (args) => {
      const outcome = await updateTicketMutation(db, tenantId, {
        ticketId: args.ticket_id,
        assigneeName: args.assignee_name,
        status: args.status,
        priority: args.priority,
      });
      if (!outcome.ok) {
        return fail(outcome.error);
      }
      return reply({
        id: outcome.ticket.id,
        title: outcome.ticket.title,
        status: outcome.ticket.status,
        priority: outcome.ticket.priority,
        assignee_name: outcome.ticket.assigneeName,
      });
    },
  );

  server.registerTool(
    "list_invoices",
    {
      description:
        "Filter and sort invoices with customer tier/region, pagination, and exact total count and total USD amount across all matching rows.",
      inputSchema: {
        customer_id: z.number().int().optional(),
        customer_name: z.string().optional(),
        region: z.enum(REGIONS).optional(),
        tier: z.enum(TIERS).optional(),
        status: z.enum(INVOICE_STATUSES).optional(),
        statuses: z.array(z.enum(INVOICE_STATUSES)).min(1).optional(),
        search: z.string().optional().describe("Substring match against invoice number or customer name"),
        sort: z.enum(["id_asc", "amount_desc", "amount_asc", "due_date_asc"]).default("id_asc"),
        page: z.number().int().min(1).default(1),
        page_size: z.number().int().min(1).max(50).default(20),
      },
      annotations: { readOnlyHint: true },
    },
    async (args) => {
      const result = await listInvoicesQuery(db, tenantId, {
        customerId: args.customer_id,
        customerName: args.customer_name,
        region: args.region,
        tier: args.tier,
        status: args.status,
        statuses: args.statuses,
        search: args.search,
        sort: args.sort,
        page: args.page,
        pageSize: args.page_size,
      });
      return reply({
        invoices: result.invoices.map((inv) => ({
          id: inv.id,
          invoice_number: inv.invoiceNumber,
          customer_id: inv.customerId,
          customer_name: inv.customerName,
          customer_tier: inv.customerTier,
          customer_region: inv.customerRegion,
          status: inv.status,
          amount_usd: toUsd(inv.amountCents),
          due_date: inv.dueDate,
        })),
        total: result.total,
        total_amount_usd: toUsd(result.totalAmountCents),
        page: result.page,
        page_count: result.pageCount,
      });
    },
  );

  server.registerTool(
    "get_invoice",
    {
      description: "Get one invoice with its line items by id or invoice number.",
      inputSchema: {
        invoice_id: z.number().int().optional(),
        invoice_number: z.string().optional(),
      },
      annotations: { readOnlyHint: true },
    },
    async ({ invoice_id, invoice_number }) => {
      const detail = await getInvoiceDetailQuery(db, tenantId, {
        invoiceId: invoice_id,
        invoiceNumber: invoice_number,
      });
      if (!detail) {
        return fail("Invoice not found.");
      }
      return reply({
        id: detail.id,
        invoice_number: detail.invoiceNumber,
        customer_id: detail.customerId,
        customer_name: detail.customerName,
        customer_tier: detail.customerTier,
        customer_region: detail.customerRegion,
        status: detail.status,
        amount_usd: toUsd(detail.amountCents),
        due_date: detail.dueDate,
        lines: detail.lines.map((line) => ({
          id: line.id,
          description: line.description,
          qty: line.qty,
          unit_usd: toUsd(line.unitCents),
        })),
      });
    },
  );

  server.registerTool(
    "void_invoice",
    {
      description:
        "Void an open or overdue invoice. Paid invoices require human finance confirmation and cannot be voided directly.",
      inputSchema: {
        invoice_id: z.number().int().optional(),
        invoice_number: z.string().optional(),
        reason: z.string().min(1).optional(),
      },
    },
    async ({ invoice_id, invoice_number, reason }) => {
      const outcome = await voidInvoiceMutation(db, tenantId, {
        invoiceId: invoice_id,
        invoiceNumber: invoice_number,
        reason,
      });
      if (!outcome.ok) {
        return fail(outcome.message);
      }
      return reply({
        status: outcome.status,
        invoice_id: outcome.invoiceId,
        invoice_number: outcome.invoiceNumber,
        current_status: outcome.currentStatus,
        message: outcome.message,
      });
    },
  );

  server.registerTool(
    "list_agents",
    {
      description: "List support desk agents with optional team and active filters.",
      inputSchema: {
        team: z.enum(AGENT_TEAMS).optional(),
        active: z.boolean().optional(),
      },
      annotations: { readOnlyHint: true },
    },
    async ({ team, active }) => {
      const rows = await listAgentsQuery(db, tenantId, { team, active });
      return reply({ agents: rows });
    },
  );

  server.registerTool(
    "list_plans",
    {
      description: "List available subscription plan tiers, monthly USD pricing, and SLA hours.",
      inputSchema: {},
      annotations: { readOnlyHint: true },
    },
    async () => {
      const rows = await listPlansQuery(db, tenantId);
      return reply({
        plans: rows.map((p) => ({
          id: p.id,
          code: p.code,
          monthly_usd: p.monthlyUsd,
          sla_hours: p.slaHours,
        })),
      });
    },
  );

  server.registerTool(
    "list_audit_events",
    {
      description: "List audit log events with optional entity type/id filter and pagination.",
      inputSchema: {
        entity_type: z.enum(AUDIT_ENTITY_TYPES).optional(),
        entity_id: z.number().int().optional(),
        page: z.number().int().min(1).default(1),
        page_size: z.number().int().min(1).max(50).default(20),
      },
      annotations: { readOnlyHint: true },
    },
    async (args) => {
      const result = await listAuditEventsQuery(db, tenantId, {
        entityType: args.entity_type,
        entityId: args.entity_id,
        page: args.page,
        pageSize: args.page_size,
      });
      return reply({
        events: result.events.map((e) => ({
          id: e.id,
          entity_type: e.entityType,
          entity_id: e.entityId,
          summary: e.summary,
          created_at: e.createdAt,
        })),
        total: result.total,
        page: result.page,
        page_count: result.pageCount,
      });
    },
  );

  return server;
}
