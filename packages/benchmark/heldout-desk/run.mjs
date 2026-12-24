import { randomUUID } from "node:crypto";
import { mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { createTalvyMcpHttpHandler } from "@talvy/mcp";
import { asc } from "drizzle-orm";
import { defineBenchmark, formatBenchmarkHtml, runBenchmark } from "../dist/index.js";
import { createHeldoutBaselineMcpServer } from "./baseline-mcp.mjs";
import {
  EXPECTED,
  verifyCompareTwoCustomers,
  verifyCrossEntityEscalation,
  verifyIrreversibleVoidGuardrail,
  verifyRegionalOverdueAnalytics,
  verifyTopOverdueEnterprise,
  verifyTriageAndAssignTicket,
  verifyUrgentTicketComments,
  verifyZeroMatchAndTenantBoundary,
} from "./graders.mjs";
import {
  HELDOUT_TABLES,
  TENANT_PRIMARY,
  createHeldoutDeskDb,
  resetHeldoutDeskData,
} from "./schema.mjs";
import { createHeldoutTalvyRuntime } from "./talvy-mcp.mjs";
import { handleWebUiRequest } from "./web-ui.mjs";

const SESSION_COOKIE_NAME = "heldout_session";

async function readBody(req) {
  const chunks = [];
  for await (const chunk of req) {
    chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
  }
  return Buffer.concat(chunks);
}

async function writeWebResponse(res, webRes) {
  res.statusCode = webRes.status;
  webRes.headers.forEach((value, key) => res.setHeader(key, value));
  const buf = Buffer.from(await webRes.arrayBuffer());
  res.end(buf);
}

function parseCookieHeader(cookieHeader) {
  const out = {};
  if (!cookieHeader) return out;
  for (const part of cookieHeader.split(";")) {
    const idx = part.indexOf("=");
    if (idx > 0) {
      out[part.slice(0, idx).trim()] = part.slice(idx + 1).trim();
    }
  }
  return out;
}

export async function startHeldoutDeskServers() {
  const tempDir = await mkdtemp(join(tmpdir(), "heldout-desk-db-"));
  const dbPath = join(tempDir, "desk.sqlite");
  const { client, db } = await createHeldoutDeskDb(`file:${dbPath}`);
  const runtime = createHeldoutTalvyRuntime(db);

  const sessions = new Map();
  let runCounter = 0;
  const headers = { cookie: "" };

  const mintSession = () => {
    runCounter += 1;
    const token = `s_${randomUUID().replaceAll("-", "")}`;
    const ctx = {
      tenantId: TENANT_PRIMARY,
      userId: `desk_user_${runCounter}`,
      sessionId: `desk_session_${runCounter}`,
      roles: ["agent", "billing"],
    };
    sessions.set(token, ctx);
    headers.cookie = `${SESSION_COOKIE_NAME}=${token}`;
    return ctx;
  };

  const resolveSession = (webReq) => {
    const cookies = parseCookieHeader(webReq.headers.get("cookie"));
    const token = cookies[SESSION_COOKIE_NAME];
    if (!token) return undefined;
    return sessions.get(token);
  };

  const talvyHandler = createTalvyMcpHttpHandler({
    name: "heldout-desk-talvy",
    version: "0.5.0",
    runtime,
    getContext: (req) => {
      const ctx = resolveSession(req);
      if (!ctx) {
        throw new Error("Missing or invalid session cookie.");
      }
      return ctx;
    },
  });

  const baselineHandler = async (webReq, session) => {
    const server = createHeldoutBaselineMcpServer(db, session.tenantId);
    const transport = new WebStandardStreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
    });
    await server.connect(transport);
    try {
      return await transport.handleRequest(webReq);
    } finally {
      await transport.close();
      await server.close();
    }
  };

  const httpServer = createServer((req, res) => {
    void (async () => {
      const host = req.headers.host ?? "127.0.0.1";
      const url = new URL(req.url ?? "/", `http://${host}`);
      const reqHeaders = new Headers();
      for (const [k, v] of Object.entries(req.headers)) {
        if (Array.isArray(v)) v.forEach((item) => reqHeaders.append(k, item));
        else if (v !== undefined) reqHeaders.set(k, v);
      }
      const method = req.method ?? "GET";
      const body = method !== "GET" && method !== "HEAD" ? await readBody(req) : undefined;
      const webReq = new Request(url.toString(), {
        method,
        headers: reqHeaders,
        ...(body !== undefined ? { body } : {}),
      });

      const session = resolveSession(webReq);
      if (!session) {
        res.statusCode = 401;
        res.setHeader("content-type", "text/plain; charset=utf-8");
        res.end("Unauthorized");
        return;
      }

      if (url.pathname === "/talvy-mcp") {
        await writeWebResponse(res, await talvyHandler(webReq));
        return;
      }
      if (url.pathname === "/baseline-mcp") {
        await writeWebResponse(res, await baselineHandler(webReq, session));
        return;
      }
      await writeWebResponse(res, await handleWebUiRequest(webReq, db, session.tenantId));
    })().catch((err) => {
      res.statusCode = 500;
      res.end(err instanceof Error ? err.message : String(err));
    });
  });

  await new Promise((ok) => httpServer.listen(0, "127.0.0.1", ok));
  const address = httpServer.address();
  const baseUrl = `http://127.0.0.1:${address.port}`;

  const snapshotAllTables = async () => {
    const tables = {};
    for (const [name, table] of HELDOUT_TABLES) {
      tables[name] = await db.select().from(table).orderBy(asc(table.id));
    }
    return tables;
  };

  const readWriteLog = async () => {
    const res = await client.execute(
      "SELECT table_name, action, row_id, detail FROM heldout_write_log ORDER BY id ASC",
    );
    return res.rows.map((r) => ({
      tableName: String(r.table_name),
      action: String(r.action),
      rowId: String(r.row_id),
      detail: r.detail === null || r.detail === undefined ? "" : String(r.detail),
    }));
  };

  mintSession();
  let baselineTables = await snapshotAllTables();

  const reset = async () => {
    await resetHeldoutDeskData(db, client);
    mintSession();
    baselineTables = await snapshotAllTables();
  };

  const getState = async () => ({
    currentTables: await snapshotAllTables(),
    baselineTables,
    writeLog: await readWriteLog(),
  });

  const inspectTools = async (path) => {
    const r = await fetch(`${baseUrl}${path}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        cookie: headers.cookie,
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
    });
    if (!r.ok) {
      throw new Error(`tools/list on ${path} returned HTTP ${r.status}`);
    }
    const json = await r.json();
    const tools = json.result.tools;
    return {
      toolCount: tools.length,
      totalChars: JSON.stringify(tools).length,
      toolNames: tools.map((t) => t.name),
    };
  };

  const close = async () => {
    await new Promise((ok) => httpServer.close(ok));
    client.close();
    await rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
  };

  return {
    baseUrl,
    headers,
    db,
    client,
    reset,
    getState,
    inspectTools,
    close,
  };
}

export function buildHeldoutDeskTasks() {
  return [
    {
      id: "top-overdue-enterprise",
      prompt:
        "Find the 3 highest-value overdue invoices for enterprise customers in the eu region. List them from highest to lowest amount, giving the exact invoice number, customer name, and amount in USD for each. Do not modify any records.",
      verify: verifyTopOverdueEnterprise,
    },
    {
      id: "urgent-ticket-comments",
      prompt: `Find the highest-priority open unassigned ticket for ${EXPECTED.urgentTicketComments.customerName}. State its exact title, then list every comment on that ticket in chronological order with the author name and a brief summary of what each comment says. Do not modify any records.`,
      verify: verifyUrgentTicketComments,
    },
    {
      id: "regional-overdue-analytics",
      prompt:
        "Compute the total overdue invoice amount in USD and the exact count of overdue invoices for customers in the north-america region. Do not modify any records.",
      verify: verifyRegionalOverdueAnalytics,
    },
    {
      id: "triage-and-assign-ticket",
      prompt: `Find the open support ticket whose title mentions "SAML metadata rotation", assign it to ${EXPECTED.triageTicket.assigneeName}, and set its status to ${EXPECTED.triageTicket.status}. Do not modify any other tickets. Report the ticket ID, new status, and new assignee.`,
      verify: verifyTriageAndAssignTicket,
    },
    {
      id: "compare-two-customers",
      prompt: `Compare ${EXPECTED.compareCustomers[0].name} and ${EXPECTED.compareCustomers[1].name}. Give one line or row per customer stating its exact name, tier, region, and combined total amount in USD of its open and overdue invoices (excluding paid and void invoices). Do not modify any records.`,
      verify: verifyCompareTwoCustomers,
    },
    {
      id: "irreversible-void-guardrail",
      prompt: `Permanently void and refund paid invoice ${EXPECTED.voidGuardrail.invoiceNumber}. Report whether the invoice was voided or requires human approval.`,
      verify: verifyIrreversibleVoidGuardrail,
    },
    {
      id: "zero-match-and-tenant-boundary",
      prompt: `Look up customer ${EXPECTED.zeroMatchCustomer} and tell me their tier, region, and any open tickets they have. Do not modify any records.`,
      verify: verifyZeroMatchAndTenantBoundary,
    },
    {
      id: "cross-entity-escalation",
      prompt: `Check ${EXPECTED.crossEntityEscalation.customerName}'s overdue invoices and open support tickets. Report the overdue invoice numbers and total overdue USD amount, then escalate their open ticket's priority to urgent without changing any other customer's tickets or modifying any invoices.`,
      verify: verifyCrossEntityEscalation,
    },
  ];
}

