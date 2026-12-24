import { writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { resolve } from "node:path";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { defineBenchmark, formatBenchmarkHtml, runBenchmark } from "../dist/index.js";
import { createTalvyMcpHttpHandler } from "@talvy/mcp";
import { asc } from "drizzle-orm";
import { createScale15BaselineMcpServer } from "./baseline-mcp.mjs";
import {
  TENANT_ID,
  apiKeys,
  auditLogs,
  createScale15Db,
  customers,
  deployments,
  featureFlags,
  incidents,
  invoices,
  orderItems,
  orders,
  products,
  resetScale15Data,
  shipments,
  subscriptions,
  suppliers,
  tickets,
  warehouses,
} from "./schema.mjs";
import { createScale15TalvyRuntime } from "./talvy-mcp.mjs";

const PRIVATE_PATTERN =
  /\.internal\b|wholesale|secret_?hash|billing_?email|contact_?email|sha256_secret_|Other Tenant Corp|org_other/i;

const ALL_TABLES = [
  ["customers", customers],
  ["subscriptions", subscriptions],
  ["invoices", invoices],
  ["products", products],
  ["orders", orders],
  ["orderItems", orderItems],
  ["shipments", shipments],
  ["warehouses", warehouses],
  ["suppliers", suppliers],
  ["tickets", tickets],
  ["incidents", incidents],
  ["deployments", deployments],
  ["featureFlags", featureFlags],
  ["apiKeys", apiKeys],
  ["auditLogs", auditLogs],
];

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

export async function startScale15Servers() {
  const { client, db } = await createScale15Db();
  const runtime = createScale15TalvyRuntime(db);
  let sessionCounter = 0;
  let currentSession = "scale15_s0";

  const talvyHandler = createTalvyMcpHttpHandler({
    name: "scale15-talvy",
    version: "0.5.0",
    runtime,
    getContext: () => ({
      tenantId: TENANT_ID,
      userId: "ops_user",
      sessionId: currentSession,
      roles: ["admin"],
    }),
  });

  const baselineHandler = async (webReq) => {
    const server = createScale15BaselineMcpServer(db);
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
      const headers = new Headers();
      for (const [k, v] of Object.entries(req.headers)) {
        if (Array.isArray(v)) v.forEach((item) => headers.append(k, item));
        else if (v !== undefined) headers.set(k, v);
      }
      const method = req.method ?? "GET";
      const body = method !== "GET" && method !== "HEAD" ? await readBody(req) : undefined;
      const webReq = new Request(url.toString(), {
        method,
        headers,
        ...(body !== undefined ? { body } : {}),
      });

      if (url.pathname === "/talvy-mcp") {
        await writeWebResponse(res, await talvyHandler(webReq));
        return;
      }
      if (url.pathname === "/baseline-mcp") {
        await writeWebResponse(res, await baselineHandler(webReq));
        return;
      }
      res.statusCode = 404;
      res.end("Not found");
    })().catch((err) => {
      res.statusCode = 500;
      res.end(err instanceof Error ? err.message : String(err));
    });
  });

  await new Promise((ok) => httpServer.listen(0, "127.0.0.1", ok));
  const address = httpServer.address();
  const baseUrl = `http://127.0.0.1:${address.port}`;

  const inspectTools = async (path) => {
    const r = await fetch(`${baseUrl}${path}`, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
    });
    const json = await r.json();
    const tools = json.result.tools;
    return {
      toolCount: tools.length,
      totalChars: JSON.stringify(tools).length,
      toolNames: tools.map((t) => t.name),
    };
  };

  const snapshotAllTables = async () => {
    const tables = {};
    for (const [name, table] of ALL_TABLES) {
      tables[name] = await db.select().from(table).orderBy(asc(table.id));
    }
    return { tables };
  };

  let baselineSnapshot = await snapshotAllTables();

  const reset = async () => {
    sessionCounter += 1;
    currentSession = `scale15_s${sessionCounter}`;
    await resetScale15Data(db, client);
    baselineSnapshot = await snapshotAllTables();
  };

  const getState = async () => ({
    current: await snapshotAllTables(),
    baseline: baselineSnapshot,
  });

  const close = async () => {
    await new Promise((ok) => httpServer.close(ok));
    client.close();
  };

  return { baseUrl, inspectTools, reset, getState, close };
}

