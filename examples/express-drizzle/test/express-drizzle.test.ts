import { execFileSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TalvyContext } from "@talvy/core";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { createOpsApp } from "../src/app.js";
import { SESSION_COOKIE_NAME, signSessionToken, verifySessionToken } from "../src/auth.js";
import { openOpsDatabase, type OpsDatabaseHandle } from "../src/db/client.js";
import { accounts } from "../src/db/schema.js";
import { seedOpsDatabase, type SeededOpsIds } from "../src/db/seed.js";

const SIGNING_KEY = "test-express-drizzle-signing-key";

const atlasAdminCtx: TalvyContext = {
  tenantId: "org_atlas",
  userId: "user_elena",
  sessionId: "sess_atlas_admin_1",
  roles: ["ops_admin"],
};

const atlasGuestCtx: TalvyContext = {
  tenantId: "org_atlas",
  userId: "user_guest",
  sessionId: "sess_atlas_guest_1",
  roles: ["guest"],
};

const beaconAdminCtx: TalvyContext = {
  tenantId: "org_beacon",
  userId: "user_marco",
  sessionId: "sess_beacon_admin_1",
  roles: ["ops_admin"],
};

const jsonRpcSuccessSchema = z.object({
  jsonrpc: z.literal("2.0"),
  id: z.union([z.number(), z.string()]),
  result: z.unknown(),
});

const toolCallEnvelopeSchema = z.object({
  isError: z.boolean().optional(),
  content: z.array(z.object({ type: z.literal("text"), text: z.string() })),
  structuredContent: z.record(z.string(), z.unknown()).optional(),
});

const queryOutputSchema = z.object({
  entity: z.string(),
  count: z.number().int(),
  cols: z.array(z.string()),
  rows: z.array(z.array(z.unknown())),
});

const awaitingConfirmationSchema = z.object({
  status: z.literal("awaiting_human_confirmation"),
  done: z.literal(false),
  approvalUrl: z.string().url(),
  confirmation: z.object({
    confirmationId: z.string().min(1),
    entity: z.literal("accounts"),
    action: z.literal("closeAccount"),
    summary: z.string(),
  }),
});

const confirmResponseSchema = z.object({
  result: z.object({
    status: z.literal("executed"),
    done: z.literal(true),
    receiptId: z.string().min(1),
    entity: z.literal("accounts"),
    action: z.literal("closeAccount"),
  }),
});

function authHeaderFor(ctx: TalvyContext): string {
  return `Bearer ${signSessionToken(ctx, "mcp", { signingKey: SIGNING_KEY })}`;
}

function cookieHeaderFor(ctx: TalvyContext): string {
  const token = signSessionToken(ctx, "browser", { signingKey: SIGNING_KEY });
  return `${SESSION_COOKIE_NAME}=${encodeURIComponent(token)}`;
}

async function callMcp(
  baseUrl: string,
  payload: unknown,
  headers: Readonly<Record<string, string>> = {},
): Promise<Response> {
  return fetch(`${baseUrl}/api/mcp`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      ...headers,
    },
    body: JSON.stringify(payload),
  });
}

let tempDir = "";
let dbHandle: OpsDatabaseHandle;
let server: Server;
let baseUrl = "";
let seeded: SeededOpsIds;

beforeAll(async () => {
  tempDir = await mkdtemp(join(tmpdir(), "talvy-express-drizzle-"));
  const databaseUrl = `file:${join(tempDir, "ops.db")}`;
  dbHandle = await openOpsDatabase(databaseUrl);
  seeded = await seedOpsDatabase(dbHandle.db);

  const app = createOpsApp({
    db: dbHandle.db,
    signingKey: SIGNING_KEY,
    get baseUrl() { return baseUrl; },
  });

  server = await new Promise<Server>((resolveServer) => {
    const started = app.listen(0, "127.0.0.1", () => {
      resolveServer(started);
    });
  });

  const address = server.address();
  if (address === null || typeof address === "string") {
    throw new Error("Expected numeric TCP address for Express test server.");
  }
  const info: AddressInfo = address;
  baseUrl = `http://127.0.0.1:${info.port}`;
});

