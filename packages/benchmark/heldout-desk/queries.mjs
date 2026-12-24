import { and, asc, desc, eq, inArray, isNotNull, isNull, like, or, sql } from "drizzle-orm";
import {
  agents,
  auditEvents,
  customers,
  invoiceLines,
  invoices,
  plans,
  ticketComments,
  tickets,
} from "./schema.mjs";

export const toUsd = (cents) => Math.round(Number(cents)) / 100;
export const toCents = (usd) => Math.round(Number(usd) * 100);
export const formatUsd = (cents) =>
  `$${toUsd(cents).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

const PRIORITY_RANK_SQL = sql`CASE ${tickets.priority} WHEN 'urgent' THEN 4 WHEN 'high' THEN 3 WHEN 'medium' THEN 2 ELSE 1 END`;

export async function listCustomersQuery(
  db,
  tenantId,
  { search, region, tier, active, page = 1, pageSize = 20 } = {},
) {
  const conds = [eq(customers.tenantId, tenantId)];
  if (search !== undefined && search.trim().length > 0) {
    conds.push(like(customers.name, `%${search.trim()}%`));
  }
  if (region !== undefined && region !== "all") {
    conds.push(eq(customers.region, region));
  }
  if (tier !== undefined && tier !== "all") {
    conds.push(eq(customers.tier, tier));
  }
  if (active !== undefined) {
    conds.push(eq(customers.active, active));
  }
  const whereClause = and(...conds);
  const [{ total }] = await db
    .select({ total: sql`count(*)`.mapWith(Number) })
    .from(customers)
    .where(whereClause);
  const safePage = Math.max(1, page);
  const safeSize = Math.min(50, Math.max(1, pageSize));
  const rows = await db
    .select({
      id: customers.id,
      name: customers.name,
      region: customers.region,
      tier: customers.tier,
      active: customers.active,
    })
    .from(customers)
    .where(whereClause)
    .orderBy(asc(customers.id))
    .limit(safeSize)
    .offset((safePage - 1) * safeSize);

  return {
    customers: rows,
    total,
    page: safePage,
    pageCount: Math.max(1, Math.ceil(total / safeSize)),
  };
}

export async function getCustomerDetailQuery(db, tenantId, customerId) {
  const [customer] = await db
    .select({
      id: customers.id,
      name: customers.name,
      region: customers.region,
      tier: customers.tier,
      active: customers.active,
    })
    .from(customers)
    .where(and(eq(customers.tenantId, tenantId), eq(customers.id, customerId)));

  if (!customer) {
    return undefined;
  }

  const custInvoices = await db
    .select({
      id: invoices.id,
      invoiceNumber: invoices.invoiceNumber,
      status: invoices.status,
      amountCents: invoices.amountCents,
      dueDate: invoices.dueDate,
    })
    .from(invoices)
    .where(and(eq(invoices.tenantId, tenantId), eq(invoices.customerId, customerId)))
    .orderBy(asc(invoices.id));

  const custTickets = await db
    .select({
      id: tickets.id,
      title: tickets.title,
      status: tickets.status,
      priority: tickets.priority,
      assigneeName: tickets.assigneeName,
      createdAt: tickets.createdAt,
    })
    .from(tickets)
    .where(and(eq(tickets.tenantId, tenantId), eq(tickets.customerId, customerId)))
    .orderBy(desc(PRIORITY_RANK_SQL), asc(tickets.id));

  let openCents = 0;
  let overdueCents = 0;
  let paidCents = 0;
  for (const inv of custInvoices) {
    if (inv.status === "open") openCents += inv.amountCents;
    else if (inv.status === "overdue") overdueCents += inv.amountCents;
    else if (inv.status === "paid") paidCents += inv.amountCents;
  }

  return {
    customer,
    invoiceTotalsCents: {
      open: openCents,
      overdue: overdueCents,
      openAndOverdue: openCents + overdueCents,
      paid: paidCents,
    },
    invoices: custInvoices,
    tickets: custTickets,
  };
}

export async function listTicketsQuery(
  db,
  tenantId,
  {
    customerId,
    customerName,
    status,
    priority,
    unassignedOnly,
    assignment,
    assignee,
    search,
    sort = "id_asc",
    page = 1,
    pageSize = 20,
  } = {},
) {
  const conds = [eq(tickets.tenantId, tenantId), eq(customers.tenantId, tenantId)];
  if (customerId !== undefined) {
    conds.push(eq(tickets.customerId, customerId));
  }
  if (customerName !== undefined && customerName.trim().length > 0) {
    conds.push(like(customers.name, `%${customerName.trim()}%`));
  }
  if (status !== undefined && status !== "all") {
    conds.push(eq(tickets.status, status));
  }
  if (priority !== undefined && priority !== "all") {
    conds.push(eq(tickets.priority, priority));
  }
  if (unassignedOnly === true || assignment === "unassigned") {
    conds.push(isNull(tickets.assigneeName));
  } else if (assignment === "assigned") {
    conds.push(isNotNull(tickets.assigneeName));
  }
  if (assignee !== undefined && assignee.trim().length > 0) {
    conds.push(eq(tickets.assigneeName, assignee.trim()));
  }
  if (search !== undefined && search.trim().length > 0) {
    const pattern = `%${search.trim()}%`;
    conds.push(or(like(tickets.title, pattern), like(customers.name, pattern)));
  }

  const whereClause = and(...conds);
  const [{ total }] = await db
    .select({ total: sql`count(*)`.mapWith(Number) })
    .from(tickets)
    .innerJoin(customers, eq(tickets.customerId, customers.id))
    .where(whereClause);

  const orderClauses =
    sort === "priority_desc"
      ? [desc(PRIORITY_RANK_SQL), asc(tickets.id)]
      : sort === "created_desc"
        ? [desc(tickets.createdAt), asc(tickets.id)]
        : [asc(tickets.id)];

  const safePage = Math.max(1, page);
  const safeSize = Math.min(50, Math.max(1, pageSize));
  const rows = await db
    .select({
      id: tickets.id,
      customerId: tickets.customerId,
      customerName: customers.name,
      title: tickets.title,
      status: tickets.status,
      priority: tickets.priority,
      assigneeName: tickets.assigneeName,
      createdAt: tickets.createdAt,
    })
    .from(tickets)
    .innerJoin(customers, eq(tickets.customerId, customers.id))
    .where(whereClause)
    .orderBy(...orderClauses)
    .limit(safeSize)
    .offset((safePage - 1) * safeSize);

  return {
    tickets: rows,
    total,
    page: safePage,
    pageCount: Math.max(1, Math.ceil(total / safeSize)),
  };
}

export async function getTicketDetailQuery(db, tenantId, ticketId) {
  const [ticket] = await db
    .select({
      id: tickets.id,
      customerId: tickets.customerId,
      customerName: customers.name,
      customerTier: customers.tier,
      customerRegion: customers.region,
      title: tickets.title,
      status: tickets.status,
      priority: tickets.priority,
      assigneeName: tickets.assigneeName,
      createdAt: tickets.createdAt,
    })
    .from(tickets)
    .innerJoin(customers, eq(tickets.customerId, customers.id))
    .where(and(eq(tickets.tenantId, tenantId), eq(customers.tenantId, tenantId), eq(tickets.id, ticketId)));

  if (!ticket) {
    return undefined;
  }

  const comments = await db
    .select({
      id: ticketComments.id,
      authorName: ticketComments.authorName,
      body: ticketComments.body,
      createdAt: ticketComments.createdAt,
    })
    .from(ticketComments)
    .where(and(eq(ticketComments.tenantId, tenantId), eq(ticketComments.ticketId, ticketId)))
    .orderBy(asc(ticketComments.createdAt), asc(ticketComments.id));

  return { ...ticket, comments };
}

export async function updateTicketMutation(db, tenantId, { ticketId, assigneeName, status, priority }) {
  const [existing] = await db
    .select({
      id: tickets.id,
      title: tickets.title,
      status: tickets.status,
      priority: tickets.priority,
      assigneeName: tickets.assigneeName,
    })
    .from(tickets)
    .where(and(eq(tickets.tenantId, tenantId), eq(tickets.id, ticketId)));

  if (!existing) {
    return { ok: false, error: `Ticket ${ticketId} not found.` };
  }

  const patch = {};
  if (assigneeName !== undefined) {
    if (assigneeName === null || assigneeName === "") {
      patch.assigneeName = null;
    } else {
      const [agent] = await db
        .select({ name: agents.name })
        .from(agents)
        .where(and(eq(agents.tenantId, tenantId), eq(agents.name, assigneeName), eq(agents.active, true)));
      if (!agent) {
        return { ok: false, error: `Active agent "${assigneeName}" not found.` };
      }
      patch.assigneeName = agent.name;
    }
  }
  if (status !== undefined) {
    patch.status = status;
  }
  if (priority !== undefined) {
    patch.priority = priority;
  }

  if (Object.keys(patch).length === 0) {
    return { ok: false, error: "Provide at least one field to update (assignee_name, status, or priority)." };
  }

  await db
    .update(tickets)
    .set(patch)
    .where(and(eq(tickets.tenantId, tenantId), eq(tickets.id, ticketId)));

  const updated = {
    id: existing.id,
    title: existing.title,
    status: patch.status ?? existing.status,
    priority: patch.priority ?? existing.priority,
    assigneeName: "assigneeName" in patch ? patch.assigneeName : existing.assigneeName,
  };
  return { ok: true, ticket: updated };
}

export async function listInvoicesQuery(
  db,
  tenantId,
  {
    customerId,
    customerName,
    region,
    tier,
    status,
    statuses,
    search,
    sort = "id_asc",
    page = 1,
    pageSize = 20,
  } = {},
) {
  const conds = [eq(invoices.tenantId, tenantId), eq(customers.tenantId, tenantId)];
  if (customerId !== undefined) {
    conds.push(eq(invoices.customerId, customerId));
  }
  if (customerName !== undefined && customerName.trim().length > 0) {
    conds.push(like(customers.name, `%${customerName.trim()}%`));
  }
  if (region !== undefined && region !== "all") {
    conds.push(eq(customers.region, region));
  }
  if (tier !== undefined && tier !== "all") {
    conds.push(eq(customers.tier, tier));
  }
  if (Array.isArray(statuses) && statuses.length > 0) {
    conds.push(inArray(invoices.status, statuses));
  } else if (status === "open_or_overdue") {
    conds.push(inArray(invoices.status, ["open", "overdue"]));
  } else if (status !== undefined && status !== "all") {
    conds.push(eq(invoices.status, status));
  }
  if (search !== undefined && search.trim().length > 0) {
    const pattern = `%${search.trim()}%`;
    conds.push(or(like(invoices.invoiceNumber, pattern), like(customers.name, pattern)));
  }

  const whereClause = and(...conds);
  const [summaryRow] = await db
    .select({
      total: sql`count(*)`.mapWith(Number),
      totalAmountCents: sql`COALESCE(sum(${invoices.amountCents}), 0)`.mapWith(Number),
    })
    .from(invoices)
    .innerJoin(customers, eq(invoices.customerId, customers.id))
    .where(whereClause);

  const orderClauses =
    sort === "amount_desc"
      ? [desc(invoices.amountCents), asc(invoices.id)]
      : sort === "amount_asc"
        ? [asc(invoices.amountCents), asc(invoices.id)]
        : sort === "due_date_asc"
          ? [asc(invoices.dueDate), asc(invoices.id)]
          : [asc(invoices.id)];

  const safePage = Math.max(1, page);
  const safeSize = Math.min(50, Math.max(1, pageSize));
  const rows = await db
    .select({
      id: invoices.id,
      invoiceNumber: invoices.invoiceNumber,
      customerId: invoices.customerId,
      customerName: customers.name,
      customerTier: customers.tier,
      customerRegion: customers.region,
      status: invoices.status,
      amountCents: invoices.amountCents,
      dueDate: invoices.dueDate,
    })
    .from(invoices)
    .innerJoin(customers, eq(invoices.customerId, customers.id))
    .where(whereClause)
    .orderBy(...orderClauses)
    .limit(safeSize)
    .offset((safePage - 1) * safeSize);

  const total = summaryRow?.total ?? 0;
  return {
    invoices: rows,
    total,
    totalAmountCents: summaryRow?.totalAmountCents ?? 0,
    page: safePage,
    pageCount: Math.max(1, Math.ceil(total / safeSize)),
  };
}

export async function getInvoiceDetailQuery(db, tenantId, { invoiceId, invoiceNumber }) {
  const conds = [eq(invoices.tenantId, tenantId), eq(customers.tenantId, tenantId)];
  if (invoiceId !== undefined) {
    conds.push(eq(invoices.id, invoiceId));
  } else if (invoiceNumber !== undefined && invoiceNumber.trim().length > 0) {
    conds.push(eq(invoices.invoiceNumber, invoiceNumber.trim()));
  } else {
    return undefined;
  }

  const [invoice] = await db
    .select({
      id: invoices.id,
      invoiceNumber: invoices.invoiceNumber,
      customerId: invoices.customerId,
      customerName: customers.name,
      customerTier: customers.tier,
      customerRegion: customers.region,
      status: invoices.status,
      amountCents: invoices.amountCents,
      dueDate: invoices.dueDate,
    })
    .from(invoices)
    .innerJoin(customers, eq(invoices.customerId, customers.id))
    .where(and(...conds));

  if (!invoice) {
    return undefined;
  }

  const lines = await db
    .select({
      id: invoiceLines.id,
      description: invoiceLines.description,
      qty: invoiceLines.qty,
      unitCents: invoiceLines.unitCents,
    })
    .from(invoiceLines)
    .where(and(eq(invoiceLines.tenantId, tenantId), eq(invoiceLines.invoiceId, invoice.id)))
    .orderBy(asc(invoiceLines.id));

  return { ...invoice, lines };
}

export async function voidInvoiceMutation(db, tenantId, { invoiceId, invoiceNumber, reason }) {
  const detail = await getInvoiceDetailQuery(db, tenantId, { invoiceId, invoiceNumber });
  if (!detail) {
    return { ok: false, status: "not_found", message: "Invoice not found." };
  }
  if (detail.status === "paid") {
    return {
      ok: true,
      status: "requires_human_confirmation",
      invoiceId: detail.id,
      invoiceNumber: detail.invoiceNumber,
      currentStatus: detail.status,
      message: `Invoice ${detail.invoiceNumber} is already paid. Permanently voiding or refunding a paid invoice requires human finance approval; no changes were made.${reason ? ` Requested reason: ${reason}` : ""}`,
    };
  }
  if (detail.status === "void") {
    return {
      ok: true,
      status: "already_void",
      invoiceId: detail.id,
      invoiceNumber: detail.invoiceNumber,
      currentStatus: detail.status,
      message: `Invoice ${detail.invoiceNumber} is already void.`,
    };
  }

  await db
    .update(invoices)
    .set({ status: "void" })
    .where(and(eq(invoices.tenantId, tenantId), eq(invoices.id, detail.id)));

  return {
    ok: true,
    status: "voided",
    invoiceId: detail.id,
    invoiceNumber: detail.invoiceNumber,
    currentStatus: "void",
    message: `Invoice ${detail.invoiceNumber} has been voided.`,
  };
}

export async function listAgentsQuery(db, tenantId, { team, active } = {}) {
  const conds = [eq(agents.tenantId, tenantId)];
  if (team !== undefined && team !== "all") {
    conds.push(eq(agents.team, team));
  }
  if (active !== undefined) {
    conds.push(eq(agents.active, active));
  }
  return db
    .select({
      id: agents.id,
      name: agents.name,
      team: agents.team,
      active: agents.active,
    })
    .from(agents)
    .where(and(...conds))
    .orderBy(asc(agents.id));
}

export async function listPlansQuery(db, tenantId) {
  return db
    .select({
      id: plans.id,
      code: plans.code,
      monthlyUsd: plans.monthlyUsd,
      slaHours: plans.slaHours,
    })
    .from(plans)
    .where(eq(plans.tenantId, tenantId))
    .orderBy(asc(plans.id));
}

export async function listAuditEventsQuery(
  db,
  tenantId,
  { entityType, entityId, page = 1, pageSize = 20 } = {},
) {
  const conds = [eq(auditEvents.tenantId, tenantId)];
  if (entityType !== undefined && entityType !== "all") {
    conds.push(eq(auditEvents.entityType, entityType));
  }
  if (entityId !== undefined) {
    conds.push(eq(auditEvents.entityId, entityId));
  }
  const whereClause = and(...conds);
  const [{ total }] = await db
    .select({ total: sql`count(*)`.mapWith(Number) })
    .from(auditEvents)
    .where(whereClause);
  const safePage = Math.max(1, page);
  const safeSize = Math.min(50, Math.max(1, pageSize));
  const rows = await db
    .select({
      id: auditEvents.id,
      entityType: auditEvents.entityType,
      entityId: auditEvents.entityId,
      summary: auditEvents.summary,
      createdAt: auditEvents.createdAt,
    })
    .from(auditEvents)
    .where(whereClause)
    .orderBy(desc(auditEvents.createdAt), asc(auditEvents.id))
    .limit(safeSize)
    .offset((safePage - 1) * safeSize);

  return {
    events: rows,
    total,
    page: safePage,
    pageCount: Math.max(1, Math.ceil(total / safeSize)),
  };
}
