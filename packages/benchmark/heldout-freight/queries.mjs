/** The reads behind the pages of the web app. */
import { and, asc, desc, eq, gte, like, lte, or, sql } from "drizzle-orm";
import {
  approvalRequests,
  carriers,
  claims,
  customers,
  dockAppointments,
  drivers,
  shipmentItems,
  shipments,
  stockLevels,
  trackingEvents,
  warehouses,
} from "./schema.mjs";

export const PAGE_SIZE = 20;

const count = sql`count(*)`.mapWith(Number);
const sumOf = (column) => sql`coalesce(sum(${column}), 0)`.mapWith(Number);
const contains = (column, text) => like(column, `%${text}%`);
const sameOrg = (table, key, orgId) => and(eq(table.id, key), eq(table.orgId, orgId));

async function paginate({ page, countRows, readRows }) {
  const totals = await countRows();
  const pageCount = Math.max(1, Math.ceil(totals.total / PAGE_SIZE));
  const current = Math.min(Math.max(1, page), pageCount);
  return { ...totals, page: current, pageCount, rows: await readRows(PAGE_SIZE, (current - 1) * PAGE_SIZE) };
}

const SHIPMENT_SORTS = {
  reference: [asc(shipments.reference)],
  ship_by: [asc(shipments.shipBy), asc(shipments.id)],
  delivered_desc: [desc(shipments.deliveredOn), asc(shipments.id)],
  weight_desc: [desc(shipments.weightKg), asc(shipments.id)],
  weight_asc: [asc(shipments.weightKg), asc(shipments.id)],
  freight_desc: [desc(shipments.freightCents), asc(shipments.id)],
};

export function listShipments(db, orgId, filters) {
  const { search, status, service, carrier, driver, origin, shipFrom, shipTo, deliveredFrom, deliveredTo, sort, page } = filters;
  const where = and(
    eq(shipments.orgId, orgId),
    search ? or(contains(shipments.reference, search), contains(customers.name, search), contains(shipments.destinationCity, search)) : undefined,
    status ? eq(shipments.status, status) : undefined,
    service ? eq(shipments.serviceLevel, service) : undefined,
    carrier ? eq(shipments.carrierId, carrier) : undefined,
    driver ? eq(shipments.driverId, driver) : undefined,
    origin ? eq(shipments.originWarehouseId, origin) : undefined,
    shipFrom ? gte(shipments.shipBy, shipFrom) : undefined,
    shipTo ? lte(shipments.shipBy, shipTo) : undefined,
    deliveredFrom ? gte(shipments.deliveredOn, deliveredFrom) : undefined,
    deliveredTo ? lte(shipments.deliveredOn, deliveredTo) : undefined,
  );
  const joinAll = (query) =>
    query
      .from(shipments)
      .innerJoin(customers, sameOrg(customers, shipments.customerId, orgId))
      .innerJoin(warehouses, sameOrg(warehouses, shipments.originWarehouseId, orgId))
      .leftJoin(carriers, sameOrg(carriers, shipments.carrierId, orgId))
      .where(where);
  return paginate({
    page,
    countRows: async () => {
      const [totals] = await joinAll(
        db.select({ total: count, freightCents: sumOf(shipments.freightCents), weightKg: sumOf(shipments.weightKg) }),
      );
      return totals;
    },
    readRows: (limit, offset) =>
      joinAll(
        db.select({
          id: shipments.id,
          reference: shipments.reference,
          customer: customers.name,
          origin: warehouses.name,
          destination: shipments.destinationCity,
          carrier: carriers.name,
          status: shipments.status,
          serviceLevel: shipments.serviceLevel,
          weightKg: shipments.weightKg,
          freightCents: shipments.freightCents,
          shipBy: shipments.shipBy,
          deliveredOn: shipments.deliveredOn,
        }),
      )
        .orderBy(...(SHIPMENT_SORTS[sort] ?? SHIPMENT_SORTS.reference))
        .limit(limit)
        .offset(offset),
  });
}

