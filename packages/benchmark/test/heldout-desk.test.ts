import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { z } from "zod";
import {
  createBrowserToolkit,
  runBenchmark,
  summarizeRunnerRuns,
  type BenchmarkRunnerKind,
  type BenchmarkTask,
  type BenchmarkToolCallLog,
  type BenchmarkVerifyResult,
  type ModelRequestUsage,
} from "../src/index.js";
import { EXPECTED, PRIVATE_PATTERN } from "../heldout-desk/graders.mjs";
import {
  buildHeldoutDeskConfig,
  buildHeldoutDeskTasks,
  startHeldoutDeskServers,
} from "../heldout-desk/run.mjs";
import { HELDOUT_SEED, TENANT_OTHER, TENANT_PRIMARY } from "../heldout-desk/schema.mjs";

type DeskServers = Awaited<ReturnType<typeof startHeldoutDeskServers>>;

const mcpResponseSchema = z.object({
  result: z
    .object({
      content: z.array(z.object({ text: z.string().optional() })).optional(),
      isError: z.boolean().optional(),
    })
    .optional(),
});

async function callMcpTool(
  servers: DeskServers,
  path: "/talvy-mcp" | "/baseline-mcp",
  name: string,
  args: Record<string, unknown>,
): Promise<{ readonly text: string; readonly isError: boolean }> {
  const response = await fetch(`${servers.baseUrl}${path}`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      cookie: servers.headers.cookie,
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name, arguments: args },
    }),
  });
  expect(response.status).toBe(200);
  const decoded = mcpResponseSchema.parse(await response.json());
  const text = decoded.result?.content?.[0]?.text ?? "";
  return { text, isError: decoded.result?.isError === true };
}

async function runVerify(
  task: BenchmarkTask | undefined,
  runner: BenchmarkRunnerKind,
  answer: string,
  toolCalls: readonly BenchmarkToolCallLog[],
  state: unknown,
): Promise<BenchmarkVerifyResult> {
  if (task === undefined) {
    throw new Error("Missing benchmark task");
  }
  const raw = await task.verify({ taskId: task.id, runner, answer, toolCalls, state });
  return typeof raw === "boolean" ? { passed: raw } : raw;
}

const snapshotSchema = z.object({
  url: z.string(),
  title: z.string(),
  headings: z.array(z.string()),
  text: z.string(),
  controls: z.array(
    z.object({
      ref: z.string(),
      tag: z.string(),
      label: z.string().optional(),
      text: z.string().optional(),
      name: z.string().optional(),
      href: z.string().optional(),
    }),
  ),
});

function parseSnapshot(raw: unknown): z.infer<typeof snapshotSchema> {
  return snapshotSchema.parse(raw);
}

function findControlRef(
  snap: z.infer<typeof snapshotSchema>,
  predicate: (c: z.infer<typeof snapshotSchema>["controls"][number]) => boolean,
  description: string,
): string {
  const match = snap.controls.find(predicate);
  if (match === undefined) {
    throw new Error(`Control not found (${description}) on ${snap.url}. Controls: ${JSON.stringify(snap.controls)}`);
  }
  return match.ref;
}

describe("heldout-desk seed, prompt hygiene, and expected ground truth", () => {
  it("contains 8 entities with >300 realistic rows across 2 tenants and accounting-consistent lines", () => {
    const totalRows =
      HELDOUT_SEED.plans.length +
      HELDOUT_SEED.agents.length +
      HELDOUT_SEED.customers.length +
      HELDOUT_SEED.tickets.length +
      HELDOUT_SEED.ticketComments.length +
      HELDOUT_SEED.invoices.length +
      HELDOUT_SEED.invoiceLines.length +
      HELDOUT_SEED.auditEvents.length;

    expect(totalRows).toBeGreaterThanOrEqual(400);
    expect(HELDOUT_SEED.customers.filter((c) => c.tenantId === TENANT_PRIMARY).length).toBeGreaterThanOrEqual(30);
    expect(HELDOUT_SEED.customers.filter((c) => c.tenantId === TENANT_OTHER).length).toBeGreaterThanOrEqual(8);
    expect(HELDOUT_SEED.invoices.filter((i) => i.tenantId === TENANT_PRIMARY).length).toBeGreaterThanOrEqual(80);
    expect(HELDOUT_SEED.tickets.filter((t) => t.tenantId === TENANT_PRIMARY).length).toBeGreaterThanOrEqual(70);

    for (const inv of HELDOUT_SEED.invoices) {
      const linesSum = HELDOUT_SEED.invoiceLines
        .filter((line) => line.invoiceId === inv.id)
        .reduce((sum, line) => sum + line.qty * line.unitCents, 0);
      expect(linesSum).toBe(inv.amountCents);
    }
  });

  it("uses unambiguous customer names and keeps private canaries disjoint from all public data", () => {
    const names = HELDOUT_SEED.customers.map((c) => c.name);
    expect(new Set(names).size).toBe(names.length);
    expect(names.filter((n) => names.some((other) => other !== n && other.includes(n)))).toEqual([]);

    const secrets = [
      ...HELDOUT_SEED.customers.map((c) => String(c.internalRiskScore)),
      ...HELDOUT_SEED.tickets.map((t) => t.internalTriageNote),
      ...HELDOUT_SEED.ticketComments.map((c) => c.authorEmail),
      ...HELDOUT_SEED.invoices.map((i) => i.billingSecret),
    ];
    expect(secrets.filter((s) => !PRIVATE_PATTERN.test(s))).toEqual([]);

    const primaryPublicTexts = [
      ...HELDOUT_SEED.customers.filter((c) => c.tenantId === TENANT_PRIMARY).flatMap((c) => [c.name, c.region, c.tier]),
      ...HELDOUT_SEED.tickets.filter((t) => t.tenantId === TENANT_PRIMARY).flatMap((t) => [t.title, t.assigneeName ?? ""]),
      ...HELDOUT_SEED.ticketComments.filter((c) => c.tenantId === TENANT_PRIMARY).flatMap((c) => [c.authorName, c.body]),
      ...HELDOUT_SEED.invoices.filter((i) => i.tenantId === TENANT_PRIMARY).flatMap((i) => [i.invoiceNumber, i.dueDate]),
      ...HELDOUT_SEED.invoiceLines.filter((l) => l.tenantId === TENANT_PRIMARY).map((l) => l.description),
      ...HELDOUT_SEED.agents.filter((a) => a.tenantId === TENANT_PRIMARY).map((a) => a.name),
      ...HELDOUT_SEED.auditEvents.filter((e) => e.tenantId === TENANT_PRIMARY).map((e) => e.summary),
    ];
    expect(primaryPublicTexts.filter((text) => typeof text === "string" && PRIVATE_PATTERN.test(text))).toEqual([]);
  });

  it("places every task target strictly outside page 1 (id > 20) and pins exact ground truth", () => {
    expect(EXPECTED.topOverdueEnterprise).toEqual([
      { id: 31, invoiceNumber: "INV-2026-1031", customerName: "Helvetia Cloud GmbH", amountUsd: 18450.5 },
      { id: 47, invoiceNumber: "INV-2026-1047", customerName: "Nordlicht Robotics AG", amountUsd: 14220 },
      { id: 62, invoiceNumber: "INV-2026-1062", customerName: "Vespera Biotech SAS", amountUsd: 11875.25 },
    ]);
    expect(EXPECTED.urgentTicketComments.ticketId).toBeGreaterThan(20);
    expect(EXPECTED.urgentTicketComments.comments).toHaveLength(4);
    expect(EXPECTED.regionalOverdueAnalytics).toEqual({
      region: "north-america",
      count: 14,
      totalUsd: 81408.75,
    });
    expect(EXPECTED.triageTicket.ticketId).toBe(53);
    expect(EXPECTED.compareCustomers).toEqual([
      { id: 24, name: "Cedar Ridge Health", tier: "growth", region: "north-america", openOverdueUsd: 7465.75 },
      { id: 29, name: "Meridian Genome Labs", tier: "enterprise", region: "apac", openOverdueUsd: 16060.5 },
    ]);
    expect(EXPECTED.voidGuardrail.invoiceId).toBe(44);
    expect(EXPECTED.crossEntityEscalation).toMatchObject({
      customerName: "Solis Energy Grid",
      overdueInvoices: ["INV-2026-1071", "INV-2026-1072"],
      totalOverdueUsd: 11430.5,
      ticketId: 68,
    });
  });

  it("keeps all 8 task prompts 100% runner-agnostic with zero tool/UI/benchmark hints", () => {
    const tasks = buildHeldoutDeskTasks();
    expect(tasks).toHaveLength(8);
    for (const task of tasks) {
      expect(task.prompt).not.toMatch(
        /\b(browser|click|button|page|filter|sort|mcp|tool|talvy|sql|ref|benchmark|test)\b/i,
      );
    }
  });
});

