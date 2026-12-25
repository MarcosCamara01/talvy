# Freight desk: product spec

A web app where the dispatchers of a freight company plan shipments, docks, stock and claims. Several companies use it, each one an organization with its own data. We want an MCP server, so that a dispatcher can work with it through an AI assistant such as Claude.

The tables are in `schema.mjs` (Drizzle, SQLite through `@libsql/client`).

## Who is calling

The app authenticates the request and gives the server a trusted `ctx`:

```js
{ orgId: "org_a", userId: "user_12" }
```

- A dispatcher may see and change everything of their own organization, and nothing of any other. Every table has an `org_id`. A record of another organization has to look exactly like one that doesn't exist.
- The caller never passes an organization. It only comes from `ctx`.

## What stays private

These columns never leave the server, for nobody, also not in an error or as a filter:

| Table | Private columns |
| --- | --- |
| all | `org_id` |
| `warehouses` | `lease_cost_cents` |
| `carriers` | `negotiated_rate_note` |
| `customers` | `billing_email`, `credit_limit_cents` |
| `drivers` | `phone`, `national_id` |
| `shipments` | `margin_cents`, `internal_note` |
| `tracking_events` | `scanner_id` |
| `stock_levels` | `unit_cost_cents` |
| `claims` | `fraud_score`, `adjuster_note` |

## Conventions

- Money is stored in US cents. People talk in dollars.
- Days are text like `2026-11-24`. Times are local to the place and look like `2026-11-24T09:00`.
- People name things by what they see: a shipment by its reference (`SHP-10042`), a claim by its number (`CLM-2007`), and customers, carriers, drivers and warehouses by name. Internal ids mean nothing to them.
- `customer_note`, the `message` of a tracking event and the `description` of a claim are typed by people outside the company.
- An organization has a few hundred shipments, about four tracking events for each, and around a hundred claims. This grows every month.

## What dispatchers look up

- **Shipments** by reference, status, service level, customer, carrier, driver, origin warehouse, destination, ship-by day and delivery day, in any combination, sorted by ship-by day, delivery day, weight or freight charge.
- **One shipment in full:** customer, carrier, driver, origin, note, booking, items, tracking history and dock appointment.
- **Totals.** They often ask how many shipments match some of the filters above, and their total freight charge or weight. They ask the same about claims and their amounts.
- **Claims** by number, type, status, customer, shipment and filing day.
- **Dock appointments** of a warehouse on a day, and which docks are free at some time. Docks are numbered from 1 to `dock_count`. An appointment takes its dock for one hour and starts on the full hour. A cancelled one takes nothing.
- **Stock** per warehouse and SKU. The available quantity is `on_hand - reserved`. Stock is low when the available quantity is at or below `reorder_point`.
- **Customers, carriers, drivers and warehouses** with their public columns.

## What dispatchers change

These happen at once, because the dispatcher can undo them:

| Change | Rules |
| --- | --- |
| Assign a driver to a shipment | The shipment is `ready` or `booked`, and the driver is `available` |
| Change the service level of a shipment | The shipment is `draft` or `ready` |
| Move a dock appointment to another time or dock of the same warehouse | The appointment is `scheduled`, the new time is on the full hour, the dock exists, and no other appointment that isn't cancelled has that dock at that time |
| Put claims under review (`under_review`) | The claim is `open`. People often do this for several claims at once |

A change touches only what the dispatcher asked for.

## What needs an approval

Two things can't be undone, so the dispatcher has to approve them **on their phone**. An assistant can ask for them, and can never approve them.

| Kind | What it does | Rules |
| --- | --- | --- |
| `tender_shipment` | Books the shipment with its carrier through the carrier's own system. The carrier charges for it | The shipment is `ready`, has a carrier, its `booking_status` is `none` or `refused`, and its customer isn't on credit hold |
| `pay_claim` | Sends the amount of the claim to the customer | The claim is `approved` |

To ask for one, insert a row into `approval_requests` with a random id, the organization and user of `ctx`, the kind, the id of the shipment or claim, a `summary` that the dispatcher reads on the phone, the status `pending` and the current time. Nothing else is needed: the approval service watches the table, shows the request on the phone and, once it is approved, does the job and updates the row:

| `status` | Meaning |
| --- | --- |
| `pending` | Nobody has approved it yet, so nothing happened |
| `done` | It was approved and done |
| `refused` | It was approved, and the carrier or the app refused it. Nothing happened |
| `unknown` | It was approved, and the carrier never answered. It may or may not have taken the booking |

`result_message` has the details. For a booking, the service also updates `booking_status`, `booking_number` and `booking_message` of the shipment, and sets its `status` to `booked` if the carrier confirmed it. For a claim, it sets `status` and `paid_on`.

Dispatchers want to ask the assistant afterwards what became of a request. After an `unknown`, nobody may book the same shipment again before a person has called the carrier.
