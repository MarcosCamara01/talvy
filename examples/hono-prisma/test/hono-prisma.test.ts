import { execFile, execFileSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { serve, type ServerType } from "@hono/node-server";
import type { TalvyContext } from "@talvy/core";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { createBillingApp } from "../src/app.js";
import { SESSION_COOKIE_NAME, signSessionToken, verifySessionToken } from "../src/auth.js";
import { createBillingPrismaClient, type BillingPrismaClient } from "../src/db/client.js";
import { seedBillingDatabase, type SeededBillingIds } from "../src/db/seed.js";

const execFileAsync = promisify(execFile);
const PACKAGE_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const SCHEMA_PATH = join(PACKAGE_DIR, "prisma", "schema.prisma");
const prismaBin = createRequire(import.meta.url).resolve("prisma/build/index.js");

const SIGNING_KEY = "test-hono-prisma-signing-key";

const northwindAdminCtx: TalvyContext = {
  tenantId: "ws_northwind",
  userId: "user_nadia",
  sessionId: "sess_nw_admin_1",
  roles: ["billing_admin"],
};

const northwindGuestCtx: TalvyContext = {
  tenantId: "ws_northwind",
  userId: "user_guest",
  sessionId: "sess_nw_guest_1",
  roles: ["guest"],
};

const solsticeAdminCtx: TalvyContext = {
  tenantId: "ws_solstice",
  userId: "user_omar",
  sessionId: "sess_sl_admin_1",
  roles: ["billing_admin"],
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
    entity: z.literal("invoices"),
    action: z.literal("voidInvoice"),
    summary: z.string(),
  }),
});