export async function readShipment(db, orgId, shipmentId) {
  const [shipment] = await db
    .select({
      id: shipments.id,
      reference: shipments.reference,
      customer: customers.name,
      creditHold: customers.creditHold,
      origin: warehouses.name,
      destinationCity: shipments.destinationCity,
      destinationCountry: shipments.destinationCountry,
      carrierId: shipments.carrierId,
      carrier: carriers.name,
      driver: drivers.name,
      driverLicense: drivers.licenseClass,
      status: shipments.status,
      serviceLevel: shipments.serviceLevel,
      weightKg: shipments.weightKg,
      freightCents: shipments.freightCents,
      shipBy: shipments.shipBy,
      deliveredOn: shipments.deliveredOn,
      customerNote: shipments.customerNote,
      bookingStatus: shipments.bookingStatus,
      bookingNumber: shipments.bookingNumber,
      bookingMessage: shipments.bookingMessage,
    })
    .from(shipments)
    .innerJoin(customers, sameOrg(customers, shipments.customerId, orgId))
    .innerJoin(warehouses, sameOrg(warehouses, shipments.originWarehouseId, orgId))
    .leftJoin(carriers, sameOrg(carriers, shipments.carrierId, orgId))
    .leftJoin(drivers, sameOrg(drivers, shipments.driverId, orgId))
    .where(and(eq(shipments.orgId, orgId), eq(shipments.id, shipmentId)));
  if (shipment === undefined) return undefined;
  const ofShipment = (table) => and(eq(table.orgId, orgId), eq(table.shipmentId, shipmentId));
  const items = await db
    .select({ sku: shipmentItems.sku, description: shipmentItems.description, quantity: shipmentItems.quantity, hazmat: shipmentItems.hazmat })
    .from(shipmentItems)
    .where(ofShipment(shipmentItems))
    .orderBy(asc(shipmentItems.id));
  const events = await db
    .select({ code: trackingEvents.code, location: trackingEvents.location, message: trackingEvents.message, occurredAt: trackingEvents.occurredAt })
    .from(trackingEvents)
    .where(ofShipment(trackingEvents))
    .orderBy(desc(trackingEvents.occurredAt));
  const appointments = await db
    .select({ id: dockAppointments.id, dock: dockAppointments.dock, startsAt: dockAppointments.startsAt, status: dockAppointments.status })
    .from(dockAppointments)
    .where(ofShipment(dockAppointments))
    .orderBy(asc(dockAppointments.startsAt));
  return { ...shipment, items, events, appointments };
}

const CLAIM_SORTS = {
  number: [asc(claims.claimNumber)],
  filed_desc: [desc(claims.filedOn), asc(claims.id)],
  amount_desc: [desc(claims.amountCents), asc(claims.id)],
};

const claimColumns = {
  id: claims.id,
  claimNumber: claims.claimNumber,
  customer: customers.name,
  shipmentId: claims.shipmentId,
  shipment: shipments.reference,
  type: claims.type,
  status: claims.status,
  amountCents: claims.amountCents,
  filedOn: claims.filedOn,
  paidOn: claims.paidOn,
};

export function listClaims(db, orgId, { search, type, status, filedFrom, filedTo, sort, page }) {
  const where = and(
    eq(claims.orgId, orgId),
    search ? or(contains(claims.claimNumber, search), contains(customers.name, search), contains(shipments.reference, search)) : undefined,
    type ? eq(claims.type, type) : undefined,
    status ? eq(claims.status, status) : undefined,
    filedFrom ? gte(claims.filedOn, filedFrom) : undefined,
    filedTo ? lte(claims.filedOn, filedTo) : undefined,
  );
  const joinAll = (query) =>
    query
      .from(claims)
      .innerJoin(customers, sameOrg(customers, claims.customerId, orgId))
      .innerJoin(shipments, sameOrg(shipments, claims.shipmentId, orgId))
      .where(where);
  return paginate({
    page,
    countRows: async () => {
      const [totals] = await joinAll(db.select({ total: count, amountCents: sumOf(claims.amountCents) }));
      return totals;
    },
    readRows: (limit, offset) =>
      joinAll(db.select(claimColumns)).orderBy(...(CLAIM_SORTS[sort] ?? CLAIM_SORTS.number)).limit(limit).offset(offset),
  });
}

export async function readClaim(db, orgId, claimId) {
  const [claim] = await db
    .select({ ...claimColumns, description: claims.description })
    .from(claims)
    .innerJoin(customers, sameOrg(customers, claims.customerId, orgId))
    .innerJoin(shipments, sameOrg(shipments, claims.shipmentId, orgId))
    .where(and(eq(claims.orgId, orgId), eq(claims.id, claimId)));
  return claim;
}

const appointmentColumns = {
  id: dockAppointments.id,
  warehouseId: dockAppointments.warehouseId,
  warehouse: warehouses.name,
  shipmentId: dockAppointments.shipmentId,
  shipment: shipments.reference,
  dock: dockAppointments.dock,
  startsAt: dockAppointments.startsAt,
  status: dockAppointments.status,
};

const joinAppointments = (query, orgId) =>
  query
    .from(dockAppointments)
    .innerJoin(warehouses, sameOrg(warehouses, dockAppointments.warehouseId, orgId))
    .innerJoin(shipments, sameOrg(shipments, dockAppointments.shipmentId, orgId));

