import {
  createMemorySessionStore,
  createSourceEntity,
  createTalvyRuntime,
  defineAction,
  defineStandaloneAction,
  type TalvyContext,
} from "@talvy/core";
import { z } from "zod";

interface Ticket {
  readonly id: string;
  readonly queue: string;
  readonly subject: string;
  readonly customerEmail: string;
  status: "open" | "closed";
}

/** Stands for the services of an app without a database of its own: a ticket API, a policy API and a mailer. */
function createServices() {
  const tickets: Ticket[] = [
    { id: "t1", queue: "billing", subject: "Refund not received", customerEmail: "a@x.io", status: "open" },
    { id: "t2", queue: "billing", subject: "Wrong VAT number", customerEmail: "b@x.io", status: "closed" },
    { id: "t3", queue: "legal", subject: "Data request", customerEmail: "c@x.io", status: "open" },
  ];
  const messages = [
    { ticketId: "t1", body: "Where is my money?", authorIp: "10.0.0.1" },
    { ticketId: "t1", body: "Hello?", authorIp: "10.0.0.1" },
    { ticketId: "t3", body: "Send me my data", authorIp: "10.0.0.2" },
  ];
  const queuesByUser: Readonly<Record<string, readonly string[]>> = { ana: ["billing"], leo: ["billing", "legal"] };
  const digests: string[] = [];

  return {
    digests,
    tickets: {
      async search(params: { queues: readonly string[]; status?: unknown; limit: number; offset: number }) {
        const matching = tickets.filter(
          (ticket) => params.queues.includes(ticket.queue) && (params.status === undefined || ticket.status === params.status),
        );
        return { items: matching.slice(params.offset, params.offset + params.limit), count: matching.length };
      },
      async get(id: string | number, queues: readonly string[]) {
        return tickets.find((ticket) => ticket.id === id && queues.includes(ticket.queue)) ?? null;
      },
      async close(id: string | number) {
        for (const ticket of tickets.filter((item) => item.id === id)) {
          ticket.status = "closed";
        }
      },
      async purgeClosed() {
        const kept = tickets.filter((ticket) => ticket.status !== "closed");
        const purged = tickets.length - kept.length;
        tickets.splice(0, tickets.length, ...kept);
        return purged;
      },
    },
    messages: {
      async forTicket(id: string | number) {
        return messages.filter((message) => message.ticketId === id);
      },
    },
    policy: {
      async queuesOf(userId: string) {
        const queues = queuesByUser[userId];
        if (queues === undefined) {
          throw new Error(`The policy service does not know ${userId}`);
        }
        return queues;
      },
    },
  };
}

/** A complete Talvy app without a database table. The RPC and MCP tests share it. */
export function createServiceApp() {
  const services = createServices();

  const tickets = createSourceEntity({
    name: "tickets",
    description: "Support tickets",
    schema: z.object({
      id: z.string(),
      subject: z.string(),
      status: z.enum(["open", "closed"]),
      messages: z.array(z.object({ body: z.string() })),
    }),
    expose: ["id", "subject", "status"],
    filters: { status: ["eq"] },
    relations: { messages: { expose: ["body"], cardinality: "many", lazy: true } },
    scope: async (ctx: TalvyContext) => ({ queues: await services.policy.queuesOf(ctx.userId) }),
    source: {
      async query({ scope, where, limit, offset }) {
        const status = where.find((condition) => condition.field === "status")?.value;
        const { items, count } = await services.tickets.search({ queues: scope.queues, status, limit, offset });
        return { rows: items, totalCount: count };
      },
      byIds: ({ scope, ids }) => Promise.all(ids.map((id) => services.tickets.get(id, scope.queues))),
      async expand({ parentIds }) {
        const entries = parentIds.map(async (id) => [id, await services.messages.forTicket(id)] as const);
        return Object.fromEntries(await Promise.all(entries));
      },
    },
    actions: {
      close: defineAction({
        risk: "reversible",
        params: {},
        authorize: ({ ctx }) => ctx.roles.includes("agent"),
        execute: async ({ ids }) => {
          await Promise.all(ids.map((id) => services.tickets.close(id)));
        },
      }),
    },
  });

  const runtime = createTalvyRuntime({
    entities: [tickets],
    actions: {
      sendDigest: defineStandaloneAction({
        risk: "reversible",
        description: "Emails the open tickets to the team",
        params: { channel: z.enum(["email", "chat"]) },
        authorize: ({ ctx }) => ctx.roles.includes("agent"),
        execute: async ({ params }) => {
          services.digests.push(params.channel);
          return { sent: true };
        },
      }),
      purgeClosed: defineStandaloneAction({
        risk: "irreversible",
        params: {},
        authorize: ({ ctx }) => ctx.roles.includes("agent"),
        summarize: () => "Delete every closed ticket",
        execute: async () => ({ purged: await services.tickets.purgeClosed() }),
      }),
    },
    store: createMemorySessionStore(),
  });

  const contextFor = (userId: string): TalvyContext => ({
    tenantId: "acme",
    userId,
    sessionId: `session-${userId}`,
    roles: ["agent"],
  });

  return { runtime, services, contextFor };
}
