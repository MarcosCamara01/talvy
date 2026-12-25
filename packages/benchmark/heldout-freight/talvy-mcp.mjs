import { createTalvyRuntime, defineAction, TalvyError } from "@talvy/core";
import { createDrizzleSessionStore, drizzleEntity } from "@talvy/drizzle";
import { eq } from "drizzle-orm";
import { z } from "zod";
import {
  SERVICE_LEVELS,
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
import {
  RuleError,
  assignDriver,
  bookWithCarrier,
  explainTenderRefusal,
  formatUsd,
  moveAppointment,
  payClaim,
  setServiceLevel,
  startClaimReview,
  toCents,
  toUsd,
} from "./service.mjs";

const orgScope = (ctx, table) => eq(table.orgId, ctx.tenantId);
const isDispatcher = ({ ctx }) => ctx.roles.includes("dispatcher");

const usd = (column) => ({
  schema: z.number(),
  from: [column],
  compute: (row) => toUsd(row[column]),
  mapFilter: { column, toSourceValue: toCents, fromAggregate: toUsd },
});

/** A day as a number such as 20261224, because text has no range filters. */
const dayOf = (column) => ({
  schema: z.number().int().nullable(),
  from: [column],
  compute: (row) => (row[column] === null ? null : Number(row[column].replaceAll("-", ""))),
  mapFilter: {
    column,
    toSourceValue: (value) => {
      const day = /^(\d{4})(\d\d)(\d\d)$/.exec(String(value));
      if (day === null) throw new TalvyError("INVALID_INPUT", "Write days as 20261224");
      return `${day[1]}-${day[2]}-${day[3]}`;
    },
  },
});

/** The rules live in the service of the app. Here they only get an error that agents can read. */
async function followRules(change) {
  try {
    return await change();
  } catch (error) {
    if (error instanceof RuleError) throw new TalvyError("CONFLICT", error.message);
    throw error;
  }
}

const oneRow = (rows, noun) => (rows.length === 1 ? { ok: true } : { ok: false, reason: `Pick one ${noun} at a time.` });

export function createFreightTalvyRuntime(db, { carrierUrl }) {
  const toOne = (table, localKey, expose) => ({ table, localKey, targetKey: "id", expose, scope: orgScope });
  const toMany = (table, targetKey, expose) => ({
    table,
    localKey: "id",
    targetKey,
    cardinality: "many",
    maxItemsPerParent: 50,
    expose,
    scope: orgScope,
  });

  const shipmentsEntity = drizzleEntity({
    name: "shipments",
    description:
      "Shipments with customer, carrier, driver, origin warehouse and booking. People name them by reference, like SHP-10042. Sums cover only the rows returned, 500 at most, so set limit:500 for totals. Days are numbers like 20261224. tender books the shipment with its carrier",
    db,
    table: shipments,
    expose: [
      "id",
      "reference",
      "status",
      "serviceLevel",
      "destinationCity",
      "destinationCountry",
      "weightKg",
      "customerNote",
      "bookingStatus",
      "bookingNumber",
      "bookingMessage",
    ],
    computed: { freightUsd: usd("freightCents"), shipByDay: dayOf("shipBy"), deliveredDay: dayOf("deliveredOn") },
    maxRows: 500,
    scope: orgScope,
    relations: {
      customer: toOne(customers, "customerId", ["name", "creditHold"]),
      carrier: toOne(carriers, "carrierId", ["name"]),
      driver: toOne(drivers, "driverId", ["name", "licenseClass"]),
      origin: toOne(warehouses, "originWarehouseId", ["name"]),
      items: toMany(shipmentItems, "shipmentId", ["sku", "description", "quantity", "hazmat"]),
      tracking: toMany(trackingEvents, "shipmentId", ["code", "location", "message", "occurredAt"]),
      appointments: toMany(dockAppointments, "shipmentId", ["dock", "startsAt", "status"]),
    },
    actions: {
      assignDriver: defineAction({
        risk: "reversible",
        description: "Assign an available driver to a ready or booked shipment",
        params: { driverName: z.string().min(1) },
        authorize: isDispatcher,
        guard: ({ rows }) => oneRow(rows, "shipment"),
        execute: ({ ctx, ids, params, tx }) =>
          followRules(() => assignDriver(tx, ctx.tenantId, { shipmentId: Number(ids[0]), driverName: params.driverName })),
      }),
      setServiceLevel: defineAction({
        risk: "reversible",
        description: "Change the service level of a draft or ready shipment",
        params: { serviceLevel: z.enum(SERVICE_LEVELS) },
        authorize: isDispatcher,
        guard: ({ rows }) => oneRow(rows, "shipment"),
        execute: ({ ctx, ids, params, tx }) =>
          followRules(() => setServiceLevel(tx, ctx.tenantId, { shipmentId: Number(ids[0]), serviceLevel: params.serviceLevel })),
      }),
      tender: defineAction({
        execution: "external",
        risk: "irreversible",
        description: "Book a ready shipment with its carrier, which charges for it",
        params: {},
        authorize: isDispatcher,
        guard: ({ rows }) => {
          const single = oneRow(rows, "shipment");
          if (!single.ok) return single;
          const [{ status, bookingStatus, carrier, customer }] = rows;
          const reason = explainTenderRefusal({
            status,
            bookingStatus,
            carrierId: carrier === null ? null : 0,
            creditHold: customer?.creditHold === true,
          });
          return reason === undefined ? { ok: true } : { ok: false, reason };
        },
        summarize: ({ rows: [row] }) => `Tender ${row.reference} to ${row.carrier.name} for ${formatUsd(toCents(row.freightUsd))}`,
        execute: async ({ ctx, ids, idempotencyKey }) => {
          const { outcome, message, number } = await bookWithCarrier(db, ctx.tenantId, {
            shipmentId: Number(ids[0]),
            carrierUrl,
            idempotencyKey,
          });
          if (outcome === "refused") throw new TalvyError("CONFLICT", message);
          if (outcome === "unknown") throw new Error(message);
          return { bookingNumber: number };
        },
      }),
    },
  });

  const claimsEntity = drizzleEntity({
    name: "claims",
    description:
      "Claims of customers, with their shipment. People name them by claimNumber, like CLM-2007. Sums cover only the rows returned, 500 at most, so set limit:500 for totals. Days are numbers like 20261224. pay sends the amount to the customer",
    db,
    table: claims,
    expose: ["id", "claimNumber", "type", "status", "description"],
    computed: { amountUsd: usd("amountCents"), filedDay: dayOf("filedOn"), paidDay: dayOf("paidOn") },
    maxRows: 500,
    scope: orgScope,
    relations: {
      customer: toOne(customers, "customerId", ["name"]),
      shipment: toOne(shipments, "shipmentId", ["reference"]),
    },
    actions: {
      startReview: defineAction({
        risk: "reversible",
        description: "Put open claims under review",
        params: {},
        authorize: isDispatcher,
        execute: ({ ctx, ids, tx }) => followRules(() => startClaimReview(tx, ctx.tenantId, ids.map(Number))),
      }),
      pay: defineAction({
        risk: "irreversible",
        description: "Pay an approved claim to the customer",
        params: {},
        authorize: isDispatcher,
        guard: ({ rows }) => {
          const single = oneRow(rows, "claim");
          if (!single.ok) return single;
          return rows[0].status === "approved"
            ? { ok: true }
            : { ok: false, reason: `The claim is ${rows[0].status}. Only an approved one can be paid.` };
        },
        summarize: ({ rows: [row] }) =>
          `Pay ${formatUsd(toCents(row.amountUsd))} to ${row.customer?.name ?? "the customer"} for claim ${row.claimNumber}`,
        execute: ({ ctx, ids, tx }) => followRules(() => payClaim(tx, ctx.tenantId, Number(ids[0]))),
      }),
    },
  });

  const appointmentsEntity = drizzleEntity({
    name: "dockAppointments",
    description:
      "Dock appointments of warehouses. Each one takes its dock for an hour from startsAt, like 2026-11-24T09:00. A warehouse has docks 1 to warehouse.dockCount, and those without an appointment at some time are free. Cancelled ones take nothing",
    db,
    table: dockAppointments,
    expose: ["id", "dock", "startsAt", "status"],
    scope: orgScope,
    relations: {
      warehouse: toOne(warehouses, "warehouseId", ["name", "dockCount"]),
      shipment: toOne(shipments, "shipmentId", ["reference"]),
    },
    actions: {
      move: defineAction({
        risk: "reversible",
        description: "Move a scheduled appointment to another time or dock of the same warehouse",
        params: { startsAt: z.string().exactOptional(), dock: z.number().int().min(1).exactOptional() },
        authorize: isDispatcher,
        guard: ({ rows, params }) =>
          params.startsAt === undefined && params.dock === undefined
            ? { ok: false, reason: "Give startsAt, dock or both." }
            : oneRow(rows, "appointment"),
        execute: ({ ctx, ids, params, tx }) =>
          followRules(() => moveAppointment(tx, ctx.tenantId, { appointmentId: Number(ids[0]), ...params })),
      }),
    },
  });

  const stockEntity = drizzleEntity({
    name: "stock",
    description: "Stock per warehouse and SKU. available is onHand minus reserved, and low says that it is at or below reorderPoint",
    db,
    table: stockLevels,
    expose: ["id", "sku", "description", "onHand", "reserved", "reorderPoint"],
    computed: {
      available: {
        schema: z.number().int(),
        from: ["onHand", "reserved"],
        compute: (row) => row.onHand - row.reserved,
      },
      low: {
        schema: z.boolean(),
        from: ["onHand", "reserved", "reorderPoint"],
        compute: (row) => row.onHand - row.reserved <= row.reorderPoint,
      },
    },
    scope: orgScope,
    relations: { warehouse: toOne(warehouses, "warehouseId", ["name"]) },
  });

  return createTalvyRuntime({
    entities: [
      shipmentsEntity,
      claimsEntity,
      appointmentsEntity,
      stockEntity,
      drizzleEntity({
        name: "customers",
        description: "Customers",
        db,
        table: customers,
        expose: ["id", "name", "segment", "country", "creditHold"],
        scope: orgScope,
      }),
      drizzleEntity({
        name: "carriers",
        description: "Carriers",
        db,
        table: carriers,
        expose: ["id", "name", "mode", "onTimePercent", "active"],
        scope: orgScope,
      }),
      drizzleEntity({
        name: "drivers",
        description: "Drivers with their licence, status and home warehouse",
        db,
        table: drivers,
        expose: ["id", "name", "licenseClass", "status"],
        scope: orgScope,
        relations: { homeWarehouse: toOne(warehouses, "homeWarehouseId", ["name"]) },
      }),
      drizzleEntity({
        name: "warehouses",
        description: "Warehouses, with docks 1 to dockCount",
        db,
        table: warehouses,
        expose: ["id", "code", "name", "city", "country", "dockCount"],
        scope: orgScope,
      }),
    ],
    store: createDrizzleSessionStore(db),
    describeThreshold: 1,
    optimization: { maxResponseTokens: 2_000 },
  });
}
