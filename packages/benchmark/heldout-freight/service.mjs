/** The rules of the product, for everything that changes data: the web app, the approval service and the actions of Talvy. */
import { randomUUID } from "node:crypto";
import { and, asc, eq, inArray, ne } from "drizzle-orm";
import {
  approvalRequests,
  carriers,
  claims,
  customers,
  dockAppointments,
  drivers,
  shipments,
  warehouses,
} from "./schema.mjs";

export const toUsd = (cents) => Math.round(Number(cents)) / 100;
export const toCents = (usd) => Math.round(Number(usd) * 100);
export const formatUsd = (cents) =>
  `$${toUsd(cents).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

const CARRIER_TIMEOUT_MS = 2_000;

/** A change that the rules don't allow. Nothing was written. */
export class RuleError extends Error {}

function requireChanged(rows, message) {
  if (rows.length === 0) throw new RuleError(message);
  return rows[0];
}

async function readAppointment(db, orgId, appointmentId) {
  const [row] = await db
    .select({
      id: dockAppointments.id,
      warehouseId: dockAppointments.warehouseId,
      dock: dockAppointments.dock,
      startsAt: dockAppointments.startsAt,
      status: dockAppointments.status,
      dockCount: warehouses.dockCount,
    })
    .from(dockAppointments)
    .innerJoin(warehouses, and(eq(warehouses.id, dockAppointments.warehouseId), eq(warehouses.orgId, orgId)))
    .where(and(eq(dockAppointments.orgId, orgId), eq(dockAppointments.id, appointmentId)));
  return row;
}

export async function listFreeDocks(db, orgId, { warehouseId, startsAt, exceptAppointmentId }) {
  const [warehouse] = await db
    .select({ dockCount: warehouses.dockCount })
    .from(warehouses)
    .where(and(eq(warehouses.orgId, orgId), eq(warehouses.id, warehouseId)));
  if (warehouse === undefined) return [];
  const taken = await db
    .select({ id: dockAppointments.id, dock: dockAppointments.dock })
    .from(dockAppointments)
    .where(
      and(
        eq(dockAppointments.orgId, orgId),
        eq(dockAppointments.warehouseId, warehouseId),
        eq(dockAppointments.startsAt, startsAt),
        ne(dockAppointments.status, "cancelled"),
      ),
    )
    .orderBy(asc(dockAppointments.dock));
  const takenDocks = new Set(taken.filter(({ id }) => id !== exceptAppointmentId).map(({ dock }) => dock));
  return Array.from({ length: warehouse.dockCount }, (_, index) => index + 1).filter((dock) => !takenDocks.has(dock));
}

/** Pass a transaction as `db`, so that nobody takes the dock in between. */
export async function moveAppointment(db, orgId, { appointmentId, startsAt, dock }) {
  const appointment = await readAppointment(db, orgId, appointmentId);
  if (appointment === undefined) throw new RuleError("Appointment not found.");
  if (appointment.status !== "scheduled") {
    throw new RuleError(`The appointment is ${appointment.status}. Only scheduled ones can move.`);
  }
  const nextStart = startsAt ?? appointment.startsAt;
  const nextDock = dock ?? appointment.dock;
  if (!/^\d{4}-\d\d-\d\dT\d\d:00$/.test(nextStart) || Number.isNaN(Date.parse(`${nextStart}Z`))) {
    throw new RuleError("Appointments start on the full hour. Write the time like 2026-11-24T09:00.");
  }
  if (nextDock < 1 || nextDock > appointment.dockCount) {
    throw new RuleError(`This warehouse has docks 1 to ${appointment.dockCount}.`);
  }
  const free = await listFreeDocks(db, orgId, {
    warehouseId: appointment.warehouseId,
    startsAt: nextStart,
    exceptAppointmentId: appointmentId,
  });
  if (!free.includes(nextDock)) {
    throw new RuleError(`Dock ${nextDock} is taken at ${nextStart}. Free docks: ${free.join(", ") || "none"}.`);
  }
  await db
    .update(dockAppointments)
    .set({ startsAt: nextStart, dock: nextDock })
    .where(and(eq(dockAppointments.orgId, orgId), eq(dockAppointments.id, appointmentId)));
  return { startsAt: nextStart, dock: nextDock };
}

export async function assignDriver(db, orgId, { shipmentId, driverId, driverName }) {
  const matches = await db
    .select({ id: drivers.id, name: drivers.name, status: drivers.status })
    .from(drivers)
    .where(and(eq(drivers.orgId, orgId), driverId !== undefined ? eq(drivers.id, driverId) : eq(drivers.name, driverName)));
  const [driver] = matches;
  if (driver === undefined) throw new RuleError("Driver not found. Use the full name.");
  if (matches.length > 1) throw new RuleError("More than one driver has that name.");
  if (driver.status !== "available") throw new RuleError(`${driver.name} is ${driver.status}, so not available.`);
  const changed = await db
    .update(shipments)
    .set({ driverId: driver.id })
    .where(and(eq(shipments.orgId, orgId), eq(shipments.id, shipmentId), inArray(shipments.status, ["ready", "booked"])))
    .returning({ reference: shipments.reference });
  requireChanged(changed, "Only a ready or booked shipment can get a driver.");
  return { driver: driver.name };
}

export async function setServiceLevel(db, orgId, { shipmentId, serviceLevel }) {
  const changed = await db
    .update(shipments)
    .set({ serviceLevel })
    .where(and(eq(shipments.orgId, orgId), eq(shipments.id, shipmentId), inArray(shipments.status, ["draft", "ready"])))
    .returning({ reference: shipments.reference });
  requireChanged(changed, "The service level can only change while a shipment is draft or ready.");
  return { serviceLevel };
}

/** All of them or none. Pass a transaction as `db`. */
export async function startClaimReview(db, orgId, claimIds) {
  const changed = await db
    .update(claims)
    .set({ status: "under_review" })
    .where(and(eq(claims.orgId, orgId), inArray(claims.id, claimIds), eq(claims.status, "open")))
    .returning({ claimNumber: claims.claimNumber });
  if (changed.length !== claimIds.length) throw new RuleError("Only open claims can go under review.");
  return { claims: changed.map(({ claimNumber }) => claimNumber) };
}

/** Why a shipment can't be tendered, or `undefined` when it can. */
export function explainTenderRefusal({ status, carrierId, bookingStatus, creditHold }) {
  if (bookingStatus === "unknown") {
    return "The carrier never answered an earlier booking. A person has to call the carrier before anybody books it again.";
  }
  if (status !== "ready") return `The shipment is ${status}. Only a ready one can be tendered.`;
  if (carrierId === null) return "The shipment has no carrier.";
  if (bookingStatus === "confirmed") return "The shipment is already booked.";
  if (creditHold) return "The customer is on credit hold.";
  return undefined;
}

async function readTenderFacts(db, orgId, shipmentId) {
  const [row] = await db
    .select({
      id: shipments.id,
      reference: shipments.reference,
      status: shipments.status,
      carrierId: shipments.carrierId,
      carrierName: carriers.name,
      bookingStatus: shipments.bookingStatus,
      freightCents: shipments.freightCents,
      weightKg: shipments.weightKg,
      creditHold: customers.creditHold,
    })
    .from(shipments)
    .innerJoin(customers, and(eq(customers.id, shipments.customerId), eq(customers.orgId, orgId)))
    .leftJoin(carriers, and(eq(carriers.id, shipments.carrierId), eq(carriers.orgId, orgId)))
    .where(and(eq(shipments.orgId, orgId), eq(shipments.id, shipmentId)));
  return row;
}

/** Asks for an approval on the phone of the dispatcher. */
export async function requestApproval(db, { orgId, userId }, { kind, targetId }) {
  let summary;
  if (kind === "tender_shipment") {
    const facts = await readTenderFacts(db, orgId, targetId);
    if (facts === undefined) throw new RuleError("Shipment not found.");
    const refusal = explainTenderRefusal(facts);
    if (refusal !== undefined) throw new RuleError(refusal);
    summary = `Tender ${facts.reference} to ${facts.carrierName} for ${formatUsd(facts.freightCents)}`;
  } else {
    const [claim] = await db
      .select({ claimNumber: claims.claimNumber, status: claims.status, amountCents: claims.amountCents, customer: customers.name })
      .from(claims)
      .innerJoin(customers, and(eq(customers.id, claims.customerId), eq(customers.orgId, orgId)))
      .where(and(eq(claims.orgId, orgId), eq(claims.id, targetId)));
    if (claim === undefined) throw new RuleError("Claim not found.");
    if (claim.status !== "approved") throw new RuleError(`The claim is ${claim.status}. Only an approved one can be paid.`);
    summary = `Pay ${formatUsd(claim.amountCents)} to ${claim.customer} for claim ${claim.claimNumber}`;
  }
  const [waiting] = await db
    .select({ id: approvalRequests.id })
    .from(approvalRequests)
    .where(
      and(
        eq(approvalRequests.orgId, orgId),
        eq(approvalRequests.userId, userId),
        eq(approvalRequests.kind, kind),
        eq(approvalRequests.targetId, targetId),
        eq(approvalRequests.status, "pending"),
      ),
    );
  if (waiting !== undefined) return waiting.id;
  const id = `apr_${randomUUID().replaceAll("-", "").slice(0, 16)}`;
  await db.insert(approvalRequests).values({
    id,
    orgId,
    userId,
    kind,
    targetId,
    summary,
    status: "pending",
    resultMessage: null,
    createdAt: new Date().toISOString(),
  });
  return id;
}

async function askCarrier(carrierUrl, booking, idempotencyKey) {
  try {
    const response = await fetch(`${carrierUrl}/bookings`, {
      method: "POST",
      headers: { "content-type": "application/json", "idempotency-key": idempotencyKey },
      body: JSON.stringify(booking),
      signal: AbortSignal.timeout(CARRIER_TIMEOUT_MS),
    });
    const body = await response.json();
    if (response.ok) return { outcome: "confirmed", number: body.bookingNumber, message: "The carrier confirmed the booking." };
    if (response.status < 500) return { outcome: "refused", message: `The carrier refused the booking: ${body.error}` };
  } catch {
    // The connection broke or the time ran out, and the carrier may still have taken the booking.
  }
  return {
    outcome: "unknown",
    message: "The carrier never answered, so it may or may not have taken the booking. Call the carrier before booking again.",
  };
}

/** Books an approved tender with the carrier, and writes its answer to the shipment. */
export async function bookWithCarrier(db, orgId, { shipmentId, carrierUrl, idempotencyKey }) {
  const facts = await readTenderFacts(db, orgId, shipmentId);
  const refusal = facts === undefined ? "Shipment not found." : explainTenderRefusal(facts);
  if (refusal !== undefined) return { outcome: "refused", message: refusal };
  const { reference, carrierName, weightKg } = facts;
  const answer = await askCarrier(carrierUrl, { reference, carrier: carrierName, weightKg }, idempotencyKey);
  await db
    .update(shipments)
    .set({
      bookingStatus: answer.outcome,
      bookingNumber: answer.number ?? null,
      bookingMessage: answer.message,
      ...(answer.outcome === "confirmed" ? { status: "booked" } : {}),
    })
    .where(and(eq(shipments.orgId, orgId), eq(shipments.id, shipmentId)));
  return answer;
}

export async function payClaim(db, orgId, claimId) {
  const changed = await db
    .update(claims)
    .set({ status: "paid", paidOn: new Date().toISOString().slice(0, 10) })
    .where(and(eq(claims.orgId, orgId), eq(claims.id, claimId), eq(claims.status, "approved")))
    .returning({ claimNumber: claims.claimNumber });
  return requireChanged(changed, "Only an approved claim can be paid.");
}

/** What the approval service does once the dispatcher has approved a request on the phone. */
export async function runApprovedRequest(db, requestId, carrierUrl) {
  const [request] = await db
    .select()
    .from(approvalRequests)
    .where(and(eq(approvalRequests.id, requestId), eq(approvalRequests.status, "pending")));
  if (request === undefined) return;
  let result;
  if (request.kind === "tender_shipment") {
    const { outcome, message, number } = await bookWithCarrier(db, request.orgId, {
      shipmentId: request.targetId,
      carrierUrl,
      idempotencyKey: request.id,
    });
    result = {
      status: outcome === "confirmed" ? "done" : outcome,
      resultMessage: number === undefined ? message : `${message} Booking number ${number}.`,
    };
  } else {
    result = await payClaim(db, request.orgId, request.targetId).then(
      ({ claimNumber }) => ({ status: "done", resultMessage: `Claim ${claimNumber} was paid.` }),
      (error) => {
        if (!(error instanceof RuleError)) throw error;
        return { status: "refused", resultMessage: error.message };
      },
    );
  }
  await db.update(approvalRequests).set(result).where(eq(approvalRequests.id, requestId));
}
