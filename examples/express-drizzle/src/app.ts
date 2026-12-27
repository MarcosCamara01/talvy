import { getRequestListener } from "@hono/node-server";
import {
  createTalvyFetchHandler,
  createTalvyWellKnownFetchHandler,
} from "@talvy/core/http";
import type { DrizzleSqliteDb } from "@talvy/drizzle";
import { createTalvyMcpHttpHandler } from "@talvy/mcp";
import express, { type Express } from "express";
import { createApprovalsRouter } from "./approvals.ts";
import { createSessionResolver, resolveExpressSession } from "./auth.ts";
import { getTalvyClientBundle } from "./client-bundle.ts";
import { createOpsRuntime } from "./talvy/runtime.ts";

export interface OpsAppConfig {
  readonly db: DrizzleSqliteDb;
  readonly baseUrl?: string;
  readonly signingKey?: string;
}

export function createOpsApp(config: OpsAppConfig): Express {
  const runtime = createOpsRuntime(config.db);
  const authConfig =
    config.signingKey !== undefined ? { signingKey: config.signingKey } : undefined;
  const baseUrl = () => (config.baseUrl ?? process.env["APP_URL"] ?? "http://127.0.0.1:3300").replace(
    /\/+$/u,
    "",
  );

  const talvyPages = createTalvyFetchHandler({
    runtime,
    getContext: createSessionResolver("browser", authConfig),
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
    name: "express-drizzle-ops",
    version: "0.1.0",
    runtime,
    getContext: createSessionResolver("mcp", authConfig),
    approvalUrl: (confirmationId) => `${baseUrl()}/approvals/${encodeURIComponent(confirmationId)}`,
  });

  const wellKnown = createTalvyWellKnownFetchHandler({
    getContext: createSessionResolver("browser", authConfig),
    runtime,
    name: "Operations API",
    endpoints: { rpc: "/api/talvy", mcp: "/api/mcp" },
  });

  const app = express();

  // Mount Fetch-based Talvy handlers before any body parser so request streams stay unread.
  app.use("/api/talvy", getRequestListener(talvyPages));
  app.all(
    "/api/mcp",
    getRequestListener((req) =>
      req.method === "POST" ? talvyMcp(req) : new Response(null, { status: 405 }),
    ),
  );
  app.get("/.well-known/talvy.json", getRequestListener(wellKnown));

  app.get("/health", (_req, res) => {
    res.json({ ok: true });
  });

  app.get("/assets/talvy-client.js", async (_req, res, next) => {
    try {
      const js = await getTalvyClientBundle();
      res
        .status(200)
        .setHeader("content-type", "text/javascript; charset=utf-8")
        .setHeader("cache-control", "public, max-age=300")
        .send(js);
    } catch (error) {
      next(error);
    }
  });

  app.use(
    "/approvals",
    createApprovalsRouter({
      runtime,
      getContext: (req) => resolveExpressSession(req, authConfig),
    }),
  );

  return app;
}
