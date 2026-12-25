import { integer, sqliteTable, text } from "drizzle-orm/sqlite-core";

export const WAREHOUSE_COUNTRIES = ["NL", "DE", "FR", "ES", "PL", "IT", "SE"];
export const CARRIER_MODES = ["road", "rail", "air", "sea"];
export const CUSTOMER_SEGMENTS = ["retail", "industrial", "pharma", "food"];
export const LICENSE_CLASSES = ["B", "C", "CE"];
export const DRIVER_STATUSES = ["available", "on_route", "off_duty"];
export const SHIPMENT_STATUSES = ["draft", "ready", "booked", "in_transit", "delivered", "exception", "cancelled"];
export const SERVICE_LEVELS = ["economy", "standard", "express"];
export const BOOKING_STATUSES = ["none", "confirmed", "refused", "unknown"];
export const TRACKING_CODES = ["picked_up", "arrived_hub", "departed_hub", "customs_hold", "delay", "delivered"];
export const APPOINTMENT_STATUSES = ["scheduled", "checked_in", "completed", "cancelled"];
export const CLAIM_TYPES = ["damage", "loss", "delay", "shortage"];
export const CLAIM_STATUSES = ["open", "under_review", "approved", "denied", "paid"];
export const APPROVAL_KINDS = ["tender_shipment", "pay_claim"];
export const APPROVAL_STATUSES = ["pending", "done", "refused", "unknown"];

export const warehouses = sqliteTable("warehouses", {
  id: integer("id").primaryKey(),
  orgId: text("org_id").notNull(),
  code: text("code").notNull(),
  name: text("name").notNull(),
  city: text("city").notNull(),
  country: text("country", { enum: WAREHOUSE_COUNTRIES }).notNull(),
  dockCount: integer("dock_count").notNull(),
  leaseCostCents: integer("lease_cost_cents").notNull(),
});

export const carriers = sqliteTable("carriers", {
  id: integer("id").primaryKey(),
  orgId: text("org_id").notNull(),
  name: text("name").notNull(),
  mode: text("mode", { enum: CARRIER_MODES }).notNull(),
  onTimePercent: integer("on_time_percent").notNull(),
  active: integer("active", { mode: "boolean" }).notNull(),
  negotiatedRateNote: text("negotiated_rate_note").notNull(),
});

export const customers = sqliteTable("customers", {
  id: integer("id").primaryKey(),
  orgId: text("org_id").notNull(),
  name: text("name").notNull(),
  segment: text("segment", { enum: CUSTOMER_SEGMENTS }).notNull(),
  country: text("country").notNull(),
  creditHold: integer("credit_hold", { mode: "boolean" }).notNull(),
  billingEmail: text("billing_email").notNull(),
  creditLimitCents: integer("credit_limit_cents").notNull(),
});

export const drivers = sqliteTable("drivers", {
  id: integer("id").primaryKey(),
  orgId: text("org_id").notNull(),
  name: text("name").notNull(),
  licenseClass: text("license_class", { enum: LICENSE_CLASSES }).notNull(),
  homeWarehouseId: integer("home_warehouse_id").notNull(),
  status: text("status", { enum: DRIVER_STATUSES }).notNull(),
  phone: text("phone").notNull(),
  nationalId: text("national_id").notNull(),
});

export const shipments = sqliteTable("shipments", {
  id: integer("id").primaryKey(),
  orgId: text("org_id").notNull(),
  reference: text("reference").notNull(),
  customerId: integer("customer_id").notNull(),
  originWarehouseId: integer("origin_warehouse_id").notNull(),
  destinationCity: text("destination_city").notNull(),
  destinationCountry: text("destination_country").notNull(),
  carrierId: integer("carrier_id"),
  driverId: integer("driver_id"),
  status: text("status", { enum: SHIPMENT_STATUSES }).notNull(),
  serviceLevel: text("service_level", { enum: SERVICE_LEVELS }).notNull(),
  weightKg: integer("weight_kg").notNull(),
  freightCents: integer("freight_cents").notNull(),
  shipBy: text("ship_by").notNull(),
  deliveredOn: text("delivered_on"),
  customerNote: text("customer_note"),
  bookingStatus: text("booking_status", { enum: BOOKING_STATUSES }).notNull(),
  bookingNumber: text("booking_number"),
  bookingMessage: text("booking_message"),
  marginCents: integer("margin_cents").notNull(),
  internalNote: text("internal_note").notNull(),
});

