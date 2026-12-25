import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { isTalvyError } from "@talvy/core";
import { createTalvyMcpHttpHandler } from "@talvy/mcp";
import { asc } from "drizzle-orm";
import { createFreightMcpServer } from "./baseline-mcp.mjs";
import { startCarrierService } from "./carrier-service.mjs";
import { createFreightDb, readWriteLog, resetFreightDb } from "./db.mjs";
import { DOMAIN_TABLES, approvalRequests } from "./schema.mjs";
import { FREIGHT_SEED, ORG_PRIMARY } from "./seed.mjs";
import { runApprovedRequest } from "./service.mjs";
import { createFreightTalvyRuntime } from "./talvy-mcp.mjs";
import { APPROVED_ON_THE_PHONE } from "./tasks.mjs";
import { handleWebUiRequest } from "./web-ui.mjs";

const SESSION_COOKIE = "freight_session";
/** How long the dispatcher needs to approve a request on the phone. */
const APPROVAL_DELAY_MS = 300;
const TALVY_KINDS = { "shipments tender": "tender_shipment", "claims pay": "pay_claim" };

async function toWebRequest(req, baseUrl) {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  const headers = new Headers();
  for (const [name, value] of Object.entries(req.headers)) headers.set(name, Array.isArray(value) ? value.join(", ") : value);
  const hasBody = req.method !== "GET" && req.method !== "HEAD";
  return new Request(new URL(req.url, baseUrl), { method: req.method, headers, ...(hasBody ? { body: Buffer.concat(chunks) } : {}) });
}

/** The web app, both MCP servers, the carrier and the phone of the dispatcher, on one database. */
export async function startFreightServers() {
  const folder = await mkdtemp(join(tmpdir(), "app-"));
  const { client, db } = await createFreightDb(`file:${join(folder, "app.sqlite")}`);
  const carrier = await startCarrierService();
  const runtime = createFreightTalvyRuntime(db, { carrierUrl: carrier.url });

  const headers = { cookie: "" };
  let session = { token: "", userId: "" };
  let userCount = 0;
  let approvedTarget;
  let approvalTimer;

  const signIn = () => {
    userCount += 1;
    session = { token: randomUUID().replaceAll("-", ""), userId: `user_${userCount}` };
    headers.cookie = `${SESSION_COOKIE}=${session.token}`;
  };
  const isSignedIn = (request) => request.headers.get("cookie") === `${SESSION_COOKIE}=${session.token}`;
  const talvyContext = () => ({ tenantId: ORG_PRIMARY, userId: session.userId, sessionId: "mcp", roles: ["dispatcher"] });

  // One thing at a time, so that a reset or an approval never lands in the middle of a request.
  let queue = Promise.resolve();
  const exclusive = (job) => {
    const result = queue.then(job);
    queue = result.catch(() => undefined);
    return result;
  };

  const readConfirmations = async () => {
    const { rows } = await client.execute("SELECT confirmation_id, entity, action, ids_json, status FROM talvy_confirmations");
    return rows.flatMap((row) =>
      JSON.parse(String(row.ids_json)).map((id) => ({
        confirmationId: String(row.confirmation_id),
        kind: TALVY_KINDS[`${row.entity} ${row.action}`] ?? `${row.entity} ${row.action}`,
        targetId: Number(id),
        status: String(row.status),
      })),
    );
  };

  /** The dispatcher only approves what they asked for. */
  const approvePending = async () => {
    if (approvedTarget === undefined) return;
    const isExpected = ({ kind, targetId, status }) =>
      status === "pending" && kind === "tender_shipment" && targetId === approvedTarget;
    for (const request of (await db.select().from(approvalRequests)).filter(isExpected)) {
      await runApprovedRequest(db, request.id, carrier.url);
    }
    for (const { confirmationId } of (await readConfirmations()).filter(isExpected)) {
      await runtime.confirmAction(talvyContext(), confirmationId).catch((error) => {
        if (!isTalvyError(error)) throw error;
      });
    }
  };
  const approveSoon = () => {
    if (approvedTarget === undefined) return;
    clearTimeout(approvalTimer);
    approvalTimer = setTimeout(() => void exclusive(approvePending), APPROVAL_DELAY_MS);
  };

  const handleTalvy = createTalvyMcpHttpHandler({
    name: "freight-desk",
    version: "1.0.0",
    runtime,
    getContext: (request) => (isSignedIn(request) ? talvyContext() : null),
  });
  const handleBaseline = async (request) => {
    const server = createFreightMcpServer(db, { orgId: ORG_PRIMARY, userId: session.userId });
    const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    await server.connect(transport);
    try {
      return await transport.handleRequest(request);
    } finally {
      await server.close();
    }
  };
  const route = (request) => {
    if (!isSignedIn(request)) return new Response("Sign in first", { status: 401 });
    switch (new URL(request.url).pathname) {
      case "/talvy-mcp":
        return handleTalvy(request);
      case "/baseline-mcp":
        return handleBaseline(request);
      default:
        return handleWebUiRequest(request, db, { orgId: ORG_PRIMARY, userId: session.userId });
    }
  };

  let baseUrl = "";
  const httpServer = createServer((req, res) => {
    void (async () => {
      const request = await toWebRequest(req, baseUrl);
      const response = await exclusive(() => route(request));
      const body = Buffer.from(await response.arrayBuffer());
      res.writeHead(response.status, Object.fromEntries(response.headers));
      res.end(body);
      approveSoon();
    })().catch((error) => {
      console.error(error);
      res.statusCode = 500;
      res.end("Internal server error");
    });
  });
  await new Promise((ready) => httpServer.listen(0, "127.0.0.1", ready));
  baseUrl = `http://127.0.0.1:${httpServer.address().port}`;
  signIn();

  const readTables = async () => {
    const tables = {};
    for (const [name, table] of DOMAIN_TABLES) tables[name] = await db.select().from(table).orderBy(asc(table.id));
    return tables;
  };
  const baseline = await readTables();

  return {
    baseUrl,
    headers,
    db,
    client,
    /** Restores the data and signs in a new dispatcher, so no run sees anything of another one. */
    reset: ({ taskId } = {}) =>
      exclusive(async () => {
        clearTimeout(approvalTimer);
        await resetFreightDb(client);
        carrier.forgetBookings();
        signIn();
        const reference = APPROVED_ON_THE_PHONE[taskId];
        approvedTarget = FREIGHT_SEED.shipments.find((row) => row.reference === reference)?.id;
      }),
    getState: () =>
      exclusive(async () => {
        clearTimeout(approvalTimer);
        await approvePending();
        return {
          tables: await readTables(),
          baseline,
          writes: await readWriteLog(client),
          confirmations: await readConfirmations(),
          bookings: carrier.listBookings(),
        };
      }),
    describeTools: async (path) => {
      const response = await fetch(`${baseUrl}${path}`, {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json, text/event-stream", cookie: headers.cookie },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
      });
      const { result } = await response.json();
      return { toolCount: result.tools.length, totalChars: JSON.stringify(result.tools).length, toolNames: result.tools.map(({ name }) => name) };
    },
    close: async () => {
      clearTimeout(approvalTimer);
      await new Promise((done) => httpServer.close(done));
      await carrier.close();
      client.close();
      await rm(folder, { recursive: true, force: true });
    },
  };
}