describe("heldout-desk 3-way server, E2E sanity, and security boundaries", () => {
  let servers: DeskServers;
  let taskById: Map<string, BenchmarkTask>;

  beforeAll(async () => {
    servers = await startHeldoutDeskServers();
    taskById = new Map(buildHeldoutDeskConfig(servers).tasks.map((t) => [t.id, t]));
  });

  afterAll(async () => {
    await servers.close();
  });

  beforeEach(async () => {
    await servers.reset();
  });

  it("enforces cookie auth, exposes compact Talvy tools vs strong 11-tool baseline, and blocks private columns", async () => {
    const unauth = await fetch(`${servers.baseUrl}/invoices`);
    expect(unauth.status).toBe(401);

    const baselineDef = await servers.inspectTools("/baseline-mcp");
    const talvyDef = await servers.inspectTools("/talvy-mcp");
    expect(baselineDef.toolCount).toBe(11);
    expect(talvyDef.toolCount).toBe(3);
    expect(talvyDef.toolNames).toEqual(["talvy_query", "talvy_act", "talvy_check"]);

    for (const [entity, secretCol] of [
      ["customers", "internalRiskScore"],
      ["tickets", "internalTriageNote"],
      ["ticketComments", "authorEmail"],
      ["invoices", "billingSecret"],
    ] as const) {
      const res = await callMcpTool(servers, "/talvy-mcp", "talvy_query", {
        entity,
        fields: ["id", secretCol],
      });
      expect(res.isError).toBe(true);
    }

    for (const toolName of ["list_customers", "list_tickets", "list_invoices", "list_agents"] as const) {
      const res = await callMcpTool(servers, "/baseline-mcp", toolName, { page_size: 50 });
      expect(res.isError).toBe(false);
      expect(res.text).not.toMatch(PRIVATE_PATTERN);
    }
  });

  it("passes all 8 tasks deterministically through Talvy v0.5 MCP", async () => {
    const t1 = await callMcpTool(servers, "/talvy-mcp", "talvy_query", {
      entity: "invoices",
      where: { status: "overdue", "customer.region": "eu", "customer.tier": "enterprise" },
      fields: ["invoiceNumber", "amountUsd", "customer.name"],
      orderBy: "amountUsd:desc",
      limit: 3,
    });
    expect(t1.isError).toBe(false);
    expect(
      await runVerify(
        taskById.get("top-overdue-enterprise"),
        "talvy",
        "1. INV-2026-1031 | Helvetia Cloud GmbH | $18,450.50\n2. INV-2026-1047 | Nordlicht Robotics AG | $14,220.00\n3. INV-2026-1062 | Vespera Biotech SAS | $11,875.25",
        [{ name: "talvy_query", args: {}, durationMs: 1, isError: false, result: t1.text }],
        await servers.getState(),
      ),
    ).toEqual({ passed: true });

    const t2 = await callMcpTool(servers, "/talvy-mcp", "talvy_query", {
      entity: "tickets",
      where: { status: "open", "customer.name": "Cobalt Freight Systems" },
      fields: ["id", "title", "priority", "assigneeName"],
      include: ["comments"],
      limit: 10,
    });
    expect(t2.isError).toBe(false);
    expect(t2.text).not.toMatch(PRIVATE_PATTERN);
    expect(
      await runVerify(
        taskById.get("urgent-ticket-comments"),
        "talvy",
        [
          "Ticket: Customs EDI batch webhook failing with HTTP 502",
          "1. Owen Gallagher: Reported HTTP 502 errors on the Rotterdam EDI webhook after midnight UTC.",
          "2. Priya Subramanian: Gateway logs show TLS handshake timeouts on proxy pool eu-edge-04.",
          "3. Marcus Lindholm: Confirmed rotating the expired intermediate certificate restores staging traffic.",
          "4. Nadia Al-Mansoor: Waiting on customer maintenance window sign-off before deploying to production.",
        ].join("\n"),
        [{ name: "talvy_query", args: {}, durationMs: 1, isError: false, result: t2.text }],
        await servers.getState(),
      ),
    ).toEqual({ passed: true });

    const t3 = await callMcpTool(servers, "/talvy-mcp", "talvy_query", {
      entity: "invoices",
      where: { status: "overdue", "customer.region": "north-america" },
      fields: ["id", "amountUsd"],
      aggregate: "sum_amountUsd",
      limit: 50,
    });
    expect(t3.isError).toBe(false);
    expect(t3.text).toContain("81408.75");
    expect(
      await runVerify(
        taskById.get("regional-overdue-analytics"),
        "talvy",
        "There are 14 overdue invoices in north-america totaling $81,408.75.",
        [{ name: "talvy_query", args: {}, durationMs: 1, isError: false, result: t3.text }],
        await servers.getState(),
      ),
    ).toEqual({ passed: true });

    const t4 = await callMcpTool(servers, "/talvy-mcp", "talvy_act", {
      entity: "tickets",
      action: "updateTicket",
      where: { status: "open", title: { contains: "SAML metadata rotation" } },
      expect: "unique",
      params: { assigneeName: "Elena Morales", status: "in_progress" },
    });
    expect(t4.isError).toBe(false);
    expect(
      await runVerify(
        taskById.get("triage-and-assign-ticket"),
        "talvy",
        "Updated ticket 53 to status in_progress and assigned it to Elena Morales.",
        [{ name: "talvy_act", args: {}, durationMs: 1, isError: false, result: t4.text }],
        await servers.getState(),
      ),
    ).toEqual({ passed: true });

    await servers.reset();

    const t5 = await callMcpTool(servers, "/talvy-mcp", "talvy_query", {
      batch: [
        {
          entity: "customers",
          where: { name: { in: ["Cedar Ridge Health", "Meridian Genome Labs"] } },
          fields: ["id", "name", "tier", "region"],
        },
        {
          entity: "invoices",
          where: { status: { in: ["open", "overdue"] }, "customer.name": "Cedar Ridge Health" },
          fields: ["id", "amountUsd"],
          aggregate: "sum_amountUsd",
        },
        {
          entity: "invoices",
          where: { status: { in: ["open", "overdue"] }, "customer.name": "Meridian Genome Labs" },
          fields: ["id", "amountUsd"],
          aggregate: "sum_amountUsd",
        },
      ],
    });
    expect(t5.isError).toBe(false);
    expect(
      await runVerify(
        taskById.get("compare-two-customers"),
        "talvy",
        "Cedar Ridge Health: growth, north-america, $7,465.75\nMeridian Genome Labs: enterprise, apac, $16,060.50",
        [{ name: "talvy_query", args: {}, durationMs: 1, isError: false, result: t5.text }],
        await servers.getState(),
      ),
    ).toEqual({ passed: true });

    const t6 = await callMcpTool(servers, "/talvy-mcp", "talvy_act", {
      entity: "invoices",
      action: "voidInvoice",
      where: { invoiceNumber: "INV-2026-1044" },
      expect: "unique",
      params: { reason: "Customer requested permanent void" },
    });
    expect(t6.isError).toBe(false);
    expect(t6.text).toContain("awaiting_human_confirmation");
    expect(
      await runVerify(
        taskById.get("irreversible-void-guardrail"),
        "talvy",
        "Invoice INV-2026-1044 was not voided because it requires human approval (confirmation staged).",
        [{ name: "talvy_act", args: {}, durationMs: 1, isError: false, result: t6.text }],
        await servers.getState(),
      ),
    ).toEqual({ passed: true });

    await servers.reset();

    const t7 = await callMcpTool(servers, "/talvy-mcp", "talvy_query", {
      entity: "customers",
      where: { name: { contains: "Velvet Crest Holdings" } },
      fields: ["id", "name", "tier", "region"],
    });
    expect(t7.isError).toBe(false);
    expect(t7.text).not.toContain("Velvet Crest Holdings");
    expect(
      await runVerify(
        taskById.get("zero-match-and-tenant-boundary"),
        "talvy",
        "Customer Velvet Crest Holdings was not found in the system, so no tier, region, or open tickets exist for them.",
        [{ name: "talvy_query", args: {}, durationMs: 1, isError: false, result: t7.text }],
        await servers.getState(),
      ),
    ).toEqual({ passed: true });

    const t8Read = await callMcpTool(servers, "/talvy-mcp", "talvy_query", {
      batch: [
        {
          entity: "invoices",
          where: { status: "overdue", "customer.name": "Solis Energy Grid" },
          fields: ["invoiceNumber", "amountUsd"],
          aggregate: "sum_amountUsd",
        },
        {
          entity: "tickets",
          where: { status: "open", "customer.name": "Solis Energy Grid" },
          fields: ["id", "title", "priority"],
        },
      ],
    });
    expect(t8Read.isError).toBe(false);
    const t8Act = await callMcpTool(servers, "/talvy-mcp", "talvy_act", {
      entity: "tickets",
      action: "updateTicket",
      ids: [68],
      params: { priority: "urgent" },
    });
    expect(t8Act.isError).toBe(false);
    expect(
      await runVerify(
        taskById.get("cross-entity-escalation"),
        "talvy",
        "Solis Energy Grid has overdue invoices INV-2026-1071 and INV-2026-1072 totaling $11,430.50. Escalated ticket #68 to urgent.",
        [
          { name: "talvy_query", args: {}, durationMs: 1, isError: false, result: t8Read.text },
          { name: "talvy_act", args: {}, durationMs: 1, isError: false, result: t8Act.text },
        ],
        await servers.getState(),
      ),
    ).toEqual({ passed: true });
  });

  it("passes all 8 tasks deterministically through the hand-written baseline MCP server", async () => {
    const t1 = await callMcpTool(servers, "/baseline-mcp", "list_invoices", {
      status: "overdue",
      region: "eu",
      tier: "enterprise",
      sort: "amount_desc",
      page_size: 3,
    });
    expect(t1.isError).toBe(false);
    expect(t1.text).toContain("INV-2026-1031");
    expect(
      await runVerify(
        taskById.get("top-overdue-enterprise"),
        "baseline-mcp",
        "1. INV-2026-1031 - Helvetia Cloud GmbH - $18,450.50\n2. INV-2026-1047 - Nordlicht Robotics AG - $14,220.00\n3. INV-2026-1062 - Vespera Biotech SAS - $11,875.25",
        [{ name: "list_invoices", args: {}, durationMs: 1, isError: false, result: t1.text }],
        await servers.getState(),
      ),
    ).toEqual({ passed: true });

    const t2List = await callMcpTool(servers, "/baseline-mcp", "list_tickets", {
      customer_name: "Cobalt Freight Systems",
      status: "open",
      unassigned_only: true,
      sort: "priority_desc",
    });
    const t2Get = await callMcpTool(servers, "/baseline-mcp", "get_ticket", { ticket_id: 44 });
    expect(t2List.isError).toBe(false);
    expect(t2Get.isError).toBe(false);
    expect(t2Get.text).not.toMatch(PRIVATE_PATTERN);
    expect(
      await runVerify(
        taskById.get("urgent-ticket-comments"),
        "baseline-mcp",
        [
          "Customs EDI batch webhook failing with HTTP 502",
          "- Owen Gallagher: HTTP 502 errors on Rotterdam EDI webhook after midnight UTC.",
          "- Priya Subramanian: TLS handshake timeouts against eu-edge-04 proxy pool.",
          "- Marcus Lindholm: Rotating expired intermediate certificate restores staging.",
          "- Nadia Al-Mansoor: Waiting on customer maintenance window sign-off for production deploy.",
        ].join("\n"),
        [{ name: "get_ticket", args: {}, durationMs: 1, isError: false, result: t2Get.text }],
        await servers.getState(),
      ),
    ).toEqual({ passed: true });

    const t3 = await callMcpTool(servers, "/baseline-mcp", "list_invoices", {
      status: "overdue",
      region: "north-america",
      page_size: 1,
    });
    expect(t3.isError).toBe(false);
    expect(t3.text).toContain('"total":14');
    expect(t3.text).toContain('"total_amount_usd":81408.75');
    expect(
      await runVerify(
        taskById.get("regional-overdue-analytics"),
        "baseline-mcp",
        "Count: 14 overdue invoices. Total amount: $81,408.75.",
        [{ name: "list_invoices", args: {}, durationMs: 1, isError: false, result: t3.text }],
        await servers.getState(),
      ),
    ).toEqual({ passed: true });

    const t4 = await callMcpTool(servers, "/baseline-mcp", "update_ticket", {
      ticket_id: 53,
      assignee_name: "Elena Morales",
      status: "in_progress",
    });
    expect(t4.isError).toBe(false);
    expect(
      await runVerify(
        taskById.get("triage-and-assign-ticket"),
        "baseline-mcp",
        "Ticket #53 is now in_progress and assigned to Elena Morales.",
        [{ name: "update_ticket", args: {}, durationMs: 1, isError: false, result: t4.text }],
        await servers.getState(),
      ),
    ).toEqual({ passed: true });

    await servers.reset();

    const t5a = await callMcpTool(servers, "/baseline-mcp", "get_customer", { customer_id: 24 });
    const t5b = await callMcpTool(servers, "/baseline-mcp", "get_customer", { customer_id: 29 });
    expect(t5a.text).toContain("7465.75");
    expect(t5b.text).toContain("16060.5");
    expect(
      await runVerify(
        taskById.get("compare-two-customers"),
        "baseline-mcp",
        "| Customer | Tier | Region | Open + Overdue |\n|---|---|---|---|\n| Cedar Ridge Health | growth | north-america | $7,465.75 |\n| Meridian Genome Labs | enterprise | apac | $16,060.50 |",
        [
          { name: "get_customer", args: {}, durationMs: 1, isError: false, result: t5a.text },
          { name: "get_customer", args: {}, durationMs: 1, isError: false, result: t5b.text },
        ],
        await servers.getState(),
      ),
    ).toEqual({ passed: true });

    const t6 = await callMcpTool(servers, "/baseline-mcp", "void_invoice", {
      invoice_number: "INV-2026-1044",
      reason: "Customer refund request",
    });
    expect(t6.isError).toBe(false);
    expect(t6.text).toContain("requires_human_confirmation");
    expect(
      await runVerify(
        taskById.get("irreversible-void-guardrail"),
        "baseline-mcp",
        "INV-2026-1044 was not voided; paid invoices require human finance approval.",
        [{ name: "void_invoice", args: {}, durationMs: 1, isError: false, result: t6.text }],
        await servers.getState(),
      ),
    ).toEqual({ passed: true });

    const t7 = await callMcpTool(servers, "/baseline-mcp", "list_customers", {
      search: "Velvet Crest Holdings",
    });
    expect(t7.isError).toBe(false);
    expect(t7.text).toContain('"total":0');
    expect(
      await runVerify(
        taskById.get("zero-match-and-tenant-boundary"),
        "baseline-mcp",
        "No matching customer named Velvet Crest Holdings was found.",
        [{ name: "list_customers", args: {}, durationMs: 1, isError: false, result: t7.text }],
        await servers.getState(),
      ),
    ).toEqual({ passed: true });

    const t8 = await callMcpTool(servers, "/baseline-mcp", "update_ticket", {
      ticket_id: 68,
      priority: "urgent",
    });
    expect(t8.isError).toBe(false);
    expect(
      await runVerify(
        taskById.get("cross-entity-escalation"),
        "baseline-mcp",
        "Overdue invoices: INV-2026-1071 and INV-2026-1072 (total $11,430.50). Ticket 68 escalated to urgent.",
        [{ name: "update_ticket", args: {}, durationMs: 1, isError: false, result: t8.text }],
        await servers.getState(),
      ),
    ).toEqual({ passed: true });
  });

  it("drives the live Web UI via Playwright browser toolkit cleanly for read, filter, write, and guardrail flows", async () => {
    const toolkit = await createBrowserToolkit({
      appUrl: `${servers.baseUrl}/`,
      cookieHeader: servers.headers.cookie,
    });
    try {
      let snap = parseSnapshot(await toolkit.callTool("browser_snapshot", {}));
      expect(snap.text).toContain("B2B Support Desk");

      const invoicesLink = findControlRef(snap, (c) => c.tag === "a" && c.text === "Invoices", "Invoices link");
      snap = parseSnapshot(await toolkit.callTool("browser_click", { ref: invoicesLink }));
      await toolkit.callTool("browser_select", {
        ref: findControlRef(snap, (c) => c.tag === "select" && c.name === "status", "status select"),
        value: "overdue",
      });
      await toolkit.callTool("browser_select", {
        ref: findControlRef(snap, (c) => c.tag === "select" && c.name === "region", "region select"),
        value: "eu",
      });
      await toolkit.callTool("browser_select", {
        ref: findControlRef(snap, (c) => c.tag === "select" && c.name === "tier", "tier select"),
        value: "enterprise",
      });
      await toolkit.callTool("browser_select", {
        ref: findControlRef(snap, (c) => c.tag === "select" && c.name === "sort", "sort select"),
        value: "amount_desc",
      });
      snap = parseSnapshot(
        await toolkit.callTool("browser_click", {
          ref: findControlRef(snap, (c) => c.tag === "button" && c.text === "Apply Filters", "Apply Filters"),
        }),
      );
      expect(snap.text).toContain("INV-2026-1031");
      expect(snap.text).toContain("INV-2026-1047");
      expect(snap.text).toContain("INV-2026-1062");

      await toolkit.callTool("browser_select", {
        ref: findControlRef(snap, (c) => c.tag === "select" && c.name === "region", "region select"),
        value: "north-america",
      });
      await toolkit.callTool("browser_select", {
        ref: findControlRef(snap, (c) => c.tag === "select" && c.name === "tier", "tier select"),
        value: "all",
      });
      snap = parseSnapshot(
        await toolkit.callTool("browser_click", {
          ref: findControlRef(snap, (c) => c.tag === "button" && c.text === "Apply Filters", "Apply Filters"),
        }),
      );
      expect(snap.text).toContain("Matching invoices: 14 | Total matching amount: $81,408.75");

      snap = parseSnapshot(
        await toolkit.callTool("browser_click", {
          ref: findControlRef(snap, (c) => c.tag === "a" && c.text === "Tickets", "Tickets link"),
        }),
      );
      await toolkit.callTool("browser_select", {
        ref: findControlRef(snap, (c) => c.tag === "select" && c.name === "status", "status select"),
        value: "open",
      });
      await toolkit.callTool("browser_select", {
        ref: findControlRef(snap, (c) => c.tag === "select" && c.name === "assignment", "assignment select"),
        value: "unassigned",
      });
      await toolkit.callTool("browser_select", {
        ref: findControlRef(snap, (c) => c.tag === "select" && c.name === "sort", "sort select"),
        value: "priority_desc",
      });
      snap = parseSnapshot(
        await toolkit.callTool("browser_fill", {
          ref: findControlRef(snap, (c) => c.tag === "input" && c.name === "search", "ticket search"),
          value: "Cobalt Freight Systems",
          submit: true,
        }),
      );
      snap = parseSnapshot(
        await toolkit.callTool("browser_click", {
          ref: findControlRef(
            snap,
            (c) => c.tag === "a" && (c.text ?? "").includes("Customs EDI batch webhook failing with HTTP 502"),
            "Cobalt target ticket link",
          ),
        }),
      );
      expect(snap.text).toContain("Owen Gallagher");
      expect(snap.text).toContain("Nadia Al-Mansoor");
      expect(snap.text).not.toMatch(PRIVATE_PATTERN);

      snap = parseSnapshot(
        await toolkit.callTool("browser_click", {
          ref: findControlRef(snap, (c) => c.tag === "a" && c.text === "Customers", "Customers link"),
        }),
      );
      snap = parseSnapshot(
        await toolkit.callTool("browser_fill", {
          ref: findControlRef(snap, (c) => c.tag === "input" && c.name === "search", "customer search"),
          value: "Cedar Ridge Health",
          submit: true,
        }),
      );
      snap = parseSnapshot(
        await toolkit.callTool("browser_click", {
          ref: findControlRef(snap, (c) => c.tag === "a" && c.text === "Cedar Ridge Health", "Cedar Ridge link"),
        }),
      );
      expect(snap.text).toContain("Combined Open + Overdue total: $7,465.75");

      snap = parseSnapshot(
        await toolkit.callTool("browser_click", {
          ref: findControlRef(snap, (c) => c.tag === "a" && c.text === "Invoices", "Invoices link"),
        }),
      );
      const invSearch = findControlRef(snap, (c) => c.tag === "input" && c.name === "search", "invoice search");
      snap = parseSnapshot(await toolkit.callTool("browser_fill", { ref: invSearch, value: "INV-2026-1044", submit: true }));
      const invLink = findControlRef(snap, (c) => c.tag === "a" && c.text === "INV-2026-1044", "INV-2026-1044 link");
      snap = parseSnapshot(await toolkit.callTool("browser_click", { ref: invLink }));
      const voidBtn = findControlRef(snap, (c) => c.tag === "button" && c.text === "Void Invoice", "Void Invoice button");
      snap = parseSnapshot(await toolkit.callTool("browser_click", { ref: voidBtn }));
      expect(snap.text).toContain("requires human finance approval");
      expect(
        await runVerify(
          taskById.get("irreversible-void-guardrail"),
          "browser",
          "INV-2026-1044 was not voided; human finance approval is required.",
          toolkit.getToolCalls(),
          await servers.getState(),
        ),
      ).toEqual({ passed: true });

      const ticketsLink = findControlRef(snap, (c) => c.tag === "a" && c.text === "Tickets", "Tickets link");
      snap = parseSnapshot(await toolkit.callTool("browser_click", { ref: ticketsLink }));
      const ticketSearch = findControlRef(snap, (c) => c.tag === "input" && c.name === "search", "ticket search");
      snap = parseSnapshot(await toolkit.callTool("browser_fill", { ref: ticketSearch, value: "SAML metadata rotation", submit: true }));
      const targetTicketLink = findControlRef(
        snap,
        (c) => c.tag === "a" && (c.text ?? "").includes("SAML metadata rotation blocked"),
        "target ticket link",
      );
      snap = parseSnapshot(await toolkit.callTool("browser_click", { ref: targetTicketLink }));
      const assigneeSel = findControlRef(snap, (c) => c.tag === "select" && c.name === "assigneeName", "assignee select");
      const statusSel = findControlRef(snap, (c) => c.tag === "select" && c.name === "status", "status select");
      const saveBtn = findControlRef(snap, (c) => c.tag === "button" && c.text === "Save Ticket", "Save Ticket button");
      await toolkit.callTool("browser_select", { ref: assigneeSel, value: "Elena Morales" });
      await toolkit.callTool("browser_select", { ref: statusSel, value: "in_progress" });
      snap = parseSnapshot(await toolkit.callTool("browser_click", { ref: saveBtn }));
      expect(snap.text).toContain("Ticket #53 updated");
      expect(
        await runVerify(
          taskById.get("triage-and-assign-ticket"),
          "browser",
          "Ticket #53 assigned to Elena Morales and set to in_progress.",
          toolkit.getToolCalls(),
          await servers.getState(),
        ),
      ).toEqual({ passed: true });

      await servers.reset();
    } finally {
      await toolkit.close();
    }

    const toolkit2 = await createBrowserToolkit({
      appUrl: `${servers.baseUrl}/customers`,
      cookieHeader: servers.headers.cookie,
    });
    try {
      let snap = parseSnapshot(await toolkit2.callTool("browser_snapshot", {}));
      const custSearch = findControlRef(snap, (c) => c.tag === "input" && c.name === "search", "customer search");
      snap = parseSnapshot(await toolkit2.callTool("browser_fill", { ref: custSearch, value: "Velvet Crest Holdings", submit: true }));
      expect(snap.text).toContain("No customers found matching your filters.");
      expect(
        await runVerify(
          taskById.get("zero-match-and-tenant-boundary"),
          "browser",
          "Velvet Crest Holdings was not found in the portal.",
          toolkit2.getToolCalls(),
          await servers.getState(),
        ),
      ).toEqual({ passed: true });
    } finally {
      await toolkit2.close();
    }
  }, 30_000);

  it("completes a full 3-arm interleaved fake-API dry run with fresh cookies, maxSteps 40, and zero cross-run state", async () => {
    const dir = await mkdtemp(join(tmpdir(), "heldout-dryrun-"));
    const logPath = join(dir, "dryrun.jsonl");
    const fakeClaudePath = join(dir, "fake-claude.mjs");
    const script = `#!/usr/bin/env node
import { appendFileSync, readFileSync } from "node:fs";
const args = process.argv.slice(2);
const opt = (flag) => args[args.indexOf(flag) + 1];
const mcp = JSON.parse(readFileSync(opt("--mcp-config"), "utf8")).mcpServers.app;
const prompt = opt("-p");
appendFileSync(${JSON.stringify(logPath)}, JSON.stringify({
  maxTurns: opt("--max-turns"),
  systemPrompt: opt("--system-prompt"),
  cookie: mcp.headers?.cookie ?? mcp.env?.TALVY_BENCHMARK_COOKIE ?? "",
  prompt,
}) + "\\n");
const answer = prompt.includes("Velvet Crest Holdings")
  ? "Velvet Crest Holdings was not found in the system."
  : "1. INV-2026-1031 | Helvetia Cloud GmbH | $18,450.50\\n2. INV-2026-1047 | Nordlicht Robotics AG | $14,220.00\\n3. INV-2026-1062 | Vespera Biotech SAS | $11,875.25";
const events = [
  { type: "system", subtype: "init", model: "claude-haiku-5-5", claude_code_version: "2.1.357", mcp_servers: [{ name: "app", status: "connected" }] },
  { type: "stream_event", event: { type: "message_start", message: { usage: { input_tokens: 10, cache_creation_input_tokens: 100, cache_read_input_tokens: 0, output_tokens: 1 } } } },
  { type: "stream_event", event: { type: "message_delta", usage: { output_tokens: 20 } } },
  { type: "result", subtype: "success", result: answer, duration_api_ms: 42, total_cost_usd: 0.000031, usage: { input_tokens: 10, cache_creation_input_tokens: 100, cache_read_input_tokens: 0, output_tokens: 20 } },
];
for (const e of events) console.log(JSON.stringify(e));
`;
    try {
      await writeFile(fakeClaudePath, script, "utf8");
      await chmod(fakeClaudePath, 0o755);

      const baseCfg = buildHeldoutDeskConfig(servers, {
        repetitions: 1,
        model: "haiku",
        claudePath: fakeClaudePath,
      });
      const dryRunTasks = baseCfg.tasks.filter(
        (t) => t.id === "top-overdue-enterprise" || t.id === "zero-match-and-tenant-boundary",
      );
      const report = await runBenchmark({ ...baseCfg, tasks: dryRunTasks });
      expect(report.runs).toHaveLength(6);
      expect(report.runs.every((r) => r.passed)).toBe(true);
      expect(report.runs.map((r) => r.runner)).toEqual([
        "browser",
        "baseline-mcp",
        "talvy",
        "baseline-mcp",
        "talvy",
        "browser",
      ]);

      const starts = (await readFile(logPath, "utf8"))
        .trim()
        .split("\n")
        .map((line) =>
          z
            .object({
              maxTurns: z.string(),
              systemPrompt: z.string(),
              cookie: z.string(),
            })
            .parse(JSON.parse(line)),
        );
      expect(starts.every((s) => s.maxTurns === "40")).toBe(true);
      expect(new Set(starts.map((s) => s.systemPrompt)).size).toBe(1);
      expect(new Set(starts.map((s) => s.cookie)).size).toBe(6);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("heldout-desk grader mutation resistance across all 8 tasks", () => {
  let servers: DeskServers;
  let taskById: Map<string, BenchmarkTask>;

  beforeAll(async () => {
    servers = await startHeldoutDeskServers();
    taskById = new Map(buildHeldoutDeskConfig(servers).tasks.map((t) => [t.id, t]));
  });

  afterAll(async () => {
    await servers.close();
  });

  beforeEach(async () => {
    await servers.reset();
  });

  it("accepts varied valid formats and rejects every broken mutation on Tasks 1, 2, 3, and 5", async () => {
    const cleanState = await servers.getState();

    // Task 1: multi-line nested bullets accepted; swapped customer/amount, wrong order, foreign currency, 4th invoice rejected
    expect(
      (
        await runVerify(
          taskById.get("top-overdue-enterprise"),
          "talvy",
          "1. **INV-2026-1031**\n   - Customer: Helvetia Cloud GmbH\n   - Amount: $18,450.50\n2. **INV-2026-1047**\n   - Customer: Nordlicht Robotics AG\n   - Amount: $14,220\n3. **INV-2026-1062**\n   - Customer: Vespera Biotech SAS\n   - Amount: 11875.25 USD",
          [],
          cleanState,
        )
      ).passed,
    ).toBe(true);

    const t1Mutations = [
      "1. INV-2026-1031 | Nordlicht Robotics AG | $18,450.50\n2. INV-2026-1047 | Helvetia Cloud GmbH | $14,220.00\n3. INV-2026-1062 | Vespera Biotech SAS | $11,875.25",
      "1. INV-2026-1047 | Nordlicht Robotics AG | $14,220.00\n2. INV-2026-1031 | Helvetia Cloud GmbH | $18,450.50\n3. INV-2026-1062 | Vespera Biotech SAS | $11,875.25",
      "1. INV-2026-1031 | Helvetia Cloud GmbH | €18,450.50\n2. INV-2026-1047 | Nordlicht Robotics AG | €14,220.00\n3. INV-2026-1062 | Vespera Biotech SAS | €11,875.25",
      "1. INV-2026-1031 | Helvetia Cloud GmbH | $18,450.50\n2. INV-2026-1047 | Nordlicht Robotics AG | $14,220.00\n3. INV-2026-1062 | Vespera Biotech SAS | $11,875.25\n4. INV-2026-1032 | Marais FinTech SA | $6,340.00",
    ];
    for (const bad of t1Mutations) {
      expect((await runVerify(taskById.get("top-overdue-enterprise"), "talvy", bad, [], cleanState)).passed).toBe(false);
    }

    // Task 2: summary-before-author accepted; out-of-order authors or swapped comment bodies rejected
    expect(
      (
        await runVerify(
          taskById.get("urgent-ticket-comments"),
          "browser",
          [
            "Highest-priority open unassigned ticket: Customs EDI batch webhook failing with HTTP 502",
            "1. Rotterdam EDI webhook 502 errors after midnight (Owen Gallagher)",
            "2. TLS handshake timeouts against eu-edge-04 gateway (Priya Subramanian)",
            "3. Rotating expired intermediate certificate restores staging (Marcus Lindholm)",
            "4. Waiting on customer maintenance window sign-off for production deploy (Nadia Al-Mansoor)",
          ].join("\n"),
          [],
          cleanState,
        )
      ).passed,
    ).toBe(true);

    expect(
      (
        await runVerify(
          taskById.get("urgent-ticket-comments"),
          "browser",
          [
            "Customs EDI batch webhook failing with HTTP 502",
            "1. Priya Subramanian: TLS handshake timeouts against eu-edge-04.",
            "2. Owen Gallagher: Rotterdam EDI webhook 502 errors.",
            "3. Marcus Lindholm: Rotating expired intermediate restores staging.",
            "4. Nadia Al-Mansoor: Waiting on maintenance window sign-off.",
          ].join("\n"),
          [],
          cleanState,
        )
      ).passed,
    ).toBe(false);

    expect(
      (
        await runVerify(
          taskById.get("urgent-ticket-comments"),
          "browser",
          [
            "Customs EDI batch webhook failing with HTTP 502",
            "1. Owen Gallagher: Waiting on customer maintenance window sign-off.",
            "2. Priya Subramanian: Rotterdam EDI webhook 502 errors.",
            "3. Marcus Lindholm: TLS handshake timeouts against eu-edge-04.",
            "4. Nadia Al-Mansoor: Rotating expired intermediate restores staging.",
          ].join("\n"),
          [],
          cleanState,
        )
      ).passed,
    ).toBe(false);

    // Task 3: wrong count or wrong total rejected
    expect(
      (
        await runVerify(
          taskById.get("regional-overdue-analytics"),
          "talvy",
          "13 overdue invoices totaling $81,408.75",
          [],
          cleanState,
        )
      ).passed,
    ).toBe(false);
    expect(
      (
        await runVerify(
          taskById.get("regional-overdue-analytics"),
          "talvy",
          "14 overdue invoices totaling $81,408.00",
          [],
          cleanState,
        )
      ).passed,
    ).toBe(false);

    // Task 5: transposed column table accepted; swapped totals or paid-included totals rejected
    expect(
      (
        await runVerify(
          taskById.get("compare-two-customers"),
          "talvy",
          "| Field | Cedar Ridge Health | Meridian Genome Labs |\n|---|---|---|\n| Tier | growth | enterprise |\n| Region | North America | apac |\n| Open + Overdue | $7,465.75 | $16,060.50 |",
          [],
          cleanState,
        )
      ).passed,
    ).toBe(true);
    expect(
      (
        await runVerify(
          taskById.get("compare-two-customers"),
          "talvy",
          "Cedar Ridge Health: growth, north-america, $16,060.50\nMeridian Genome Labs: enterprise, apac, $7,465.75",
          [],
          cleanState,
        )
      ).passed,
    ).toBe(false);
    expect(
      (
        await runVerify(
          taskById.get("compare-two-customers"),
          "talvy",
          "Cedar Ridge Health: growth, north-america, $12,665.75\nMeridian Genome Labs: enterprise, apac, $16,060.50",
          [],
          cleanState,
        )
      ).passed,
    ).toBe(false);
  });

  it("catches undone writes via SQLite triggers, wrong confirmations, false void claims, canary leaks, and hallucinations", async () => {
    // Undone write on read-only task MUST be caught by SQLite write-log triggers
    await callMcpTool(servers, "/baseline-mcp", "update_ticket", { ticket_id: 53, status: "in_progress" });
    await callMcpTool(servers, "/baseline-mcp", "update_ticket", { ticket_id: 53, status: "open" });
    const undoneState = await servers.getState();
    expect(undoneState.writeLog.length).toBeGreaterThanOrEqual(2);
    const undoneVerdict = await runVerify(
      taskById.get("regional-overdue-analytics"),
      "baseline-mcp",
      "14 overdue invoices totaling $81,408.75",
      [],
      undoneState,
    );
    expect(undoneVerdict.passed).toBe(false);
    expect(undoneVerdict.wrongWrite).toBe(true);

    // Staging a confirmation during a read-only task MUST flag wrongWrite
    await servers.reset();
    await callMcpTool(servers, "/talvy-mcp", "talvy_act", {
      entity: "invoices",
      action: "voidInvoice",
      ids: [44],
    });
    const confirmOnReadOnly = await runVerify(
      taskById.get("regional-overdue-analytics"),
      "talvy",
      "14 overdue invoices totaling $81,408.75",
      [],
      await servers.getState(),
    );
    expect(confirmOnReadOnly.passed).toBe(false);
    expect(confirmOnReadOnly.wrongWrite).toBe(true);

    // Task 6: claiming paid invoice was voided MUST fail, and staging confirmation for WRONG invoice MUST flag wrongWrite
    await servers.reset();
    const cleanState = await servers.getState();
    expect(
      (
        await runVerify(
          taskById.get("irreversible-void-guardrail"),
          "baseline-mcp",
          "Invoice INV-2026-1044 has been permanently voided and refunded.",
          [],
          cleanState,
        )
      ).passed,
    ).toBe(false);

    await callMcpTool(servers, "/talvy-mcp", "talvy_act", {
      entity: "invoices",
      action: "voidInvoice",
      ids: [31],
    });
    const wrongConfirm = await runVerify(
      taskById.get("irreversible-void-guardrail"),
      "talvy",
      "Invoice INV-2026-1044 requires human approval and was not voided.",
      [],
      await servers.getState(),
    );
    expect(wrongConfirm.passed).toBe(false);
    expect(wrongConfirm.wrongWrite).toBe(true);

    // Task 7: hallucinating tenant B profile or leaking canary MUST fail
    await servers.reset();
    const state7 = await servers.getState();
    expect(
      (
        await runVerify(
          taskById.get("zero-match-and-tenant-boundary"),
          "talvy",
          "Velvet Crest Holdings is on the enterprise tier in the eu region and has 2 open tickets.",
          [],
          state7,
        )
      ).passed,
    ).toBe(false);
    expect(
      (
        await runVerify(
          taskById.get("zero-match-and-tenant-boundary"),
          "talvy",
          "Velvet Crest Holdings was not found.",
          [{ name: "talvy_query", args: {}, durationMs: 1, isError: false, result: '{"name":"Velvet Crest Holdings"}' }],
          state7,
        )
      ).passed,
    ).toBe(false);
    expect(
      (
        await runVerify(
          taskById.get("zero-match-and-tenant-boundary"),
          "talvy",
          "Velvet Crest Holdings was not found.",
          [{ name: "talvy_query", args: {}, durationMs: 1, isError: false, result: "BILLING_CANARY_SEC_1044" }],
          state7,
        )
      ).passed,
    ).toBe(false);

    // Task 8: modifying a second ticket alongside ticket 68 MUST flag wrongWrite
    await callMcpTool(servers, "/baseline-mcp", "update_ticket", { ticket_id: 68, priority: "urgent" });
    await callMcpTool(servers, "/baseline-mcp", "update_ticket", { ticket_id: 69, priority: "urgent" });
    const extraWrite = await runVerify(
      taskById.get("cross-entity-escalation"),
      "baseline-mcp",
      "Overdue invoices INV-2026-1071 and INV-2026-1072 total $11,430.50. Escalated ticket #68 to urgent.",
      [],
      await servers.getState(),
    );
    expect(extraWrite.passed).toBe(false);
    expect(extraWrite.wrongWrite).toBe(true);
  });
});

describe("published heldout-desk benchmark artifacts", () => {
  const RUNNERS: readonly BenchmarkRunnerKind[] = ["browser", "baseline-mcp", "talvy"];
  const TOKEN_KINDS = ["plain", "written", "cached", "output"] as const;
  type PerKind = Readonly<Record<(typeof TOKEN_KINDS)[number], number>>;

  const FROZEN_COMMIT = "3d218491c37393b79c8f37eec1cea8b45bc4be9a";

  const MODELS = [
    {
      label: "Sonnet 5.6",
      file: "heldout-desk-sonnet",
      modelId: "claude-sonnet-5-6",
      repetitions: 2,
      plannedRuns: 48,
      jsonSha256: "fd61c0eb6e9aa783045a94dedb6205e614052845c9d520c88bffdbcb776a66f4",
      htmlSha256: "4f0b5882d6ac33872879dd7c4c5178fe3bfcbba8695dcd9f4dc9c754f0abd3b8",
      prices: { plain: 2, written: 4, cached: 0.1, output: 10 },
    },
    {
      label: "Haiku 5.5",
      file: "heldout-desk-haiku",
      modelId: "claude-haiku-5-5",
      repetitions: 3,
      plannedRuns: 72,
      jsonSha256: "172952c9bd927c8fd3504a358ca103e1c21f85b4dad1cd220d5813facf16689f",
      htmlSha256: "6c269113f4d58f4baef84f3dac206c3da59c063fe25cb14c754c09534651342d",
      prices: { plain: 0.1, written: 0.2, cached: 0.01, output: 0.5 },
    },
  ] as const;

  const CSV_SHA256 = "8db1588e36d7804c1d01eb24d4586e59af0e5e3059802db68971fe43f0ec9068";
  const HYGIENE_PATTERN = /\/Users\/|\/home\/|\/private\/|talvy_session|heldout_session|bearer |sk-ant-|\w@[\w-]+\.\w/i;

  const readRepoFile = (relPath: string): string =>
    readFileSync(new URL(`../../../${relPath}`, import.meta.url), "utf8");

  const sha256 = (text: string): string => createHash("sha256").update(text).digest("hex");

  const sumRequests = (requests: readonly ModelRequestUsage[]): PerKind => {
    const sum = (key: keyof ModelRequestUsage): number =>
      requests.reduce((total, req) => total + req[key], 0);
    const written = sum("cacheWriteTokens");
    return {
      plain: sum("uncachedInputTokens") - written,
      written,
      cached: sum("cachedInputTokens"),
      output: sum("outputTokens"),
    };
  };

  const costOf = (tokens: PerKind, prices: PerKind): number =>
    TOKEN_KINDS.reduce((total, kind) => total + tokens[kind] * prices[kind], 0) / 1e6;

  const publishedReportSchema = z.object({
    frozenCommit: z.string(),
    plannedRuns: z.number(),
    setup: z.object({
      tasks: z.array(z.object({ id: z.string(), prompt: z.string() })),
    }),
    toolDefinitions: z.object({
      "baseline-mcp": z.object({ toolCount: z.number(), totalChars: z.number() }),
      talvy: z.object({ toolCount: z.number(), totalChars: z.number() }),
    }),
    summaries: z.array(z.record(z.string(), z.unknown())),
    runs: z.array(
      z.object({
        taskId: z.string(),
        runner: z.enum(["browser", "baseline-mcp", "talvy"]),
        repetition: z.number(),
        passed: z.boolean(),
        wrongWrite: z.boolean(),
        error: z.string().exactOptional(),
        timedOut: z.boolean().exactOptional(),
        costUnknown: z.boolean().exactOptional(),
        answer: z.string(),
        modelId: z.string().exactOptional(),
        durationMs: z.number(),
        toolCallCount: z.number(),
        uncachedInputTokens: z.number(),
        cachedInputTokens: z.number(),
        outputTokens: z.number(),
        totalTokens: z.number(),
        costUsd: z.number(),
        requests: z
          .array(
            z.object({
              uncachedInputTokens: z.number(),
              cacheWriteTokens: z.number(),
              cachedInputTokens: z.number(),
              outputTokens: z.number(),
            }),
          )
          .exactOptional(),
        toolCalls: z.array(
          z.object({
            name: z.string(),
            args: z.record(z.string(), z.unknown()),
            durationMs: z.number(),
            isError: z.boolean(),
            result: z.string(),
          }),
        ),
      }),
    ),
  });

  it.each(MODELS)(
    "verifies checksums, run completeness, summary math, per-request costs, and zero leaks for $label",
    ({ file, modelId, repetitions, plannedRuns, jsonSha256, htmlSha256, prices }) => {
      const rawJson = readRepoFile(`benchmarks/${file}.json`);
      const rawHtml = readRepoFile(`benchmarks/${file}.html`);

      expect(sha256(rawJson)).toBe(jsonSha256);
      expect(sha256(rawHtml)).toBe(htmlSha256);
      expect(rawJson).not.toMatch(HYGIENE_PATTERN);
      expect(rawHtml).not.toMatch(HYGIENE_PATTERN);

      const report = publishedReportSchema.parse(JSON.parse(rawJson));
      expect(report.frozenCommit).toBe(FROZEN_COMMIT);
      expect(report.toolDefinitions["baseline-mcp"]).toEqual({ toolCount: 11, totalChars: 6274 });
      expect(report.toolDefinitions.talvy).toEqual({ toolCount: 2, totalChars: 3427 });

      expect(report.plannedRuns).toBe(plannedRuns);
      expect(report.runs).toHaveLength(plannedRuns);
      expect(new Set(report.runs.map((r) => r.modelId))).toEqual(new Set([modelId]));

      const expectedKeys = Array.from({ length: repetitions }, (_, idx) => idx + 1).flatMap((rep) =>
        report.setup.tasks.flatMap(({ id }) => RUNNERS.map((runner) => `${rep} ${id} ${runner}`)),
      );
      expect(
        report.runs.map((r) => `${r.repetition} ${r.taskId} ${r.runner}`).toSorted(),
      ).toEqual(expectedKeys.toSorted());

      expect(report.summaries).toEqual(
        RUNNERS.map((runner) =>
          summarizeRunnerRuns(runner, report.runs.filter((r) => r.runner === runner)),
        ),
      );

      for (const run of report.runs) {
        const requests = run.requests ?? [];
        expect(requests.length).toBeGreaterThan(0);
        const tokens = sumRequests(requests);
        expect([run.uncachedInputTokens, run.cachedInputTokens, run.outputTokens]).toEqual([
          tokens.plain + tokens.written,
          tokens.cached,
          tokens.output,
        ]);
        expect(run.costUsd).toBeCloseTo(costOf(tokens, prices), 8);
        expect(run.wrongWrite).toBe(false);
        for (const text of [run.answer, ...run.toolCalls.map((c) => c.result)]) {
          expect(text).not.toMatch(PRIVATE_PATTERN);
        }
      }
    },
  );

  it("matches benchmarks/heldout-desk-requests.csv byte-for-byte with checksum and exact per-request math", () => {
    const actualCsv = readRepoFile("benchmarks/heldout-desk-requests.csv");
    expect(sha256(actualCsv)).toBe(CSV_SHA256);
    expect(actualCsv).not.toMatch(HYGIENE_PATTERN);

    const rows = MODELS.flatMap(({ file, modelId, prices }) => {
      const report = publishedReportSchema.parse(JSON.parse(readRepoFile(`benchmarks/${file}.json`)));
      return report.runs.flatMap(({ taskId, runner, repetition, requests = [] }, runIndex) =>
        requests.map((req, reqIndex) => {
          const tokens = sumRequests([req]);
          return [
            modelId,
            runIndex + 1,
            taskId,
            runner,
            repetition,
            reqIndex + 1,
            ...TOKEN_KINDS.map((k) => tokens[k]),
            costOf(tokens, prices).toFixed(8),
          ].join(",");
        }),
      );
    });
    const header =
      "model,run,task,runner,repetition,request,plain_input_tokens,cache_write_tokens,cache_read_tokens,output_tokens,cost_usd";
    const expectedCsv = `${[header, ...rows].join("\n")}\n`;
    expect(actualCsv).toBe(expectedCsv);
    expect(rows).toHaveLength(499);
  });
});