const confirmResponseSchema = z.object({
  result: z.object({
    status: z.literal("executed"),
    done: z.literal(true),
    receiptId: z.string().min(1),
    entity: z.literal("invoices"),
    action: z.literal("voidInvoice"),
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
let prisma: BillingPrismaClient;
let server: ServerType;
let baseUrl = "";
let seeded: SeededBillingIds;

beforeAll(async () => {
  tempDir = await mkdtemp(join(tmpdir(), "talvy-hono-prisma-"));
  const databaseUrl = `file:${join(tempDir, "billing.db")}`;

  await execFileAsync(
    process.execPath,
    [prismaBin, "db", "push", "--schema", SCHEMA_PATH, "--skip-generate"],
    {
      cwd: PACKAGE_DIR,
      env: { ...process.env, DATABASE_URL: databaseUrl },
    },
  );

  prisma = createBillingPrismaClient(databaseUrl);
  await prisma.$connect();
  seeded = await seedBillingDatabase(prisma);

  let resolvedBaseUrl = "";
  const app = createBillingApp({
    prisma,
    signingKey: SIGNING_KEY,
    get baseUrl() { return baseUrl; },
  });

  server = await new Promise<ServerType>((resolveServer) => {
    const started = serve(
      { fetch: app.fetch, port: 0, hostname: "127.0.0.1" },
      (info: AddressInfo) => {
        resolvedBaseUrl = `http://127.0.0.1:${info.port}`;
        resolveServer(started);
      },
    );
  });
  baseUrl = resolvedBaseUrl;
});

afterAll(async () => {
  if (server !== undefined) {
    await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
  }
  if (prisma !== undefined) {
    await prisma.$disconnect();
  }
  if (tempDir.length > 0) {
    await rm(tempDir, { recursive: true, force: true });
  }
});

describe("Hono + Prisma Talvy example", () => {
  it("requires a configured key for both signing and accepting sessions", () => {
    vi.stubEnv("SESSION_SIGNING_KEY", " ");
    try {
      expect(() => signSessionToken(northwindAdminCtx, "browser")).toThrow("SESSION_SIGNING_KEY");
      expect(verifySessionToken(signSessionToken(northwindAdminCtx, "browser", { signingKey: SIGNING_KEY }), "browser")).toBeNull();
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("loads the server modules with the same Node loader as the dev command", () => {
    execFileSync(process.execPath, ["--experimental-strip-types", "--input-type=module", "-e",
      'import "./src/app.ts"; import "./src/db/seed.ts";']);
  });

  it("keeps agent credentials out of human decisions and browser cookies out of MCP", async () => {
    const authorization = authHeaderFor(northwindAdminCtx);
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
      { cookie: cookieHeaderFor(northwindAdminCtx) });
    expect(mcp.status).toBe(401);
  });

  it("fails closed with 401 on unauthenticated MCP and confirmation requests", async () => {
    const mcpRes = await callMcp(baseUrl, {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "talvy_query", arguments: { entity: "invoices" } },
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
        params: { name: "talvy_query", arguments: { entity: "invoices" } },
      },
      { authorization: authHeaderFor(northwindGuestCtx) },
    );
    expect(guestRes.status).toBe(200);
    const guestEnvelope = toolCallEnvelopeSchema.parse(
      jsonRpcSuccessSchema.parse(await guestRes.json()).result,
    );
    expect(guestEnvelope.isError).toBe(true);
    expect(guestEnvelope.content[0]?.text).toContain("FORBIDDEN");

    const nwInvoicesRes = await callMcp(
      baseUrl,
      {
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: { name: "talvy_query", arguments: { entity: "invoices" } },
      },
      { authorization: authHeaderFor(northwindAdminCtx) },
    );
    expect(nwInvoicesRes.status).toBe(200);
    const rawInvoicesBody = await nwInvoicesRes.text();
    expect(rawInvoicesBody).not.toContain("billingSecret");
    expect(rawInvoicesBody).not.toContain("fixture-private-inv-");
    expect(rawInvoicesBody).not.toContain("taxIdHash");
    expect(rawInvoicesBody).not.toContain("taxhash-");
    expect(rawInvoicesBody).not.toContain("INV-SL-2001");

    const invoicesEnvelope = toolCallEnvelopeSchema.parse(
      jsonRpcSuccessSchema.parse(JSON.parse(rawInvoicesBody)).result,
    );
    expect(invoicesEnvelope.isError).not.toBe(true);
    const parsedInvoices = queryOutputSchema.parse(invoicesEnvelope.structuredContent);
    expect(parsedInvoices.count).toBe(2);
    const numberCol = parsedInvoices.cols.indexOf("number");
    expect(parsedInvoices.rows.map((row) => row[numberCol])).toEqual([
      "INV-NW-1001",
      "INV-NW-1002",
    ]);

    const nwCustomersRes = await callMcp(
      baseUrl,
      {
        jsonrpc: "2.0",
        id: 4,
        method: "tools/call",
        params: { name: "talvy_query", arguments: { entity: "customers" } },
      },
      { authorization: authHeaderFor(northwindAdminCtx) },
    );
    expect(nwCustomersRes.status).toBe(200);
    const rawCustomersBody = await nwCustomersRes.text();
    expect(rawCustomersBody).not.toContain("taxIdHash");
    expect(rawCustomersBody).not.toContain("taxhash-");
    expect(rawCustomersBody).not.toContain("finance@ada-logistics.example");
    expect(rawCustomersBody).not.toContain("Solstice Studio");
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
            entity: "invoices",
            ids: [seeded.northwindOpenInvoiceId],
            action: "voidInvoice",
            params: { reason: "Duplicate billing cycle" },
          },
        },
      },
      { authorization: authHeaderFor(northwindAdminCtx) },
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
    const move = async (tenantId: string) => await prisma.invoice.update({
      where: { id: seeded.northwindOpenInvoiceId }, data: { workspaceId: tenantId },
    });
    await move(solsticeAdminCtx.tenantId);
    try {
      const page = await fetch(`${baseUrl}/approvals/${confirmationId}`, {
        headers: { cookie: cookieHeaderFor(northwindAdminCtx) },
      });
      expect(page.status).toBe(409);
      expect(await page.text()).not.toContain("<talvy-card");
    } finally {
      await move(northwindAdminCtx.tenantId);
    }
  });

  it("refuses once from the same origin and reports the decision over MCP", async () => {
    const confirmationId = await stageAction();
    const url = `${baseUrl}/approvals/${confirmationId}`;
    const cookie = cookieHeaderFor(northwindAdminCtx);
    const refuse = (session: string, origin: string) => fetch(`${url}/refuse`, {
      method: "POST",
      headers: { cookie: session, origin },
    });
    expect((await refuse(cookie, "https://other.invalid")).status).toBe(403);
    expect((await refuse(cookieHeaderFor(solsticeAdminCtx), baseUrl)).status).toBe(404);
    expect(await (await fetch(url, { headers: { cookie } })).text()).toContain(">Refuse</button>");
    expect((await refuse(cookie, baseUrl)).status).toBe(200);
    const check = await callMcp(baseUrl, {
      jsonrpc: "2.0", id: 6, method: "tools/call",
      params: { name: "talvy_check", arguments: { confirmationId } },
    }, { authorization: authHeaderFor(northwindAdminCtx) });
    expect(await check.json()).toMatchObject({ result: { structuredContent: { status: "refused" } } });
    const replay = await fetch(`${baseUrl}/api/talvy/confirm`, {
      method: "POST", headers: { cookie, "content-type": "application/json" },
      body: JSON.stringify({ confirmationId }),
    });
    expect(replay.ok).toBe(false);
  });

  it("stages voidInvoice, rejects cross-tenant approval, executes once, and rejects replay", async () => {
    const confirmationId = await stageAction();

    const beforeConfirm = await prisma.invoice.findUnique({
      where: { id: seeded.northwindOpenInvoiceId },
    });
    expect(beforeConfirm?.status).toBe("open");

    const approvalDetailAsTenantA = await fetch(`${baseUrl}/approvals/${confirmationId}`, {
      headers: { cookie: cookieHeaderFor(northwindAdminCtx) },
    });
    expect(approvalDetailAsTenantA.status).toBe(200);
    const approvalDetailHtml = await approvalDetailAsTenantA.text();
    expect(approvalDetailHtml).toContain("<talvy-card");
    expect(approvalDetailHtml).toContain(confirmationId);
    expect(approvalDetailHtml).toContain("Duplicate billing cycle");
    expect(approvalDetailHtml).not.toContain("fixture-private-inv-");

    const approvalDetailUnauth = await fetch(`${baseUrl}/approvals/${confirmationId}`);
    expect(approvalDetailUnauth.status).toBe(401);

    const approvalDetailAsTenantB = await fetch(`${baseUrl}/approvals/${confirmationId}`, {
      headers: { cookie: cookieHeaderFor(solsticeAdminCtx) },
    });
    expect(approvalDetailAsTenantB.status).toBe(404);

    const crossTenantConfirm = await fetch(`${baseUrl}/approvals/${confirmationId}/approve`, {
      method: "POST",
      headers: {
        origin: baseUrl,
        cookie: cookieHeaderFor(solsticeAdminCtx),
      },
      body: JSON.stringify({ confirmationId }),
    });
    expect(crossTenantConfirm.status).toBe(404);

    const stillOpen = await prisma.invoice.findUnique({
      where: { id: seeded.northwindOpenInvoiceId },
    });
    expect(stillOpen?.status).toBe("open");

    const approveRes = await fetch(`${baseUrl}/approvals/${confirmationId}/approve`, {
      method: "POST",
      headers: {
        origin: baseUrl,
        cookie: cookieHeaderFor(northwindAdminCtx),
      },
      body: JSON.stringify({ confirmationId }),
    });
    expect(approveRes.status).toBe(200);
    const approved = confirmResponseSchema.parse(await approveRes.json());
    expect(approved.result.status).toBe("executed");

    const afterConfirm = await prisma.invoice.findUnique({
      where: { id: seeded.northwindOpenInvoiceId },
    });
    expect(afterConfirm?.status).toBe("void");

    const replayRes = await fetch(`${baseUrl}/approvals/${confirmationId}/approve`, {
      method: "POST",
      headers: {
        origin: baseUrl,
        cookie: cookieHeaderFor(northwindAdminCtx),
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
    expect(html).toContain('<talvy-card endpoint="/api/talvy" entity="invoices">');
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