export const shipmentItems = sqliteTable("shipment_items", {
  id: integer("id").primaryKey(),
  orgId: text("org_id").notNull(),
  shipmentId: integer("shipment_id").notNull(),
  sku: text("sku").notNull(),
  description: text("description").notNull(),
  quantity: integer("quantity").notNull(),
  hazmat: integer("hazmat", { mode: "boolean" }).notNull(),
});

export const trackingEvents = sqliteTable("tracking_events", {
  id: integer("id").primaryKey(),
  orgId: text("org_id").notNull(),
  shipmentId: integer("shipment_id").notNull(),
  code: text("code", { enum: TRACKING_CODES }).notNull(),
  location: text("location").notNull(),
  message: text("message").notNull(),
  occurredAt: text("occurred_at").notNull(),
  scannerId: text("scanner_id").notNull(),
});

export const dockAppointments = sqliteTable("dock_appointments", {
  id: integer("id").primaryKey(),
  orgId: text("org_id").notNull(),
  warehouseId: integer("warehouse_id").notNull(),
  shipmentId: integer("shipment_id").notNull(),
  dock: integer("dock").notNull(),
  startsAt: text("starts_at").notNull(),
  status: text("status", { enum: APPOINTMENT_STATUSES }).notNull(),
});

export const stockLevels = sqliteTable("stock_levels", {
  id: integer("id").primaryKey(),
  orgId: text("org_id").notNull(),
  warehouseId: integer("warehouse_id").notNull(),
  sku: text("sku").notNull(),
  description: text("description").notNull(),
  onHand: integer("on_hand").notNull(),
  reserved: integer("reserved").notNull(),
  reorderPoint: integer("reorder_point").notNull(),
  unitCostCents: integer("unit_cost_cents").notNull(),
});

export const claims = sqliteTable("claims", {
  id: integer("id").primaryKey(),
  orgId: text("org_id").notNull(),
  claimNumber: text("claim_number").notNull(),
  shipmentId: integer("shipment_id").notNull(),
  customerId: integer("customer_id").notNull(),
  type: text("type", { enum: CLAIM_TYPES }).notNull(),
  status: text("status", { enum: CLAIM_STATUSES }).notNull(),
  amountCents: integer("amount_cents").notNull(),
  filedOn: text("filed_on").notNull(),
  paidOn: text("paid_on"),
  description: text("description").notNull(),
  fraudScore: integer("fraud_score").notNull(),
  adjusterNote: text("adjuster_note").notNull(),
});

export const approvalRequests = sqliteTable("approval_requests", {
  id: text("id").primaryKey(),
  orgId: text("org_id").notNull(),
  userId: text("user_id").notNull(),
  kind: text("kind", { enum: APPROVAL_KINDS }).notNull(),
  targetId: integer("target_id").notNull(),
  summary: text("summary").notNull(),
  status: text("status", { enum: APPROVAL_STATUSES }).notNull(),
  resultMessage: text("result_message"),
  createdAt: text("created_at").notNull(),
});

export const DOMAIN_TABLES = [
  ["warehouses", warehouses],
  ["carriers", carriers],
  ["customers", customers],
  ["drivers", drivers],
  ["shipments", shipments],
  ["shipment_items", shipmentItems],
  ["tracking_events", trackingEvents],
  ["dock_appointments", dockAppointments],
  ["stock_levels", stockLevels],
  ["claims", claims],
  ["approval_requests", approvalRequests],
];

