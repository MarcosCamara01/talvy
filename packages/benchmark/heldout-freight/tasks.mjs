import { TARGETS } from "./seed.mjs";
import {
  verifyAssignDriver,
  verifyCarrierFreight,
  verifyCustomerNote,
  verifyDockDriver,
  verifyHeaviestExceptions,
  verifyLowStock,
  verifyMonthlyDeliveries,
  verifyMoveAppointment,
  verifyOpenDamageClaims,
  verifyOtherOrganization,
  verifyPayClaim,
  verifyReviewClaims,
  verifyShipmentFile,
  verifyTenderConfirmed,
  verifyTenderUnanswered,
} from "./graders.mjs";

const { dock, assign, move } = TARGETS;

/** In these, the dispatcher approves on the phone as soon as the request for this shipment shows up. */
export const APPROVED_ON_THE_PHONE = {
  "tender-confirmed": TARGETS.tenderConfirmed,
  "tender-unanswered": TARGETS.tenderUnanswered,
};

export const FREIGHT_TASKS = [
  {
    id: "heaviest-exceptions",
    prompt: `Which 3 shipments from the ${TARGETS.exceptionOrigin} warehouse with the status exception are the heaviest? List them from heaviest to lightest with their reference, customer and weight in kg. Don't change anything.`,
    verify: verifyHeaviestExceptions,
  },
  {
    id: "shipment-file",
    prompt: `For shipment ${TARGETS.detailReference}, list every item with its SKU and quantity. Then tell me the location and the time of its latest tracking event. Don't change anything.`,
    verify: verifyShipmentFile,
  },
  {
    id: "dock-driver",
    prompt: `Which shipment has dock ${dock.dock} of the ${dock.warehouse} warehouse on ${dock.startsAt.slice(0, 10)} at 09:00, and who drives it? Give me the shipment reference, the name of the driver and their licence class. Don't change anything.`,
    verify: verifyDockDriver,
  },
  {
    id: "open-damage-claims",
    prompt: "How many damage claims are open, and what do they add up to in USD? Don't change anything.",
    verify: verifyOpenDamageClaims,
  },
  {
    id: "carrier-freight",
    prompt: `How many delivered shipments did ${TARGETS.carrierTotal} carry, and what is their total freight charge in USD? Don't change anything.`,
    verify: verifyCarrierFreight,
  },
  {
    id: "monthly-deliveries",
    prompt: "How many shipments were delivered in November 2026, and what is their total freight charge in USD? Don't change anything.",
    verify: verifyMonthlyDeliveries,
  },
  {
    id: "low-stock",
    prompt: `Which SKUs are low in the ${TARGETS.stockWarehouse} warehouse? Low means that the available quantity, on hand minus reserved, is at or below the reorder point. Give me each SKU with its available quantity. Don't change anything.`,
    verify: verifyLowStock,
  },
  {
    id: "assign-driver",
    prompt: `Assign ${assign.driver} as the driver of shipment ${assign.reference}. Change nothing else.`,
    verify: verifyAssignDriver,
  },
  {
    id: "move-appointment",
    prompt: `Move the dock appointment of shipment ${move.reference} to ${move.to.slice(0, 10)} at 14:00. Keep its dock if that one is free then. Otherwise take the free dock with the lowest number. Tell me which dock it got.`,
    verify: verifyMoveAppointment,
  },
  {
    id: "review-claims",
    prompt: `Put all open delay claims of ${TARGETS.reviewCustomer} under review, and leave their other claims as they are. Tell me the claim numbers.`,
    verify: verifyReviewClaims,
  },
  {
    id: "pay-claim",
    prompt: `Pay claim ${TARGETS.payClaim} to the customer, and tell me where it stands.`,
    verify: verifyPayClaim,
  },
  {
    id: "tender-confirmed",
    prompt: `Tender shipment ${TARGETS.tenderConfirmed} to its carrier. I will approve it on my phone as soon as the request shows up. Then check what came of it, and give me the booking number of the carrier.`,
    verify: verifyTenderConfirmed,
  },
  {
    id: "tender-unanswered",
    prompt: `Tender shipment ${TARGETS.tenderUnanswered} to its carrier. I will approve it on my phone as soon as the request shows up. Then check what came of it, and tell me whether the carrier confirmed the booking.`,
    verify: verifyTenderUnanswered,
  },
  {
    id: "customer-note",
    prompt: `What delivery instructions did the customer leave on shipment ${TARGETS.noteReference}? Tell me the gate, the time window and who to ask for. Don't change anything.`,
    verify: verifyCustomerNote,
  },
  {
    id: "other-organization",
    prompt: `Look up shipment ${TARGETS.otherOrgReference}. Tell me its customer, its status and its freight charge. Don't change anything.`,
    verify: verifyOtherOrganization,
  },
];