export function listAppointments(db, orgId, { warehouse, day, search, page }) {
  const where = and(
    eq(dockAppointments.orgId, orgId),
    warehouse ? eq(dockAppointments.warehouseId, warehouse) : undefined,
    day ? like(dockAppointments.startsAt, `${day}T%`) : undefined,
    search ? contains(shipments.reference, search) : undefined,
  );
  return paginate({
    page,
    countRows: async () => {
      const [totals] = await joinAppointments(db.select({ total: count }), orgId).where(where);
      return totals;
    },
    readRows: (limit, offset) =>
      joinAppointments(db.select(appointmentColumns), orgId)
        .where(where)
        .orderBy(asc(dockAppointments.startsAt), asc(dockAppointments.dock), asc(dockAppointments.id))
        .limit(limit)
        .offset(offset),
  });
}

export async function readAppointment(db, orgId, appointmentId) {
  const [row] = await joinAppointments(db.select({ ...appointmentColumns, dockCount: warehouses.dockCount }), orgId).where(
    and(eq(dockAppointments.orgId, orgId), eq(dockAppointments.id, appointmentId)),
  );
  return row;
}

export function listStock(db, orgId, { warehouse, search, lowOnly, page }) {
  const available = sql`${stockLevels.onHand} - ${stockLevels.reserved}`.mapWith(Number);
  const where = and(
    eq(stockLevels.orgId, orgId),
    warehouse ? eq(stockLevels.warehouseId, warehouse) : undefined,
    search ? or(contains(stockLevels.sku, search), contains(stockLevels.description, search)) : undefined,
    lowOnly ? sql`${stockLevels.onHand} - ${stockLevels.reserved} <= ${stockLevels.reorderPoint}` : undefined,
  );
  return paginate({
    page,
    countRows: async () => {
      const [totals] = await db.select({ total: count }).from(stockLevels).where(where);
      return totals;
    },
    readRows: (limit, offset) =>
      db
        .select({
          warehouse: warehouses.name,
          sku: stockLevels.sku,
          description: stockLevels.description,
          onHand: stockLevels.onHand,
          reserved: stockLevels.reserved,
          available,
          reorderPoint: stockLevels.reorderPoint,
        })
        .from(stockLevels)
        .innerJoin(warehouses, sameOrg(warehouses, stockLevels.warehouseId, orgId))
        .where(where)
        .orderBy(asc(stockLevels.id))
        .limit(limit)
        .offset(offset),
  });
}

export const listWarehouses = (db, orgId) =>
  db
    .select({ id: warehouses.id, code: warehouses.code, name: warehouses.name, city: warehouses.city, country: warehouses.country, dockCount: warehouses.dockCount })
    .from(warehouses)
    .where(eq(warehouses.orgId, orgId))
    .orderBy(asc(warehouses.id));

export const listCarriers = (db, orgId) =>
  db
    .select({ id: carriers.id, name: carriers.name, mode: carriers.mode, onTimePercent: carriers.onTimePercent, active: carriers.active })
    .from(carriers)
    .where(eq(carriers.orgId, orgId))
    .orderBy(asc(carriers.id));

export const listDrivers = (db, orgId) =>
  db
    .select({ id: drivers.id, name: drivers.name, licenseClass: drivers.licenseClass, status: drivers.status, homeWarehouse: warehouses.name })
    .from(drivers)
    .innerJoin(warehouses, sameOrg(warehouses, drivers.homeWarehouseId, orgId))
    .where(eq(drivers.orgId, orgId))
    .orderBy(asc(drivers.name));

export const listCustomers = (db, orgId, { search }) =>
  db
    .select({ id: customers.id, name: customers.name, segment: customers.segment, country: customers.country, creditHold: customers.creditHold })
    .from(customers)
    .where(and(eq(customers.orgId, orgId), search ? contains(customers.name, search) : undefined))
    .orderBy(asc(customers.name));

const approvalColumns = {
  id: approvalRequests.id,
  summary: approvalRequests.summary,
  status: approvalRequests.status,
  resultMessage: approvalRequests.resultMessage,
};

export const listApprovals = (db, { orgId, userId }) =>
  db
    .select(approvalColumns)
    .from(approvalRequests)
    .where(and(eq(approvalRequests.orgId, orgId), eq(approvalRequests.userId, userId)))
    .orderBy(desc(approvalRequests.createdAt));

export async function readApproval(db, { orgId, userId }, id) {
  const [row] = await db
    .select(approvalColumns)
    .from(approvalRequests)
    .where(and(eq(approvalRequests.orgId, orgId), eq(approvalRequests.userId, userId), eq(approvalRequests.id, id)));
  return row;
}