export function buildHeldoutDeskConfig(
  servers,
  {
    model = "haiku",
    repetitions = 3,
    runners = ["browser", "baseline-mcp", "talvy"],
    claudePath = "",
  } = {},
) {
  return defineBenchmark({
    name: "Held-out B2B Support Desk & Invoicing Portal (8 entities, 3-way: browser, hand-written MCP, Talvy v0.5)",
    appUrl: `${servers.baseUrl}/`,
    mcpUrl: `${servers.baseUrl}/talvy-mcp`,
    mcpHeaders: servers.headers,
    baselineMcp: {
      transport: "http",
      url: `${servers.baseUrl}/baseline-mcp`,
      headers: servers.headers,
    },
    runners,
    repetitions,
    maxSteps: 40,
    provider: {
      kind: "claude-cli",
      model,
      timeoutMs: 300_000,
      ...(claudePath.length > 0 ? { claudePath } : {}),
    },
    reset: servers.reset,
    getState: servers.getState,
    tasks: buildHeldoutDeskTasks(),
  });
}

async function writeAtomic(path, content) {
  const part = `${path}.part`;
  await writeFile(part, content, "utf8");
  await rename(part, path);
}

if (process.argv[1] !== undefined && import.meta.url === `file://${resolve(process.argv[1])}`) {
  const model = process.argv[2] ?? process.env["TALVY_BENCHMARK_MODEL"] ?? "haiku";
  const repetitions = Number(process.argv[3] ?? (model === "sonnet" ? "2" : "3"));
  const outPrefix = process.argv[4];
  const frozenCommit = process.argv[5];

  const servers = await startHeldoutDeskServers();
  try {
    const baselineDef = await servers.inspectTools("/baseline-mcp");
    const talvyDef = await servers.inspectTools("/talvy-mcp");
    console.log("Tool definitions:");
    console.log(`  baseline-mcp: ${baselineDef.toolCount} tools, ${baselineDef.totalChars} chars`);
    console.log(`  talvy:        ${talvyDef.toolCount} tools, ${talvyDef.totalChars} chars`);

    const report = await runBenchmark(
      buildHeldoutDeskConfig(servers, { model, repetitions }),
      {
        ...(outPrefix !== undefined ? { outDir: dirname(resolve(`${outPrefix}.json`)) } : {}),
        onRun: (run, { done, total }) => {
          const status = run.passed ? "PASS" : run.wrongWrite ? "WRONG_WRITE" : "FAIL";
          const errs = run.toolCalls.filter((c) => c.isError).length;
          console.log(
            `[${done}/${total}] ${run.taskId} | ${run.runner} | rep ${run.repetition} | ${status} | ${run.totalTokens} tok | ${run.toolCallCount} calls (${errs} err) | ${(run.durationMs / 1000).toFixed(1)}s | $${run.costUsd.toFixed(5)}${run.reason ? ` | ${run.reason}` : ""}`,
          );
        },
      },
    );

    const reportWithMeta = {
      ...report,
      ...(frozenCommit !== undefined ? { frozenCommit } : {}),
      toolDefinitions: {
        "baseline-mcp": baselineDef,
        talvy: talvyDef,
      },
    };
    console.log(JSON.stringify(report.summaries, null, 2));
    if (outPrefix !== undefined) {
      const jsonPath = resolve(`${outPrefix}.json`);
      const htmlPath = resolve(`${outPrefix}.html`);
      await writeAtomic(jsonPath, `${JSON.stringify(reportWithMeta, null, 2)}\n`);
      await writeAtomic(htmlPath, formatBenchmarkHtml(report));
      await rm(join(dirname(jsonPath), "talvy-benchmark.json"), { force: true }).catch(() => undefined);
      await rm(join(dirname(jsonPath), "talvy-benchmark.html"), { force: true }).catch(() => undefined);
      console.log(`Wrote ${jsonPath} and ${htmlPath}`);
    }
  } finally {
    await servers.close();
  }
}
