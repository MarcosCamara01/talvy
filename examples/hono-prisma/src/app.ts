import {
  createTalvyFetchHandler,
  createTalvyWellKnownFetchHandler,
} from "@talvy/core/http";
import { createTalvyMcpHttpHandler } from "@talvy/mcp";
import { Hono } from "hono";
import { createApprovalsRouter } from "./approvals.ts";
import { createSessionResolver } from "./auth.ts";
import { getTalvyClientBundle } from "./client-bundle.ts";
import type { BillingPrismaClient } from "./db/client.ts";
import { createBillingRuntime } from "./talvy/runtime.ts";

export interface BillingAppConfig {
  readonly prisma: BillingPrismaClient;
  readonly baseUrl?: string;
  readonly signingKey?: string;
}

export function createBillingApp(config: BillingAppConfig): Hono {
  const runtime = createBillingRuntime(config.prisma);
  const authConfig = config.signingKey !== undefined ? { signingKey: config.signingKey } : undefined;
  const getContext = createSessionResolver("browser", authConfig);
  const baseUrl = () => (config.baseUrl ?? process.env["APP_URL"] ?? "http://127.0.0.1:3200").replace(
    /\/+$/u,
    "",
  );

  const talvyPages = createTalvyFetchHandler({
    runtime,
    getContext,
    afterActionCard: async (ctx, entity) => {
      const refreshed = await runtime.query(
        ctx,
        entity,
        {},
        { actor: "human", recordUiEvent: false },
      );
      return refreshed.card;
    },
  });

  const talvyMcp = createTalvyMcpHttpHandler({
    name: "hono-prisma-billing",
    version: "0.1.0",
    runtime,
    getContext: createSessionResolver("mcp", authConfig),
    approvalUrl: (confirmationId) => `${baseUrl()}/approvals/${encodeURIComponent(confirmationId)}`,
  });

  const wellKnown = createTalvyWellKnownFetchHandler({
    getContext,
    runtime,
    name: "Billing API",
    endpoints: { rpc: "/api/talvy", mcp: "/api/mcp" },
  });

  const app = new Hono();

  app.get("/health", (c) => c.json({ ok: true }));
  app.get("/.well-known/talvy.json", (c) => wellKnown(c.req.raw));

  app.get("/assets/talvy-client.js", async (c) => {
    const js = await getTalvyClientBundle();
    return c.body(js, 200, {
      "content-type": "text/javascript; charset=utf-8",
      "cache-control": "public, max-age=300",
    });
  });

  app.all("/api/talvy/*", (c) => talvyPages(c.req.raw));
  app.all("/api/mcp", (c) =>
    c.req.method === "POST" ? talvyMcp(c.req.raw) : c.body(null, 405),
  );

  app.route("/approvals", createApprovalsRouter({ runtime, getContext }));

  return app;
}
