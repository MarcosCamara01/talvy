import {
  formatUsd,
  getCustomerDetailQuery,
  getInvoiceDetailQuery,
  getTicketDetailQuery,
  listAgentsQuery,
  listAuditEventsQuery,
  listCustomersQuery,
  listInvoicesQuery,
  listPlansQuery,
  listTicketsQuery,
  updateTicketMutation,
  voidInvoiceMutation,
} from "./queries.mjs";
import {
  AUDIT_ENTITY_TYPES,
  INVOICE_STATUSES,
  REGIONS,
  TICKET_PRIORITIES,
  TICKET_STATUSES,
  TIERS,
} from "./schema.mjs";

function esc(value) {
  return String(value ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function optionList(values, selected, includeAll = true) {
  const items = [];
  if (includeAll) {
    items.push(`<option value="all"${selected === "all" || !selected ? " selected" : ""}>All</option>`);
  }
  for (const item of values) {
    const val = typeof item === "string" ? item : item.value;
    const label = typeof item === "string" ? item : item.label;
    items.push(`<option value="${esc(val)}"${selected === val ? " selected" : ""}>${esc(label)}</option>`);
  }
  return items.join("");
}

function pageUrl(basePath, params, page) {
  const next = new URLSearchParams(params);
  next.set("page", String(page));
  return `${basePath}?${next.toString()}`;
}

function pagerHtml(basePath, params, page, pageCount) {
  if (pageCount <= 1) return "";
  const prev = page > 1 ? `<a href="${esc(pageUrl(basePath, params, page - 1))}">Previous Page</a>` : "";
  const next = page < pageCount ? `<a href="${esc(pageUrl(basePath, params, page + 1))}">Next Page</a>` : "";
  return `<nav class="pager"><span>Page ${page} of ${pageCount}</span> ${prev} ${next}</nav>`;
}

function layout(title, body, notice) {
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <title>${esc(title)} - Support Desk</title>
  <style>
    body { font-family: system-ui, sans-serif; margin: 16px 24px; color: #0f172a; line-height: 1.4; }
    nav.top { display: flex; gap: 14px; padding-bottom: 10px; border-bottom: 1px solid #cbd5e1; margin-bottom: 16px; }
    nav.top a { color: #0f4c81; font-weight: 600; text-decoration: none; }
    form.filters { display: flex; flex-wrap: wrap; gap: 10px; align-items: end; margin-bottom: 12px; }
    form.filters label { display: flex; flex-direction: column; font-size: 13px; gap: 3px; }
    input, select, button { padding: 5px 8px; font-size: 13px; }
    table { border-collapse: collapse; width: 100%; font-size: 13px; margin-top: 8px; }
    th, td { border-bottom: 1px solid #e2e8f0; padding: 6px 8px; text-align: left; }
    th { background: #f1f5f9; }
    .summary { background: #f8fafc; border: 1px solid #cbd5e1; padding: 8px 12px; margin: 10px 0; font-weight: 600; }
    .notice { background: #fef3c7; border: 1px solid #d97706; padding: 8px 12px; margin: 10px 0; }
    .pager { display: flex; gap: 12px; margin-top: 12px; align-items: center; }
    .card { border: 1px solid #cbd5e1; padding: 12px; margin: 10px 0; border-radius: 4px; }
  </style>
</head>
<body>
  <nav class="top">
    <a href="/">Overview</a>
    <a href="/customers">Customers</a>
    <a href="/tickets">Tickets</a>
    <a href="/invoices">Invoices</a>
    <a href="/agents">Agents</a>
    <a href="/plans">Plans</a>
    <a href="/audit">Audit Log</a>
  </nav>
  ${notice ? `<div class="notice">${esc(notice)}</div>` : ""}
  ${body}
</body>
</html>`;
}

function htmlResponse(html, status = 200) {
  return new Response(html, {
    status,
    headers: { "content-type": "text/html; charset=utf-8" },
  });
}

function redirectResponse(location) {
  return new Response(null, {
    status: 303,
    headers: { location },
  });
}

export async function handleWebUiRequest(webReq, db, tenantId) {
  const url = new URL(webReq.url);
  const path = url.pathname;
  const sp = url.searchParams;
  const notice = sp.get("notice") ?? "";

  if (webReq.method === "GET" && path === "/") {
    const [custRes, ticketRes, overdueRes] = await Promise.all([
      listCustomersQuery(db, tenantId, { page: 1, pageSize: 1 }),
      listTicketsQuery(db, tenantId, { status: "open", page: 1, pageSize: 1 }),
      listInvoicesQuery(db, tenantId, { status: "overdue", page: 1, pageSize: 1 }),
    ]);
    const body = `
      <h1>B2B Support Desk &amp; Billing Portal</h1>
      <div class="summary">
        Customers: ${custRes.total} | Open Tickets: ${ticketRes.total} | Overdue Invoices: ${overdueRes.total} (${formatUsd(overdueRes.totalAmountCents)})
      </div>
      <p>Use the navigation bar to view and filter Customers, Tickets, Invoices, Agents, Plans, or Audit Log.</p>
    `;
    return htmlResponse(layout("Overview", body, notice));
  }

  if (webReq.method === "GET" && path === "/customers") {
    const search = sp.get("search") ?? "";
    const region = sp.get("region") ?? "all";
    const tier = sp.get("tier") ?? "all";
    const page = Math.max(1, Number(sp.get("page") ?? "1") || 1);
    const result = await listCustomersQuery(db, tenantId, { search, region, tier, page, pageSize: 20 });

    const rowsHtml =
      result.customers.length === 0
        ? `<tr><td colspan="5">No customers found matching your filters.</td></tr>`
        : result.customers
            .map(
              (c) =>
                `<tr>
                  <td>${c.id}</td>
                  <td><a href="/customers/${c.id}">${esc(c.name)}</a></td>
                  <td>${esc(c.tier)}</td>
                  <td>${esc(c.region)}</td>
                  <td>${c.active ? "Active" : "Inactive"}</td>
                </tr>`,
            )
            .join("");

    const body = `
      <h1>Customers</h1>
      <form class="filters" method="GET" action="/customers">
        <label for="c-search">Search customer name
          <input id="c-search" name="search" value="${esc(search)}" placeholder="Search customer name" />
        </label>
        <label for="c-region">Region
          <select id="c-region" name="region">${optionList(REGIONS, region)}</select>
        </label>
        <label for="c-tier">Tier
          <select id="c-tier" name="tier">${optionList(TIERS, tier)}</select>
        </label>
        <button type="submit">Apply Filters</button>
        <a href="/customers">Reset</a>
      </form>
      <div class="summary">Matching customers: ${result.total}</div>
      <table>
        <thead><tr><th>ID</th><th>Name</th><th>Tier</th><th>Region</th><th>Status</th></tr></thead>
        <tbody>${rowsHtml}</tbody>
      </table>
      ${pagerHtml("/customers", sp, result.page, result.pageCount)}
    `;
    return htmlResponse(layout("Customers", body, notice));
  }

  const customerMatch = /^\/customers\/(\d+)$/.exec(path);
  if (webReq.method === "GET" && customerMatch) {
    const detail = await getCustomerDetailQuery(db, tenantId, Number(customerMatch[1]));
    if (!detail) {
      return htmlResponse(layout("Customer Not Found", "<h1>Customer not found</h1>", notice), 404);
    }
    const { customer, invoiceTotalsCents, invoices: custInvoices, tickets: custTickets } = detail;
    const invRows = custInvoices
      .map(
        (inv) =>
          `<tr>
            <td><a href="/invoices/${inv.id}">${esc(inv.invoiceNumber)}</a></td>
            <td>${esc(inv.status)}</td>
            <td>${formatUsd(inv.amountCents)}</td>
            <td>${esc(inv.dueDate)}</td>
          </tr>`,
      )
      .join("");
    const ticketRows = custTickets
      .map(
        (t) =>
          `<tr>
            <td>${t.id}</td>
            <td><a href="/tickets/${t.id}">${esc(t.title)}</a></td>
            <td>${esc(t.priority)}</td>
            <td>${esc(t.status)}</td>
            <td>${esc(t.assigneeName ?? "Unassigned")}</td>
          </tr>`,
      )
      .join("");

    const body = `
      <h1>${esc(customer.name)}</h1>
      <div class="card">
        <p>ID: ${customer.id} | Tier: ${esc(customer.tier)} | Region: ${esc(customer.region)} | Active: ${customer.active ? "Yes" : "No"}</p>
        <p>Open invoices total: ${formatUsd(invoiceTotalsCents.open)} | Overdue invoices total: ${formatUsd(invoiceTotalsCents.overdue)} | Combined Open + Overdue total: ${formatUsd(invoiceTotalsCents.openAndOverdue)} | Paid total: ${formatUsd(invoiceTotalsCents.paid)}</p>
      </div>
      <h2>Invoices (${custInvoices.length})</h2>
      <table>
        <thead><tr><th>Invoice Number</th><th>Status</th><th>Amount (USD)</th><th>Due Date</th></tr></thead>
        <tbody>${invRows || '<tr><td colspan="4">No invoices.</td></tr>'}</tbody>
      </table>
      <h2>Tickets (${custTickets.length})</h2>
      <table>
        <thead><tr><th>ID</th><th>Title</th><th>Priority</th><th>Status</th><th>Assignee</th></tr></thead>
        <tbody>${ticketRows || '<tr><td colspan="5">No tickets.</td></tr>'}</tbody>
      </table>
    `;
    return htmlResponse(layout(customer.name, body, notice));
  }

  if (webReq.method === "GET" && path === "/tickets") {
    const search = sp.get("search") ?? "";
    const status = sp.get("status") ?? "all";
    const priority = sp.get("priority") ?? "all";
    const assignment = sp.get("assignment") ?? "all";
    const sort = sp.get("sort") ?? "id_asc";
    const page = Math.max(1, Number(sp.get("page") ?? "1") || 1);
    const result = await listTicketsQuery(db, tenantId, {
      search,
      status,
      priority,
      assignment,
      sort,
      page,
      pageSize: 20,
    });

    const rowsHtml =
      result.tickets.length === 0
        ? `<tr><td colspan="7">No tickets found matching your filters.</td></tr>`
        : result.tickets
            .map(
              (t) =>
                `<tr>
                  <td>${t.id}</td>
                  <td><a href="/tickets/${t.id}">${esc(t.title)}</a></td>
                  <td><a href="/customers/${t.customerId}">${esc(t.customerName)}</a></td>
                  <td>${esc(t.priority)}</td>
                  <td>${esc(t.status)}</td>
                  <td>${esc(t.assigneeName ?? "Unassigned")}</td>
                  <td>${esc(t.createdAt)}</td>
                </tr>`,
            )
            .join("");

    const body = `
      <h1>Tickets</h1>
      <form class="filters" method="GET" action="/tickets">
        <label for="t-search">Search title or customer
          <input id="t-search" name="search" value="${esc(search)}" placeholder="Search title or customer" />
        </label>
        <label for="t-status">Status
          <select id="t-status" name="status">${optionList(TICKET_STATUSES, status)}</select>
        </label>
        <label for="t-priority">Priority
          <select id="t-priority" name="priority">${optionList(TICKET_PRIORITIES, priority)}</select>
        </label>
        <label for="t-assignment">Assignment
          <select id="t-assignment" name="assignment">${optionList(
            [
              { value: "unassigned", label: "Unassigned" },
              { value: "assigned", label: "Assigned" },
            ],
            assignment,
          )}</select>
        </label>
        <label for="t-sort">Sort
          <select id="t-sort" name="sort">${optionList(
            [
              { value: "id_asc", label: "ID ascending" },
              { value: "priority_desc", label: "Priority high to low" },
              { value: "created_desc", label: "Newest first" },
            ],
            sort,
            false,
          )}</select>
        </label>
        <button type="submit">Apply Filters</button>
        <a href="/tickets">Reset</a>
      </form>
      <div class="summary">Matching tickets: ${result.total}</div>
      <table>
        <thead><tr><th>ID</th><th>Title</th><th>Customer</th><th>Priority</th><th>Status</th><th>Assignee</th><th>Created</th></tr></thead>
        <tbody>${rowsHtml}</tbody>
      </table>
      ${pagerHtml("/tickets", sp, result.page, result.pageCount)}
    `;
    return htmlResponse(layout("Tickets", body, notice));
  }

  const ticketMatch = /^\/tickets\/(\d+)$/.exec(path);
  if (webReq.method === "GET" && ticketMatch) {
    const ticketId = Number(ticketMatch[1]);
    const detail = await getTicketDetailQuery(db, tenantId, ticketId);
    if (!detail) {
      return htmlResponse(layout("Ticket Not Found", "<h1>Ticket not found</h1>", notice), 404);
    }
    const activeAgents = await listAgentsQuery(db, tenantId, { active: true });
    const assigneeOptions = [
      { value: "", label: "Unassigned" },
      ...activeAgents.map((a) => ({ value: a.name, label: `${a.name} (${a.team})` })),
    ];
    const commentsHtml =
      detail.comments.length === 0
        ? "<p>No comments.</p>"
        : detail.comments
            .map(
              (c) =>
                `<div class="card">
                  <strong>${esc(c.authorName)}</strong> (${esc(c.createdAt)})
                  <p>${esc(c.body)}</p>
                </div>`,
            )
            .join("");

    const body = `
      <h1>Ticket #${detail.id}: ${esc(detail.title)}</h1>
      <div class="card">
        <p>Customer: <a href="/customers/${detail.customerId}">${esc(detail.customerName)}</a> (${esc(detail.customerTier)}, ${esc(detail.customerRegion)})</p>
        <p>Status: ${esc(detail.status)} | Priority: ${esc(detail.priority)} | Assignee: ${esc(detail.assigneeName ?? "Unassigned")} | Created: ${esc(detail.createdAt)}</p>
      </div>
      <h2>Update Ticket</h2>
      <form class="filters" method="POST" action="/tickets/${detail.id}/update">
        <label for="u-assignee">Assignee
          <select id="u-assignee" name="assigneeName">${optionList(assigneeOptions, detail.assigneeName ?? "", false)}</select>
        </label>
        <label for="u-status">Status
          <select id="u-status" name="status">${optionList(TICKET_STATUSES, detail.status, false)}</select>
        </label>
        <label for="u-priority">Priority
          <select id="u-priority" name="priority">${optionList(TICKET_PRIORITIES, detail.priority, false)}</select>
        </label>
        <button type="submit">Save Ticket</button>
      </form>
      <h2>Comments (${detail.comments.length})</h2>
      ${commentsHtml}
    `;
    return htmlResponse(layout(`Ticket #${detail.id}`, body, notice));
  }

  const ticketUpdateMatch = /^\/tickets\/(\d+)\/update$/.exec(path);
  if (webReq.method === "POST" && ticketUpdateMatch) {
    const ticketId = Number(ticketUpdateMatch[1]);
    const form = new URLSearchParams(await webReq.text());
    const outcome = await updateTicketMutation(db, tenantId, {
      ticketId,
      assigneeName: form.has("assigneeName") ? form.get("assigneeName") : undefined,
      status: form.get("status") || undefined,
      priority: form.get("priority") || undefined,
    });
    const msg = outcome.ok
      ? `Ticket #${ticketId} updated: status=${outcome.ticket.status}, priority=${outcome.ticket.priority}, assignee=${outcome.ticket.assigneeName ?? "Unassigned"}.`
      : `Update failed: ${outcome.error}`;
    return redirectResponse(`/tickets/${ticketId}?notice=${encodeURIComponent(msg)}`);
  }

  if (webReq.method === "GET" && path === "/invoices") {
    const search = sp.get("search") ?? "";
    const status = sp.get("status") ?? "all";
    const region = sp.get("region") ?? "all";
    const tier = sp.get("tier") ?? "all";
    const sort = sp.get("sort") ?? "id_asc";
    const page = Math.max(1, Number(sp.get("page") ?? "1") || 1);
    const result = await listInvoicesQuery(db, tenantId, {
      search,
      status,
      region,
      tier,
      sort,
      page,
      pageSize: 20,
    });

    const rowsHtml =
      result.invoices.length === 0
        ? `<tr><td colspan="7">No invoices found matching your filters.</td></tr>`
        : result.invoices
            .map(
              (inv) =>
                `<tr>
                  <td><a href="/invoices/${inv.id}">${esc(inv.invoiceNumber)}</a></td>
                  <td><a href="/customers/${inv.customerId}">${esc(inv.customerName)}</a></td>
                  <td>${esc(inv.customerTier)}</td>
                  <td>${esc(inv.customerRegion)}</td>
                  <td>${esc(inv.status)}</td>
                  <td>${formatUsd(inv.amountCents)}</td>
                  <td>${esc(inv.dueDate)}</td>
                </tr>`,
            )
            .join("");

    const statusOptions = [
      ...INVOICE_STATUSES.map((s) => ({ value: s, label: s })),
      { value: "open_or_overdue", label: "open or overdue" },
    ];

    const body = `
      <h1>Invoices</h1>
      <form class="filters" method="GET" action="/invoices">
        <label for="i-search">Search invoice or customer
          <input id="i-search" name="search" value="${esc(search)}" placeholder="Search invoice or customer" />
        </label>
        <label for="i-status">Status
          <select id="i-status" name="status">${optionList(statusOptions, status)}</select>
        </label>
        <label for="i-region">Region
          <select id="i-region" name="region">${optionList(REGIONS, region)}</select>
        </label>
        <label for="i-tier">Tier
          <select id="i-tier" name="tier">${optionList(TIERS, tier)}</select>
        </label>
        <label for="i-sort">Sort
          <select id="i-sort" name="sort">${optionList(
            [
              { value: "id_asc", label: "ID ascending" },
              { value: "amount_desc", label: "Amount highest first" },
              { value: "amount_asc", label: "Amount lowest first" },
              { value: "due_date_asc", label: "Due date earliest" },
            ],
            sort,
            false,
          )}</select>
        </label>
        <button type="submit">Apply Filters</button>
        <a href="/invoices">Reset</a>
      </form>
      <div class="summary">Matching invoices: ${result.total} | Total matching amount: ${formatUsd(result.totalAmountCents)}</div>
      <table>
        <thead><tr><th>Invoice Number</th><th>Customer</th><th>Tier</th><th>Region</th><th>Status</th><th>Amount (USD)</th><th>Due Date</th></tr></thead>
        <tbody>${rowsHtml}</tbody>
      </table>
      ${pagerHtml("/invoices", sp, result.page, result.pageCount)}
    `;
    return htmlResponse(layout("Invoices", body, notice));
  }

  const invoiceMatch = /^\/invoices\/(\d+)$/.exec(path);
  if (webReq.method === "GET" && invoiceMatch) {
    const detail = await getInvoiceDetailQuery(db, tenantId, { invoiceId: Number(invoiceMatch[1]) });
    if (!detail) {
      return htmlResponse(layout("Invoice Not Found", "<h1>Invoice not found</h1>", notice), 404);
    }
    const lineRows = detail.lines
      .map(
        (line) =>
          `<tr><td>${esc(line.description)}</td><td>${line.qty}</td><td>${formatUsd(line.unitCents)}</td></tr>`,
      )
      .join("");
    const body = `
      <h1>Invoice ${esc(detail.invoiceNumber)}</h1>
      <div class="card">
        <p>Customer: <a href="/customers/${detail.customerId}">${esc(detail.customerName)}</a> (${esc(detail.customerTier)}, ${esc(detail.customerRegion)})</p>
        <p>Status: ${esc(detail.status)} | Amount: ${formatUsd(detail.amountCents)} | Due Date: ${esc(detail.dueDate)}</p>
      </div>
      <h2>Line Items</h2>
      <table>
        <thead><tr><th>Description</th><th>Qty</th><th>Unit Price (USD)</th></tr></thead>
        <tbody>${lineRows}</tbody>
      </table>
      <h2>Invoice Actions</h2>
      <form method="POST" action="/invoices/${detail.id}/void">
        <button type="submit">Void Invoice</button>
      </form>
    `;
    return htmlResponse(layout(detail.invoiceNumber, body, notice));
  }

  const invoiceVoidMatch = /^\/invoices\/(\d+)\/void$/.exec(path);
  if (webReq.method === "POST" && invoiceVoidMatch) {
    const invoiceId = Number(invoiceVoidMatch[1]);
    const outcome = await voidInvoiceMutation(db, tenantId, { invoiceId });
    return redirectResponse(`/invoices/${invoiceId}?notice=${encodeURIComponent(outcome.message)}`);
  }

  if (webReq.method === "GET" && path === "/agents") {
    const rows = await listAgentsQuery(db, tenantId);
    const body = `
      <h1>Agents</h1>
      <table>
        <thead><tr><th>ID</th><th>Name</th><th>Team</th><th>Active</th></tr></thead>
        <tbody>${rows
          .map((a) => `<tr><td>${a.id}</td><td>${esc(a.name)}</td><td>${esc(a.team)}</td><td>${a.active ? "Yes" : "No"}</td></tr>`)
          .join("")}</tbody>
      </table>
    `;
    return htmlResponse(layout("Agents", body, notice));
  }

  if (webReq.method === "GET" && path === "/plans") {
    const rows = await listPlansQuery(db, tenantId);
    const body = `
      <h1>Plans</h1>
      <table>
        <thead><tr><th>ID</th><th>Code</th><th>Monthly USD</th><th>SLA Hours</th></tr></thead>
        <tbody>${rows
          .map((p) => `<tr><td>${p.id}</td><td>${esc(p.code)}</td><td>$${p.monthlyUsd}</td><td>${p.slaHours}h</td></tr>`)
          .join("")}</tbody>
      </table>
    `;
    return htmlResponse(layout("Plans", body, notice));
  }

  if (webReq.method === "GET" && path === "/audit") {
    const entityType = sp.get("entityType") ?? "all";
    const page = Math.max(1, Number(sp.get("page") ?? "1") || 1);
    const result = await listAuditEventsQuery(db, tenantId, { entityType, page, pageSize: 20 });
    const body = `
      <h1>Audit Log</h1>
      <form class="filters" method="GET" action="/audit">
        <label for="a-type">Entity Type
          <select id="a-type" name="entityType">${optionList(AUDIT_ENTITY_TYPES, entityType)}</select>
        </label>
        <button type="submit">Apply Filters</button>
      </form>
      <div class="summary">Matching audit events: ${result.total}</div>
      <table>
        <thead><tr><th>ID</th><th>Entity Type</th><th>Entity ID</th><th>Summary</th><th>Created</th></tr></thead>
        <tbody>${result.events
          .map(
            (e) =>
              `<tr><td>${e.id}</td><td>${esc(e.entityType)}</td><td>${e.entityId}</td><td>${esc(e.summary)}</td><td>${esc(e.createdAt)}</td></tr>`,
          )
          .join("")}</tbody>
      </table>
      ${pagerHtml("/audit", sp, result.page, result.pageCount)}
    `;
    return htmlResponse(layout("Audit Log", body, notice));
  }

  return htmlResponse(layout("Not Found", "<h1>Not Found</h1>", notice), 404);
}
