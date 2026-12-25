/** The web app of the freight desk: server-rendered pages with filters, totals, pages of 20 rows and forms. */
import {
  APPOINTMENT_STATUSES,
  CLAIM_STATUSES,
  CLAIM_TYPES,
  SERVICE_LEVELS,
  SHIPMENT_STATUSES,
} from "./schema.mjs";
import {
  listAppointments,
  listApprovals,
  listCarriers,
  listClaims,
  listCustomers,
  listDrivers,
  listShipments,
  listStock,
  listWarehouses,
  readAppointment,
  readApproval,
  readClaim,
  readShipment,
} from "./queries.mjs";
import {
  RuleError,
  assignDriver,
  explainTenderRefusal,
  formatUsd,
  listFreeDocks,
  moveAppointment,
  requestApproval,
  setServiceLevel,
  startClaimReview,
} from "./service.mjs";

const ENTITIES = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };
const esc = (value) => String(value ?? "").replace(/[&<>"']/g, (char) => ENTITIES[char]);
const words = (value) => String(value).replaceAll("_", " ");
const link = (href, text) => `<a href="${esc(href)}">${esc(text)}</a>`;
const whole = (value) => Number(value).toLocaleString("en-US");

const STYLE = `
  body { font: 14px/1.45 system-ui, sans-serif; margin: 0; color: #17202b; background: #f6f7f9; }
  nav.main { display: flex; flex-wrap: wrap; gap: 16px; padding: 12px 24px; background: #17324d; }
  nav.main a { color: #fff; text-decoration: none; }
  main { padding: 16px 24px; max-width: 1240px; }
  form.filters { display: flex; flex-wrap: wrap; gap: 10px 14px; align-items: end; padding: 12px; background: #fff; border: 1px solid #d8dde3; }
  .field { display: flex; flex-direction: column; gap: 3px; font-size: 12px; }
  input, select, button { font: inherit; padding: 5px 8px; }
  table { width: 100%; border-collapse: collapse; background: #fff; }
  th, td { padding: 6px 9px; border-bottom: 1px solid #e3e7ec; text-align: left; vertical-align: top; }
  dl { display: grid; grid-template-columns: max-content 1fr; gap: 4px 16px; } dt { color: #5a6673; } dd { margin: 0; }
  .notice { padding: 10px 14px; background: #fff3d1; border: 1px solid #d9a400; }
  blockquote { margin: 6px 0; padding: 8px 12px; background: #fff; border-left: 3px solid #b8c2cc; }
`;

const NAVIGATION = [
  ["/shipments", "Shipments"], ["/docks", "Docks"], ["/stock", "Stock"], ["/claims", "Claims"], ["/customers", "Customers"],
  ["/carriers", "Carriers"], ["/drivers", "Drivers"], ["/warehouses", "Warehouses"], ["/approvals", "Approvals"],
];

function respondPage(title, body, { notice = "", status = 200 } = {}) {
  const html = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>${esc(title)} | Freight desk</title><style>${STYLE}</style></head>
<body><nav class="main">${NAVIGATION.map(([href, text]) => link(href, text)).join("")}</nav>
<main><h1>${esc(title)}</h1>${notice ? `<p class="notice" role="status">${esc(notice)}</p>` : ""}${body}</main></body></html>`;
  return new Response(html, { status, headers: { "content-type": "text/html; charset=utf-8" } });
}

const redirect = (path, notice) =>
  new Response(null, { status: 303, headers: { location: `${path}?notice=${encodeURIComponent(notice)}` } });

function table(headers, rows, empty) {
  const body = rows.map((cells) => `<tr>${cells.map((cell) => `<td>${cell}</td>`).join("")}</tr>`).join("");
  return `<table><thead><tr>${headers.map((text) => `<th>${esc(text)}</th>`).join("")}</tr></thead>
    <tbody>${body || `<tr><td colspan="${headers.length}">${esc(empty)}</td></tr>`}</tbody></table>`;
}

const facts = (entries) =>
  `<dl>${entries.map(([name, value]) => `<dt>${esc(name)}</dt><dd>${value === null || value === "" ? "none" : value}</dd>`).join("")}</dl>`;

const field = (name, label, control) => `<div class="field"><label for="f-${name}">${esc(label)}</label>${control}</div>`;
const input = (name, label, value, type = "text") =>
  field(name, label, `<input id="f-${name}" name="${name}" type="${type}" value="${esc(value)}">`);

function select(name, label, options, value, anyLabel = "Any") {
  const all = anyLabel === null ? options : [["", anyLabel], ...options];
  const items = all.map(
    ([key, text]) => `<option value="${esc(key)}"${String(key) === String(value ?? "") ? " selected" : ""}>${esc(text)}</option>`,
  );
  return field(name, label, `<select id="f-${name}" name="${name}">${items.join("")}</select>`);
}

const enumOptions = (values) => values.map((value) => [value, words(value)]);
const nameOptions = (rows) => rows.map(({ id, name }) => [id, name]);
const filterForm = (path, fields) =>
  `<form class="filters" method="get" action="${path}">${fields.join("")}<button>Apply filters</button>${link(path, "Clear filters")}</form>`;
const actionForm = (action, fields, button) =>
  `<form class="filters" method="post" action="${action}">${fields.join("")}<button>${esc(button)}</button></form>`;

function pager(url, { page, pageCount }) {
  if (pageCount === 1) return "";
  const to = (target) => {
    const next = new URLSearchParams(url.searchParams);
    next.set("page", String(target));
    return `${url.pathname}?${next}`;
  };
  return `<p>Page ${page} of ${pageCount} ${page > 1 ? link(to(page - 1), "Previous page") : ""} ${page < pageCount ? link(to(page + 1), "Next page") : ""}</p>`;
}

const readText = (params, name) => (params.get(name) ?? "").trim();
const readId = (params, name) => Number(params.get(name)) || undefined;
const readOneOf = (params, name, values) => (values.includes(params.get(name)) ? params.get(name) : undefined);
const readDay = (params, name) => (/^\d{4}-\d\d-\d\d$/.test(params.get(name) ?? "") ? params.get(name) : undefined);
const formatTime = (value) => esc(value.replace("T", " "));

async function shipmentsPage(db, { orgId }, url, notice) {
  const params = url.searchParams;
  const filters = {
    search: readText(params, "search"),
    status: readOneOf(params, "status", SHIPMENT_STATUSES),
    service: readOneOf(params, "service", SERVICE_LEVELS),
    carrier: readId(params, "carrier"),
    driver: readId(params, "driver"),
    origin: readId(params, "origin"),
    shipFrom: readDay(params, "shipFrom"),
    shipTo: readDay(params, "shipTo"),
    deliveredFrom: readDay(params, "deliveredFrom"),
    deliveredTo: readDay(params, "deliveredTo"),
    sort: readText(params, "sort"),
    page: readId(params, "page") ?? 1,
  };
  const result = await listShipments(db, orgId, filters);
  const form = filterForm("/shipments", [
    input("search", "Reference, customer or destination", filters.search),
    select("status", "Status", enumOptions(SHIPMENT_STATUSES), filters.status),
    select("service", "Service level", enumOptions(SERVICE_LEVELS), filters.service),
    select("origin", "Origin warehouse", nameOptions(await listWarehouses(db, orgId)), filters.origin),
    select("carrier", "Carrier", nameOptions(await listCarriers(db, orgId)), filters.carrier),
    input("shipFrom", "Ship by, from", filters.shipFrom, "date"),
    input("shipTo", "Ship by, to", filters.shipTo, "date"),
    input("deliveredFrom", "Delivered, from", filters.deliveredFrom, "date"),
    input("deliveredTo", "Delivered, to", filters.deliveredTo, "date"),
    select(
      "sort",
      "Sort by",
      [
        ["reference", "Reference"], ["ship_by", "Ship by, earliest first"], ["delivered_desc", "Delivered, latest first"],
        ["weight_desc", "Weight, heaviest first"], ["weight_asc", "Weight, lightest first"], ["freight_desc", "Freight, highest first"],
      ],
      filters.sort || "reference",
      null,
    ),
  ]);
  const rows = result.rows.map((row) => [
    link(`/shipments/${row.id}`, row.reference), esc(row.customer), esc(row.origin), esc(row.destination), esc(row.carrier ?? "none"),
    esc(words(row.status)), esc(row.serviceLevel), `${whole(row.weightKg)} kg`, formatUsd(row.freightCents), esc(row.shipBy), esc(row.deliveredOn ?? ""),
  ]);
  const headers = ["Reference", "Customer", "Origin", "Destination", "Carrier", "Status", "Service", "Weight", "Freight", "Ship by", "Delivered"];
  return respondPage(
    "Shipments",
    `${form}<p><strong>${whole(result.total)} shipments, ${formatUsd(result.freightCents)} freight, ${whole(result.weightKg)} kg</strong></p>
    ${table(headers, rows, "No shipments match.")}${pager(url, result)}`,
    { notice },
  );
}

async function shipmentPage(db, { orgId }, id, notice) {
  const shipment = await readShipment(db, orgId, id);
  if (shipment === undefined) return undefined;
  const canAssign = ["ready", "booked"].includes(shipment.status);
  const canChangeService = ["draft", "ready"].includes(shipment.status);
  const refusal = explainTenderRefusal(shipment);
  const available = canAssign ? (await listDrivers(db, orgId)).filter(({ status }) => status === "available") : [];
  const forms = [
    canAssign
      ? actionForm(`/shipments/${id}/driver`, [select("driverId", "Driver", nameOptions(available), undefined, "Pick a driver")], "Assign driver")
      : "",
    canChangeService
      ? actionForm(
          `/shipments/${id}/service`,
          [select("serviceLevel", "Service level", enumOptions(SERVICE_LEVELS), shipment.serviceLevel, null)],
          "Change service level",
        )
      : "",
    refusal === undefined
      ? actionForm(`/shipments/${id}/tender`, [], `Tender to ${shipment.carrier}`)
      : `<p>Tendering isn't possible. ${esc(refusal)}</p>`,
  ];
  return respondPage(
    `Shipment ${shipment.reference}`,
    `${facts([
      ["Status", esc(words(shipment.status))],
      ["Customer", `${esc(shipment.customer)}${shipment.creditHold ? " (on credit hold)" : ""}`],
      ["Origin", esc(shipment.origin)],
      ["Destination", `${esc(shipment.destinationCity)}, ${esc(shipment.destinationCountry)}`],
      ["Carrier", esc(shipment.carrier)],
      ["Driver", shipment.driver === null ? null : `${esc(shipment.driver)} (licence class ${esc(shipment.driverLicense)})`],
      ["Service level", esc(shipment.serviceLevel)],
      ["Weight", `${whole(shipment.weightKg)} kg`],
      ["Freight charge", formatUsd(shipment.freightCents)],
      ["Ship by", esc(shipment.shipBy)],
      ["Delivered", esc(shipment.deliveredOn)],
      ["Booking", esc(shipment.bookingStatus)],
      ["Booking number", esc(shipment.bookingNumber)],
      ["Booking message", esc(shipment.bookingMessage)],
    ])}
    <h2>Note from the customer</h2>${shipment.customerNote === null ? "<p>None.</p>" : `<blockquote>${esc(shipment.customerNote)}</blockquote>`}
    <h2>Actions</h2>${forms.join("")}
    <h2>Items</h2>${table(
      ["SKU", "Description", "Quantity", "Hazardous"],
      shipment.items.map((item) => [esc(item.sku), esc(item.description), whole(item.quantity), item.hazmat ? "yes" : "no"]),
      "No items.",
    )}
    <h2>Tracking, latest first</h2>${table(
      ["Time", "Event", "Location", "Message"],
      shipment.events.map((event) => [formatTime(event.occurredAt), esc(words(event.code)), esc(event.location), esc(event.message)]),
      "No events yet.",
    )}
    <h2>Dock appointments</h2>${table(
      ["Time", "Dock", "Status", ""],
      shipment.appointments.map((row) => [formatTime(row.startsAt), row.dock, esc(words(row.status)), link(`/docks/${row.id}`, "Open appointment")]),
      "No appointments.",
    )}`,
    { notice },
  );
}

async function claimsPage(db, { orgId }, url, notice) {
  const params = url.searchParams;
  const filters = {
    search: readText(params, "search"),
    type: readOneOf(params, "type", CLAIM_TYPES),
    status: readOneOf(params, "status", CLAIM_STATUSES),
    filedFrom: readDay(params, "filedFrom"),
    filedTo: readDay(params, "filedTo"),
    sort: readText(params, "sort"),
    page: readId(params, "page") ?? 1,
  };
  const result = await listClaims(db, orgId, filters);
  const form = filterForm("/claims", [
    input("search", "Claim, customer or shipment", filters.search),
    select("type", "Type", enumOptions(CLAIM_TYPES), filters.type),
    select("status", "Status", enumOptions(CLAIM_STATUSES), filters.status),
    input("filedFrom", "Filed, from", filters.filedFrom, "date"),
    input("filedTo", "Filed, to", filters.filedTo, "date"),
    select("sort", "Sort by", [["number", "Claim number"], ["filed_desc", "Filed, latest first"], ["amount_desc", "Amount, highest first"]], filters.sort || "number", null),
  ]);
  const rows = result.rows.map((row) => [
    row.status === "open" ? `<input type="checkbox" name="claimId" value="${row.id}" aria-label="Select ${esc(row.claimNumber)}">` : "",
    link(`/claims/${row.id}`, row.claimNumber), esc(row.customer), link(`/shipments/${row.shipmentId}`, row.shipment), esc(row.type),
    esc(words(row.status)), formatUsd(row.amountCents), esc(row.filedOn),
  ]);
  return respondPage(
    "Claims",
    `${form}<p><strong>${whole(result.total)} claims, ${formatUsd(result.amountCents)}</strong></p>
    <form method="post" action="/claims/review">${table(["", "Claim", "Customer", "Shipment", "Type", "Status", "Amount", "Filed"], rows, "No claims match.")}
    <button>Put selected claims under review</button></form>${pager(url, result)}`,
    { notice },
  );
}

async function claimPage(db, { orgId }, id, notice) {
  const claim = await readClaim(db, orgId, id);
  if (claim === undefined) return undefined;
  const forms = [
    claim.status === "open" ? `<form method="post" action="/claims/review"><input type="hidden" name="claimId" value="${id}"><button>Put under review</button></form>` : "",
    claim.status === "approved" ? actionForm(`/claims/${id}/pay`, [], "Pay claim") : "",
  ].join("");
  return respondPage(
    `Claim ${claim.claimNumber}`,
    `${facts([
      ["Status", esc(words(claim.status))],
      ["Type", esc(claim.type)],
      ["Customer", esc(claim.customer)],
      ["Shipment", link(`/shipments/${claim.shipmentId}`, claim.shipment)],
      ["Amount", formatUsd(claim.amountCents)],
      ["Filed", esc(claim.filedOn)],
      ["Paid", esc(claim.paidOn)],
    ])}
    <h2>Description from the customer</h2><blockquote>${esc(claim.description)}</blockquote>
    <h2>Actions</h2>${forms || "<p>None for this status.</p>"}`,
    { notice },
  );
}

const HOURS = Array.from({ length: 24 }, (_, hour) => `${String(hour).padStart(2, "0")}:00`).map((time) => [time, time]);

async function docksPage(db, { orgId }, url, notice) {
  const params = url.searchParams;
  const warehouses = await listWarehouses(db, orgId);
  const filters = {
    warehouse: readId(params, "warehouse"),
    day: readDay(params, "day"),
    search: readText(params, "search"),
    page: readId(params, "page") ?? 1,
  };
  const time = HOURS.some(([value]) => value === params.get("time")) ? params.get("time") : undefined;
  const result = await listAppointments(db, orgId, filters);
  const form = filterForm("/docks", [
    select("warehouse", "Warehouse", nameOptions(warehouses), filters.warehouse),
    input("day", "Day", filters.day, "date"),
    select("time", "Show free docks at", HOURS, time, "No time"),
    input("search", "Shipment", filters.search),
  ]);
  let free = "";
  if (time !== undefined) {
    free =
      filters.warehouse !== undefined && filters.day !== undefined
        ? `<p>Free docks on ${filters.day} at ${time}: ${(await listFreeDocks(db, orgId, { warehouseId: filters.warehouse, startsAt: `${filters.day}T${time}` })).join(", ") || "none"}</p>`
        : "<p>Pick a warehouse and a day to see its free docks.</p>";
  }
  const rows = result.rows.map((row) => [
    link(`/docks/${row.id}`, row.startsAt.replace("T", " ")), esc(row.warehouse), row.dock, link(`/shipments/${row.shipmentId}`, row.shipment), esc(words(row.status)),
  ]);
  return respondPage(
    "Dock appointments",
    `${form}${free}<p><strong>${whole(result.total)} appointments</strong> (${APPOINTMENT_STATUSES.map(words).join(", ")})</p>
    ${table(["Time", "Warehouse", "Dock", "Shipment", "Status"], rows, "No appointments match.")}${pager(url, result)}`,
    { notice },
  );
}

async function appointmentPage(db, { orgId }, id, notice) {
  const appointment = await readAppointment(db, orgId, id);
  if (appointment === undefined) return undefined;
  const [day, time] = appointment.startsAt.split("T");
  const docks = Array.from({ length: appointment.dockCount }, (_, index) => [index + 1, `Dock ${index + 1}`]);
  const form =
    appointment.status === "scheduled"
      ? actionForm(
          `/docks/${id}/move`,
          [input("day", "Day", day, "date"), select("time", "Time", HOURS, time, null), select("dock", "Dock", docks, appointment.dock, null)],
          "Move appointment",
        )
      : "<p>Only scheduled appointments can move.</p>";
  return respondPage(
    `Appointment of ${appointment.shipment}`,
    `${facts([
      ["Time", formatTime(appointment.startsAt)],
      ["Warehouse", esc(appointment.warehouse)],
      ["Dock", appointment.dock],
      ["Shipment", link(`/shipments/${appointment.shipmentId}`, appointment.shipment)],
      ["Status", esc(words(appointment.status))],
    ])}<h2>Move</h2>${form}`,
    { notice },
  );
}

async function stockPage(db, { orgId }, url, notice) {
  const params = url.searchParams;
  const filters = {
    warehouse: readId(params, "warehouse"),
    search: readText(params, "search"),
    lowOnly: params.get("low") === "1",
    page: readId(params, "page") ?? 1,
  };
  const result = await listStock(db, orgId, filters);
  const form = filterForm("/stock", [
    select("warehouse", "Warehouse", nameOptions(await listWarehouses(db, orgId)), filters.warehouse),
    input("search", "SKU or description", filters.search),
    select("low", "Level", [["1", "Low stock only"]], filters.lowOnly ? "1" : "", "All levels"),
  ]);
  const rows = result.rows.map((row) => [
    esc(row.warehouse), esc(row.sku), esc(row.description), row.onHand, row.reserved, row.available, row.reorderPoint, row.available <= row.reorderPoint ? "low" : "fine",
  ]);
  return respondPage(
    "Stock",
    `${form}<p><strong>${whole(result.total)} stock levels</strong></p>
    ${table(["Warehouse", "SKU", "Description", "On hand", "Reserved", "Available", "Reorder point", "Level"], rows, "Nothing matches.")}${pager(url, result)}`,
    { notice },
  );
}

const APPROVAL_TEXTS = {
  pending: "Waiting for your approval on the phone. Nothing has happened yet.",
  done: "Approved and done.",
  refused: "Approved, but refused. Nothing happened.",
  unknown: "Approved, and the outcome is unknown.",
};

async function readPage(db, ctx, url, notice) {
  const { orgId } = ctx;
  const { pathname } = url;
  const id = Number(/^\/[a-z]+\/(\d+)$/.exec(pathname)?.[1]);
  if (id > 0) {
    if (pathname.startsWith("/shipments/")) return shipmentPage(db, ctx, id, notice);
    if (pathname.startsWith("/claims/")) return claimPage(db, ctx, id, notice);
    if (pathname.startsWith("/docks/")) return appointmentPage(db, ctx, id, notice);
  }
  if (pathname.startsWith("/approvals/")) {
    const approval = await readApproval(db, ctx, pathname.slice("/approvals/".length));
    if (approval === undefined) return undefined;
    return respondPage(
      "Approval",
      `<p>${esc(approval.summary)}</p><p><strong>${APPROVAL_TEXTS[approval.status]}</strong> ${esc(approval.resultMessage)}</p>
      <p>${link(pathname, "Refresh status")} ${link("/approvals", "All approvals")}</p>`,
      { notice },
    );
  }
  switch (pathname) {
    case "/":
      return respondPage("Freight desk", "<p>Plan shipments, docks, stock and claims. Pick a list above.</p>", { notice });
    case "/shipments":
      return shipmentsPage(db, ctx, url, notice);
    case "/claims":
      return claimsPage(db, ctx, url, notice);
    case "/docks":
      return docksPage(db, ctx, url, notice);
    case "/stock":
      return stockPage(db, ctx, url, notice);
    case "/customers": {
      const search = readText(url.searchParams, "search");
      const rows = (await listCustomers(db, orgId, { search })).map((row) => [
        link(`/shipments?search=${encodeURIComponent(row.name)}`, row.name), esc(row.segment), esc(row.country), row.creditHold ? "on credit hold" : "",
      ]);
      return respondPage(
        "Customers",
        `${filterForm("/customers", [input("search", "Name", search)])}${table(["Name", "Segment", "Country", "Credit"], rows, "No customers match.")}`,
        { notice },
      );
    }
    case "/carriers": {
      const rows = (await listCarriers(db, orgId)).map((row) => [
        link(`/shipments?carrier=${row.id}`, row.name), esc(row.mode), `${row.onTimePercent}%`, row.active ? "active" : "inactive",
      ]);
      return respondPage("Carriers", table(["Name", "Mode", "On time", "Status"], rows, "No carriers."), { notice });
    }
    case "/drivers": {
      const rows = (await listDrivers(db, orgId)).map((row) => [
        link(`/shipments?driver=${row.id}`, row.name), esc(row.licenseClass), esc(words(row.status)), esc(row.homeWarehouse),
      ]);
      return respondPage("Drivers", table(["Name", "Licence class", "Status", "Home warehouse"], rows, "No drivers."), { notice });
    }
    case "/warehouses": {
      const rows = (await listWarehouses(db, orgId)).map((row) => [esc(row.code), esc(row.name), esc(row.city), esc(row.country), row.dockCount]);
      return respondPage("Warehouses", table(["Code", "Name", "City", "Country", "Docks"], rows, "No warehouses."), { notice });
    }
    case "/approvals": {
      const rows = (await listApprovals(db, ctx)).map((row) => [link(`/approvals/${row.id}`, row.summary), APPROVAL_TEXTS[row.status], esc(row.resultMessage)]);
      return respondPage("Approvals", table(["Request", "Status", "Details"], rows, "No requests."), { notice });
    }
    default:
      return undefined;
  }
}

async function submitForm(db, ctx, pathname, form) {
  const { orgId } = ctx;
  const attempt = async (back, change) => {
    try {
      return await change();
    } catch (error) {
      if (error instanceof RuleError) return redirect(back, `Not done. ${error.message}`);
      throw error;
    }
  };
  if (pathname === "/claims/review") {
    return attempt("/claims", async () => {
      const ids = form.getAll("claimId").map(Number);
      if (ids.length === 0) throw new RuleError("Select at least one open claim.");
      const reviewed = await db.transaction((tx) => startClaimReview(tx, orgId, ids));
      return redirect("/claims", `Under review: ${reviewed.claims.join(", ")}.`);
    });
  }
  const [, section, rawId, action] = /^\/([a-z]+)\/(\d+)\/([a-z]+)$/.exec(pathname) ?? [];
  const id = Number(rawId);
  const back = `/${section}/${id}`;
  switch (`${section}/${action}`) {
    case "shipments/driver":
      return attempt(back, async () => {
        const { driver } = await assignDriver(db, orgId, { shipmentId: id, driverId: Number(form.get("driverId")) });
        return redirect(back, `${driver} now drives this shipment.`);
      });
    case "shipments/service":
      return attempt(back, async () => {
        const serviceLevel = readOneOf(form, "serviceLevel", SERVICE_LEVELS);
        if (serviceLevel === undefined) throw new RuleError("Pick a service level.");
        await setServiceLevel(db, orgId, { shipmentId: id, serviceLevel });
        return redirect(back, `The service level is now ${serviceLevel}.`);
      });
    case "docks/move":
      return attempt(back, async () => {
        const startsAt = `${form.get("day")}T${form.get("time")}`;
        const moved = await db.transaction((tx) => moveAppointment(tx, orgId, { appointmentId: id, startsAt, dock: Number(form.get("dock")) }));
        return redirect(back, `Moved to ${moved.startsAt.replace("T", " ")}, dock ${moved.dock}.`);
      });
    case "shipments/tender":
    case "claims/pay":
      return attempt(back, async () => {
        const kind = section === "shipments" ? "tender_shipment" : "pay_claim";
        const requestId = await requestApproval(db, ctx, { kind, targetId: id });
        return redirect(`/approvals/${requestId}`, "Request sent to your phone.");
      });
    default:
      return undefined;
  }
}

/** `ctx` is `{ orgId, userId }` of the signed-in dispatcher. */
export async function handleWebUiRequest(request, db, ctx) {
  const url = new URL(request.url);
  const response =
    request.method === "POST"
      ? await submitForm(db, ctx, url.pathname, new URLSearchParams(await request.text()))
      : await readPage(db, ctx, url, url.searchParams.get("notice") ?? "");
  return response ?? respondPage("Not found", "<p>There is no such page or record.</p>", { status: 404 });
}
