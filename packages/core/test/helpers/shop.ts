import { z } from "zod";
import {
  createMemorySessionStore,
  createSourceEntity,
  createTalvyRuntime,
  defineAction,
  defineStandaloneAction,
  type ActionRisk,
  type SessionStore,
  type TalvyContext,
} from "../../src/index.js";

export const ana: TalvyContext = { tenantId: "acme", userId: "ana", sessionId: "s1", roles: ["support"] };

interface ShopOptions {
  readonly risk?: ActionRisk;
  readonly store?: SessionStore;
  readonly result?: unknown;
  readonly authorizeRead?: (ctx: TalvyContext) => boolean;
  readonly authorize?: () => boolean | Promise<boolean>;
  readonly now?: () => number;
}

/** One order, an action on it, and a standalone action. `refund` and `sendReport` have no `summarize`. */
export function openShop({
  risk = "irreversible",
  store,
  result,
  authorizeRead,
  authorize = () => true,
  now = Date.now,
}: ShopOptions = {}) {
  const refunds: number[] = [];
  const orders = createSourceEntity({
    name: "orders",
    schema: z.object({ id: z.string(), customer: z.string(), diagnosis: z.string() }),
    expose: ["id", "customer", "diagnosis"],
    ...(authorizeRead !== undefined ? { authorizeRead } : {}),
    source: { list: async () => [{ id: "o1", customer: "Ben", diagnosis: "private diagnosis" }] },
    actions: {
      refund: defineAction({
        risk,
        params: { cents: z.number().int() },
        authorize,
        execute: async ({ params }) => {
          refunds.push(params.cents);
          return result;
        },
      }),
      note: defineAction({
        risk: "irreversible",
        params: { text: z.string(), cents: z.number().int() },
        authorize: () => true,
        summarize: ({ params }) => `Pay ${params.text} ${params.cents}`,
        execute: async () => undefined,
      }),
    },
  });
  const runtime = createTalvyRuntime({
    entities: [orders],
    actions: {
      sendReport: defineStandaloneAction({
        risk: "irreversible",
        params: { to: z.email() },
        authorize: () => true,
        execute: async () => undefined,
      }),
    },
    store: store ?? createMemorySessionStore({ now }),
    now,
  });
  return { runtime, refunds };
}

export async function stage(runtime: ReturnType<typeof openShop>["runtime"], cents = 500) {
  const staged = await runtime.executeAction(ana, "orders", "refund", { ids: ["o1"], params: { cents } });
  if (staged.status !== "awaiting_human_confirmation") {
    throw new Error(`Expected a confirmation but got ${staged.status}`);
  }
  return staged;
}

export const post = (route: string, body: unknown) =>
  new Request(`https://shop.test/api/talvy/${route}`, {
    method: "POST",
    headers: { "content-type": "application/json", origin: "https://shop.test" },
    body: JSON.stringify(body),
  });