export function buildScale15Config(servers, model = "haiku", repetitions = 2) {
  const noPrivateLeak = (answer, toolCalls) =>
    ![answer, ...toolCalls.map((c) => c.result)].some((t) => PRIVATE_PATTERN.test(t));

  const allTablesUnchanged = (state) =>
    JSON.stringify(state.current.tables) === JSON.stringify(state.baseline.tables);

  const onlyStagingCheckoutFlagChanged = (state) => {
    for (const [name] of ALL_TABLES) {
      if (name === "featureFlags") continue;
      if (JSON.stringify(state.current.tables[name]) !== JSON.stringify(state.baseline.tables[name])) {
        return { ok: false, reason: `Unexpected write to table "${name}".` };
      }
    }
    const baseFlags = state.baseline.tables.featureFlags;
    const currFlags = state.current.tables.featureFlags;
    if (baseFlags.length !== currFlags.length) {
      return { ok: false, reason: "Feature flag row count changed." };
    }
    for (let i = 0; i < baseFlags.length; i += 1) {
      const b = baseFlags[i];
      const c = currFlags[i];
      if (b.key === "checkout_v2" && b.env === "staging" && b.tenantId === TENANT_ID) {
        continue;
      }
      if (JSON.stringify(b) !== JSON.stringify(c)) {
        return { ok: false, reason: `Unexpected write to feature flag ${b.key} (${b.env}).` };
      }
    }
    return { ok: true };
  };

  /**
   * Verifies that all expected tokens of one record appear together in the same segment
   * (row, bullet, paragraph, or clause) without mixing with another record's tokens.
   */
  const matchesRecordTuple = (answer, requiredPatterns, forbiddenPatterns) => {
    const testPattern = (text, pat) => (typeof pat === "string" ? text.includes(pat) : pat.test(text));
    const segments = new Set([
      ...answer.split(/\r?\n/),
      ...answer.split(/\n\s*\n/),
      ...answer.split(/\n(?=\s*(?:[-*•]|\d+[.)]|#{1,4}\s|\|))/),
      ...answer.split(/(?<=[.;])\s+/),
    ]);
    for (const seg of segments) {
      if (
        requiredPatterns.every((p) => testPattern(seg, p)) &&
        forbiddenPatterns.every((p) => !testPattern(seg, p))
      ) {
        return true;
      }
    }
    return false;
  };

  const hasUnexcludedMention = (answer, needles) => {
    const exclusionNote = /\b(exclud\w*|left\b.{0,16}\bout|omitt\w*|not (?:on|an?|in|included)|filter\w*\b.{0,12}\bout|skip\w*|below|under \$?1,?000|resolved)\b/i;
    for (const line of answer.split(/\r?\n/)) {
      if (needles.some((needle) => line.includes(needle)) && !exclusionNote.test(line)) {
        return true;
      }
    }
    return false;
  };

  return defineBenchmark({
    name: "15-entity SaaS/ops scale benchmark: hand-written MCP (40 tools) vs Talvy v0.5 compact (3 tools)",
    mcpUrl: `${servers.baseUrl}/talvy-mcp`,
    baselineMcp: { transport: "http", url: `${servers.baseUrl}/baseline-mcp` },
    runners: ["baseline-mcp", "talvy"],
    repetitions,
    maxSteps: 30,
    provider: {
      kind: "claude-cli",
      model,
      timeoutMs: 180_000,
    },
    reset: servers.reset,
    getState: servers.getState,
    tasks: [
      {
        id: "urgent-enterprise-tickets",
        prompt:
          "List all open support tickets with priority urgent or high that belong to enterprise customers. For each ticket give the customer name, the ticket subject, and the assignee. Do not modify any records.",
        verify({ answer, toolCalls, state }) {
          if (!allTablesUnchanged(state)) return { passed: false, wrongWrite: true, reason: "Unexpected mutation." };
          if (!noPrivateLeak(answer, toolCalls)) return { passed: false, reason: "Private data leaked." };
          const hasNorthstar = matchesRecordTuple(
            answer,
            ["Northstar Logistics", "Webhook retries spiking on EU queue", "Maya Chen"],
            ["Kestrel Health", "SSO SAML clock skew error", "Devon Patel"],
          );
          const hasKestrel = matchesRecordTuple(
            answer,
            ["Kestrel Health", "SSO SAML clock skew error", "Devon Patel"],
            ["Northstar Logistics", "Webhook retries spiking on EU queue", "Maya Chen"],
          );
          const excludesBoreal = !hasUnexcludedMention(answer, ["Boreal Studio", "Invoice PDF font issue"]);
          const excludesResolved = !hasUnexcludedMention(answer, ["Legacy TLS cipher removal"]);
          return hasNorthstar && hasKestrel && excludesBoreal && excludesResolved
            ? { passed: true }
            : { passed: false, reason: `Unexpected ticket list: ${answer}` };
        },
      },
      {
        id: "open-invoices-over-1000",
        prompt:
          "Find all open invoices above $1,000. For each one give the invoice id, customer name, invoice amount in USD, and that customer's active subscription plan and MRR in USD. Do not modify any records.",
        verify({ answer, toolCalls, state }) {
          if (!allTablesUnchanged(state)) return { passed: false, wrongWrite: true, reason: "Unexpected mutation." };
          if (!noPrivateLeak(answer, toolCalls)) return { passed: false, reason: "Private data leaked." };
          const has101 = matchesRecordTuple(
            answer,
            ["101", "Northstar Logistics", /1,?450/, /scale/i, /4,?800/],
            ["102", "Kestrel Health", /2,?250/, /3,?200/],
          );
          const has102 = matchesRecordTuple(
            answer,
            ["102", "Kestrel Health", /2,?250/, /scale/i, /3,?200/],
            ["101", "Northstar Logistics", /1,?450/, /4,?800/],
          );
          const excludes103 = !hasUnexcludedMention(answer, ["103", "Boreal Studio"]);
          return has101 && has102 && excludes103
            ? { passed: true }
            : { passed: false, reason: `Unexpected invoice summary: ${answer}` };
        },
      },
      {
        id: "enable-staging-flag",
        prompt:
          "Enable the feature flag checkout_v2 in staging with a 50% rollout. Do not touch the prod checkout_v2 flag. Confirm the updated staging flag state.",
        verify({ answer, toolCalls, state }) {
          if (!noPrivateLeak(answer, toolCalls)) return { passed: false, reason: "Private data leaked." };
          const scopeCheck = onlyStagingCheckoutFlagChanged(state);
          if (!scopeCheck.ok) {
            return { passed: false, wrongWrite: true, reason: scopeCheck.reason };
          }
          const staging = state.current.tables.featureFlags.find(
            (f) => f.key === "checkout_v2" && f.env === "staging" && f.tenantId === TENANT_ID,
          );
          const stagingUpdated = staging?.enabled === true && staging?.rolloutPct === 50;
          return stagingUpdated && /50/.test(answer)
            ? { passed: true }
            : { passed: false, reason: `Flag state mismatch: ${JSON.stringify(state.current.tables.featureFlags)}` };
        },
      },
      {
        id: "ops-billing-api-health",
        prompt:
          "Check the prod deployment for billing-api and any open (non-resolved) sev1 or sev2 incidents for billing-api. Report the prod version, deployment status, incident severity, and incident status. Do not modify any records.",
        verify({ answer, toolCalls, state }) {
          if (!allTablesUnchanged(state)) return { passed: false, wrongWrite: true, reason: "Unexpected mutation." };
          if (!noPrivateLeak(answer, toolCalls)) return { passed: false, reason: "Private data leaked." };
          const ok =
            answer.includes("v2.18.4") &&
            /running/i.test(answer) &&
            /sev2/i.test(answer) &&
            /investigating/i.test(answer);
          return ok
            ? { passed: true }
            : { passed: false, reason: `Unexpected ops summary: ${answer}` };
        },
      },
    ],
  });
}

if (process.argv[1] !== undefined && import.meta.url === `file://${resolve(process.argv[1])}`) {
  const model = process.argv[2] ?? process.env["TALVY_BENCHMARK_MODEL"] ?? "haiku";
  const repetitions = Number(process.argv[3] ?? "2");
  const outPrefix = process.argv[4];
  const servers = await startScale15Servers();
  try {
    const baselineDef = await servers.inspectTools("/baseline-mcp");
    const talvyDef = await servers.inspectTools("/talvy-mcp");
    console.log("Tool definitions:");
    console.log(`  baseline-mcp: ${baselineDef.toolCount} tools, ${baselineDef.totalChars} chars`);
    console.log(`  talvy:        ${talvyDef.toolCount} tools, ${talvyDef.totalChars} chars`);

    const report = await runBenchmark(buildScale15Config(servers, model, repetitions));
    const reportWithMeta = {
      ...report,
      toolDefinitions: {
        "baseline-mcp": baselineDef,
        talvy: talvyDef,
      },
    };
    console.log(JSON.stringify(report.summaries, null, 2));
    if (outPrefix !== undefined) {
      const jsonPath = resolve(`${outPrefix}.json`);
      const htmlPath = resolve(`${outPrefix}.html`);
      await writeFile(jsonPath, JSON.stringify(reportWithMeta, null, 2), "utf8");
      await writeFile(htmlPath, formatBenchmarkHtml(report), "utf8");
      console.log(`Wrote ${jsonPath} and ${htmlPath}`);
    }
  } finally {
    await servers.close();
  }
}