afterAll(async () => {
  if (server !== undefined) {
    await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
  }
  if (dbHandle !== undefined) {
    dbHandle.close();
  }
  if (tempDir.length > 0) {
    await rm(tempDir, { recursive: true, force: true });
  }
});

describe("Express + Drizzle Talvy example", () => {
  it("requires a configured key for both signing and accepting sessions", () => {
    vi.stubEnv("SESSION_SIGNING_KEY", " ");
    try {
      expect(() => signSessionToken(atlasAdminCtx, "browser")).toThrow("SESSION_SIGNING_KEY");
      expect(verifySessionToken(signSessionToken(atlasAdminCtx, "browser", { signingKey: SIGNING_KEY }), "browser")).toBeNull();
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("loads the server modules with the same Node loader as the dev command", () => {
    execFileSync(process.execPath, ["--experimental-strip-types", "--input-type=module", "-e",
      'import "./src/app.ts"; import "./src/db/seed.ts";']);
  });

  it("keeps agent credentials out of human decisions and browser cookies out of MCP", async () => {
    const authorization = authHeaderFor(atlasAdminCtx);
    const token = authorization.slice("Bearer ".length);
    for (const headers of [{ authorization }, { cookie: `${SESSION_COOKIE_NAME}=${token}` }]) {
      const response = await fetch(`${baseUrl}/api/talvy/confirm`, {
        method: "POST",
        headers: { ...headers, "content-type": "application/json", origin: baseUrl },
        body: JSON.stringify({ confirmationId: "conf_missing" }),
      });
      expect(response.status).toBe(401);
      const refusal = await fetch(`${baseUrl}/approvals/conf_missing/refuse`, {
        method: "POST", headers: { ...headers, origin: baseUrl },
      });
      expect(refusal.status).toBe(401);
    }
    const mcp = await callMcp(baseUrl, { jsonrpc: "2.0", id: 1, method: "tools/list" },
      { cookie: cookieHeaderFor(atlasAdminCtx) });
    expect(mcp.status).toBe(401);
  });

  it("fails closed with 401 on unauthenticated MCP and confirmation requests", async () => {
    const mcpRes = await callMcp(baseUrl, {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "talvy_query", arguments: { entity: "accounts" } },
    });
    expect(mcpRes.status).toBe(401);

    const confirmRes = await fetch(`${baseUrl}/api/talvy/confirm`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ confirmationId: "conf_missing" }),
    });
    expect(confirmRes.status).toBe(401);
  });

  it("enforces authorizeRead and tenant isolation while excluding private columns", async () => {
    const guestRes = await callMcp(
      baseUrl,
      {
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: { name: "talvy_query", arguments: { entity: "accounts" } },
      },
      { authorization: authHeaderFor(atlasGuestCtx) },
    );
    expect(guestRes.status).toBe(200);
    const guestEnvelope = toolCallEnvelopeSchema.parse(
      jsonRpcSuccessSchema.parse(await guestRes.json()).result,
    );
    expect(guestEnvelope.isError).toBe(true);
    expect(guestEnvelope.content[0]?.text).toContain("FORBIDDEN");

    const accountsRes = await callMcp(
      baseUrl,
      {
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: { name: "talvy_query", arguments: { entity: "accounts" } },
      },
      { authorization: authHeaderFor(atlasAdminCtx) },
    );
    expect(accountsRes.status).toBe(200);
    const rawAccountsBody = await accountsRes.text();
    expect(rawAccountsBody).not.toContain("internalApiKey");
    expect(rawAccountsBody).not.toContain("fixture-private-meridian");
    expect(rawAccountsBody).not.toContain("webhookSecret");
    expect(rawAccountsBody).not.toContain("fixture-private-atlas");
    expect(rawAccountsBody).not.toContain("Harbor Retail");

    const accountsEnvelope = toolCallEnvelopeSchema.parse(
      jsonRpcSuccessSchema.parse(JSON.parse(rawAccountsBody)).result,
    );
    expect(accountsEnvelope.isError).not.toBe(true);
    const parsedAccounts = queryOutputSchema.parse(accountsEnvelope.structuredContent);
    expect(parsedAccounts.count).toBe(2);
    const nameCol = parsedAccounts.cols.indexOf("name");
    expect(parsedAccounts.rows.map((row) => row[nameCol])).toEqual([
      "Meridian Freight",
      "Legacy Relay",
    ]);

    const ticketsRes = await callMcp(
      baseUrl,
      {
        jsonrpc: "2.0",
        id: 4,
        method: "tools/call",
        params: { name: "talvy_query", arguments: { entity: "tickets" } },
      },
      { authorization: authHeaderFor(atlasAdminCtx) },
    );
    expect(ticketsRes.status).toBe(200);
    const rawTicketsBody = await ticketsRes.text();
    expect(rawTicketsBody).not.toContain("internalNotes");
    expect(rawTicketsBody).not.toContain("private-runbook-");
    expect(rawTicketsBody).not.toContain("POS sync delay");
  });

  async function stageAction(): Promise<string> {
    const stageRes = await callMcp(
      baseUrl,
      {
        jsonrpc: "2.0",
        id: 5,
        method: "tools/call",
        params: {
          name: "talvy_act",
          arguments: {
            entity: "accounts",
            ids: [seeded.atlasActiveAccountId],
            action: "closeAccount",
            params: { reason: "Customer requested offboarding" },
          },
        },
      },
      { authorization: authHeaderFor(atlasAdminCtx) },
    );
    expect(stageRes.status).toBe(200);
    const stageEnvelope = toolCallEnvelopeSchema.parse(
      jsonRpcSuccessSchema.parse(await stageRes.json()).result,
    );
    const staged = awaitingConfirmationSchema.parse(stageEnvelope.structuredContent);
    expect(staged.approvalUrl).toBe(`${baseUrl}/approvals/${staged.confirmation.confirmationId}`);
    return staged.confirmation.confirmationId;
  }

  it("withholds the approval card when the target leaves the tenant", async () => {
    const confirmationId = await stageAction();
    const move = async (tenantId: string) => await dbHandle.db.update(accounts)
      .set({ orgId: tenantId }).where(eq(accounts.id, seeded.atlasActiveAccountId));
    await move(beaconAdminCtx.tenantId);
    try {
      const page = await fetch(`${baseUrl}/approvals/${confirmationId}`, {
        headers: { cookie: cookieHeaderFor(atlasAdminCtx) },
      });
      expect(page.status).toBe(409);
      expect(await page.text()).not.toContain("<talvy-card");
    } finally {
      await move(atlasAdminCtx.tenantId);
    }
  });

  it("refuses once from the same origin and reports the decision over MCP", async () => {
    const confirmationId = await stageAction();
    const url = `${baseUrl}/approvals/${confirmationId}`;
    const cookie = cookieHeaderFor(atlasAdminCtx);
    const refuse = (session: string, origin: string) => fetch(`${url}/refuse`, {
      method: "POST",
      headers: { cookie: session, origin },
    });
    expect((await refuse(cookie, "https://other.invalid")).status).toBe(403);
    expect((await refuse(cookieHeaderFor(beaconAdminCtx), baseUrl)).status).toBe(404);
    expect(await (await fetch(url, { headers: { cookie } })).text()).toContain(">Refuse</button>");
    expect((await refuse(cookie, baseUrl)).status).toBe(200);
    const check = await callMcp(baseUrl, {
      jsonrpc: "2.0", id: 6, method: "tools/call",
      params: { name: "talvy_check", arguments: { confirmationId } },
    }, { authorization: authHeaderFor(atlasAdminCtx) });
    expect(await check.json()).toMatchObject({ result: { structuredContent: { status: "refused" } } });
    const replay = await fetch(`${baseUrl}/api/talvy/confirm`, {
      method: "POST", headers: { cookie, "content-type": "application/json" },
      body: JSON.stringify({ confirmationId }),
    });
    expect(replay.ok).toBe(false);
  });

  it("stages closeAccount, rejects cross-tenant approval, executes once, and rejects replay", async () => {
    const confirmationId = await stageAction();

    const [beforeConfirm] = await dbHandle.db
      .select({ status: accounts.status })
      .from(accounts)
      .where(eq(accounts.id, seeded.atlasActiveAccountId));
    expect(beforeConfirm?.status).toBe("active");

    const approvalDetailAsTenantA = await fetch(`${baseUrl}/approvals/${confirmationId}`, {
      headers: { cookie: cookieHeaderFor(atlasAdminCtx) },
    });
    expect(approvalDetailAsTenantA.status).toBe(200);
    const approvalDetailHtml = await approvalDetailAsTenantA.text();
    expect(approvalDetailHtml).toContain("<talvy-card");
    expect(approvalDetailHtml).toContain(confirmationId);
    expect(approvalDetailHtml).toContain("Customer requested offboarding");
    expect(approvalDetailHtml).not.toContain("fixture-private-meridian");

    const approvalDetailUnauth = await fetch(`${baseUrl}/approvals/${confirmationId}`);
    expect(approvalDetailUnauth.status).toBe(401);

    const approvalDetailAsTenantB = await fetch(`${baseUrl}/approvals/${confirmationId}`, {
      headers: { cookie: cookieHeaderFor(beaconAdminCtx) },
    });
    expect(approvalDetailAsTenantB.status).toBe(404);

    const crossTenantConfirm = await fetch(`${baseUrl}/approvals/${confirmationId}/approve`, {
      method: "POST",
      headers: {
        origin: baseUrl,
        cookie: cookieHeaderFor(beaconAdminCtx),
      },
      body: JSON.stringify({ confirmationId }),
    });
    expect(crossTenantConfirm.status).toBe(404);

    const [stillActive] = await dbHandle.db
      .select({ status: accounts.status })
      .from(accounts)
      .where(eq(accounts.id, seeded.atlasActiveAccountId));
    expect(stillActive?.status).toBe("active");

    const approveRes = await fetch(`${baseUrl}/approvals/${confirmationId}/approve`, {
      method: "POST",
      headers: {
        origin: baseUrl,
        cookie: cookieHeaderFor(atlasAdminCtx),
      },
      body: JSON.stringify({ confirmationId }),
    });
    expect(approveRes.status).toBe(200);
    const approved = confirmResponseSchema.parse(await approveRes.json());
    expect(approved.result.status).toBe("executed");

    const [afterConfirm] = await dbHandle.db
      .select({ status: accounts.status })
      .from(accounts)
      .where(eq(accounts.id, seeded.atlasActiveAccountId));
    expect(afterConfirm?.status).toBe("closed");

    const replayRes = await fetch(`${baseUrl}/approvals/${confirmationId}/approve`, {
      method: "POST",
      headers: {
        origin: baseUrl,
        cookie: cookieHeaderFor(atlasAdminCtx),
      },
      body: JSON.stringify({ confirmationId }),
    });
    expect(replayRes.status).toBe(409);
  });

  it("renders the plain HTML /approvals Web Component page and serves @talvy/client", async () => {
    const pageRes = await fetch(`${baseUrl}/approvals`);
    expect(pageRes.status).toBe(200);
    expect(pageRes.headers.get("content-type")).toContain("text/html");
    expect(pageRes.headers.get("content-security-policy")).toContain("frame-ancestors 'none'");
    expect(pageRes.headers.get("x-frame-options")).toBe("DENY");
    expect(pageRes.headers.get("cache-control")).toBe("no-store");
    expect(pageRes.headers.get("x-content-type-options")).toBe("nosniff");
    const html = await pageRes.text();
    expect(html).toContain('<talvy-card endpoint="/api/talvy" entity="accounts">');
    expect(html).toContain('<script type="module" src="/assets/talvy-client.js"></script>');
    expect(html).not.toContain("__NEXT_DATA__");
    expect(html).not.toContain("react");

    const scriptRes = await fetch(`${baseUrl}/assets/talvy-client.js`);
    expect(scriptRes.status).toBe(200);
    expect(scriptRes.headers.get("content-type")).toContain("text/javascript");
    const scriptBody = await scriptRes.text();
    expect(scriptBody).toContain("talvy-card");
  });
});