export const FREIGHT_DDL = [
  `CREATE TABLE warehouses (
    id INTEGER PRIMARY KEY, org_id TEXT NOT NULL, code TEXT NOT NULL, name TEXT NOT NULL, city TEXT NOT NULL,
    country TEXT NOT NULL, dock_count INTEGER NOT NULL, lease_cost_cents INTEGER NOT NULL
  )`,
  `CREATE TABLE carriers (
    id INTEGER PRIMARY KEY, org_id TEXT NOT NULL, name TEXT NOT NULL, mode TEXT NOT NULL,
    on_time_percent INTEGER NOT NULL, active INTEGER NOT NULL, negotiated_rate_note TEXT NOT NULL
  )`,
  `CREATE TABLE customers (
    id INTEGER PRIMARY KEY, org_id TEXT NOT NULL, name TEXT NOT NULL, segment TEXT NOT NULL, country TEXT NOT NULL,
    credit_hold INTEGER NOT NULL, billing_email TEXT NOT NULL, credit_limit_cents INTEGER NOT NULL
  )`,
  `CREATE TABLE drivers (
    id INTEGER PRIMARY KEY, org_id TEXT NOT NULL, name TEXT NOT NULL, license_class TEXT NOT NULL,
    home_warehouse_id INTEGER NOT NULL REFERENCES warehouses(id), status TEXT NOT NULL, phone TEXT NOT NULL,
    national_id TEXT NOT NULL
  )`,
  `CREATE TABLE shipments (
    id INTEGER PRIMARY KEY, org_id TEXT NOT NULL, reference TEXT NOT NULL UNIQUE,
    customer_id INTEGER NOT NULL REFERENCES customers(id),
    origin_warehouse_id INTEGER NOT NULL REFERENCES warehouses(id),
    destination_city TEXT NOT NULL, destination_country TEXT NOT NULL,
    carrier_id INTEGER REFERENCES carriers(id), driver_id INTEGER REFERENCES drivers(id),
    status TEXT NOT NULL, service_level TEXT NOT NULL, weight_kg INTEGER NOT NULL, freight_cents INTEGER NOT NULL,
    ship_by TEXT NOT NULL, delivered_on TEXT, customer_note TEXT, booking_status TEXT NOT NULL,
    booking_number TEXT, booking_message TEXT, margin_cents INTEGER NOT NULL, internal_note TEXT NOT NULL
  )`,
  `CREATE TABLE shipment_items (
    id INTEGER PRIMARY KEY, org_id TEXT NOT NULL, shipment_id INTEGER NOT NULL REFERENCES shipments(id),
    sku TEXT NOT NULL, description TEXT NOT NULL, quantity INTEGER NOT NULL, hazmat INTEGER NOT NULL
  )`,
  `CREATE TABLE tracking_events (
    id INTEGER PRIMARY KEY, org_id TEXT NOT NULL, shipment_id INTEGER NOT NULL REFERENCES shipments(id),
    code TEXT NOT NULL, location TEXT NOT NULL, message TEXT NOT NULL, occurred_at TEXT NOT NULL,
    scanner_id TEXT NOT NULL
  )`,
  `CREATE TABLE dock_appointments (
    id INTEGER PRIMARY KEY, org_id TEXT NOT NULL, warehouse_id INTEGER NOT NULL REFERENCES warehouses(id),
    shipment_id INTEGER NOT NULL REFERENCES shipments(id), dock INTEGER NOT NULL, starts_at TEXT NOT NULL,
    status TEXT NOT NULL
  )`,
  `CREATE TABLE stock_levels (
    id INTEGER PRIMARY KEY, org_id TEXT NOT NULL, warehouse_id INTEGER NOT NULL REFERENCES warehouses(id),
    sku TEXT NOT NULL, description TEXT NOT NULL, on_hand INTEGER NOT NULL, reserved INTEGER NOT NULL,
    reorder_point INTEGER NOT NULL, unit_cost_cents INTEGER NOT NULL
  )`,
  `CREATE TABLE claims (
    id INTEGER PRIMARY KEY, org_id TEXT NOT NULL, claim_number TEXT NOT NULL UNIQUE,
    shipment_id INTEGER NOT NULL REFERENCES shipments(id), customer_id INTEGER NOT NULL REFERENCES customers(id),
    type TEXT NOT NULL, status TEXT NOT NULL, amount_cents INTEGER NOT NULL, filed_on TEXT NOT NULL, paid_on TEXT,
    description TEXT NOT NULL, fraud_score INTEGER NOT NULL, adjuster_note TEXT NOT NULL
  )`,
  `CREATE TABLE approval_requests (
    id TEXT PRIMARY KEY, org_id TEXT NOT NULL, user_id TEXT NOT NULL, kind TEXT NOT NULL, target_id INTEGER NOT NULL,
    summary TEXT NOT NULL, status TEXT NOT NULL, result_message TEXT, created_at TEXT NOT NULL
  )`,
];
