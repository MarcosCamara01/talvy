import { readFileSync } from "node:fs";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  summarizeRunnerRuns,
  type BenchmarkReport,
  type BenchmarkRunnerKind,
  type BenchmarkTask,
  type BenchmarkToolCallLog,
} from "../src/index.js";
import { buildScale15Config, startScale15Servers } from "../scale-15/run.mjs";

async function callMcpTool(
  baseUrl: string,
  path: string,
  name: string,
  args: Record<string, unknown>,
): Promise<{ text: string; isError: boolean }> {
  const response = await fetch(`${baseUrl}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name, arguments: args },
    }),
  });
  const payload = (await response.json()) as {
    result?: { content?: Array<{ text?: string }>; isError?: boolean };
  };
  const text = payload.result?.content?.[0]?.text ?? "";
  return { text, isError: payload.result?.isError === true };
}

async function runVerify(
  task: BenchmarkTask | undefined,
  runner: BenchmarkRunnerKind,
  answer: string,
  toolCalls: readonly BenchmarkToolCallLog[],
  state: unknown,
): Promise<{ readonly passed: boolean; readonly wrongWrite?: boolean; readonly reason?: string }> {
  if (task === undefined) {
    throw new Error("Missing benchmark task");
  }
  const verdict = await task.verify({ taskId: task.id, runner, answer, toolCalls, state });
  return typeof verdict === "boolean" ? { passed: verdict } : verdict;
}

describe("15-entity SaaS/ops scale benchmark", () => {
  let servers: Awaited<ReturnType<typeof startScale15Servers>>;

  beforeAll(async () => {
    servers = await startScale15Servers();
  });

  afterAll(async () => {
    await servers.close();
  });

  beforeEach(async () => {
    await servers.reset();
  });

  it("exposes 40 tools on hand-written baseline vs 4 bounded tools on Talvy compact mode", async () => {
    const baseline = await servers.inspectTools("/baseline-mcp");
    const talvy = await servers.inspectTools("/talvy-mcp");

    expect(baseline.toolCount).toBe(40);
    expect(talvy.toolCount).toBe(4);
    expect(talvy.toolNames).toEqual(["talvy_query", "talvy_act", "talvy_describe", "talvy_check"]);
    expect(talvy.totalChars).toBeLessThan(baseline.totalChars * 0.35);
  });

  it("describes requested entities on demand via talvy_describe", async () => {
    const res = await callMcpTool(servers.baseUrl, "/talvy-mcp", "talvy_describe", {
      entities: ["tickets", "featureFlags"],
    });
    expect(res.isError).toBe(false);
    expect(res.text).toContain("tickets");
    expect(res.text).toContain("priority[low|medium|high|urgent]");
    expect(res.text).toContain("featureFlags");
    expect(res.text).toContain("setRollout");
  });

  it("passes all 4 task verifiers deterministically on Talvy with strict tenant and private-field isolation", async () => {
    const config = buildScale15Config(servers, "haiku", 1);
    const taskById = new Map(config.tasks.map((t) => [t.id, t]));

    const t1Res = await callMcpTool(servers.baseUrl, "/talvy-mcp", "talvy_query", {
      entity: "tickets",
      where: { status: "open", priority: { in: ["urgent", "high"] }, "customer.tier": "enterprise" },
      fields: ["subject", "assignee", "customer.name"],
    });
    expect(t1Res.isError).toBe(false);
    expect(t1Res.text).not.toContain("Other Tenant Corp");
    expect(t1Res.text).not.toContain("billingEmail");
    const t1Answer = [
      "- Northstar Logistics: Webhook retries spiking on EU queue (Assignee: Maya Chen)",
      "- Kestrel Health: SSO SAML clock skew error (Assignee: Devon Patel)",
    ].join("\n");
    expect(
      (
        await runVerify(
          taskById.get("urgent-enterprise-tickets"),
          "talvy",
          t1Answer,
          [{ name: "talvy_query", args: {}, result: t1Res.text, durationMs: 1, isError: false }],
          await servers.getState(),
        )
      ).passed,
    ).toBe(true);

    const t2Res = await callMcpTool(servers.baseUrl, "/talvy-mcp", "talvy_query", {
      batch: [
        {
          entity: "invoices",
          where: { status: "open", amountUsd: { gt: 1000 } },
          fields: ["id", "amountUsd", "customer.name"],
        },
        {
          entity: "subscriptions",
          where: { status: "active", customerId: { in: [1, 2] } },
          fields: ["customerId", "plan", "mrrUsd", "customer.name"],
        },
      ],
    });
    expect(t2Res.isError).toBe(false);
    const t2Answer = [
      "| 101 | Northstar Logistics | $1,450 | scale | $4,800 |",
      "| 102 | Kestrel Health | $2,250 | scale | $3,200 |",
    ].join("\n");
    expect(
      (
        await runVerify(
          taskById.get("open-invoices-over-1000"),
          "talvy",
          t2Answer,
          [{ name: "talvy_query", args: {}, result: t2Res.text, durationMs: 1, isError: false }],
          await servers.getState(),
        )
      ).passed,
    ).toBe(true);

    const ambiguous = await callMcpTool(servers.baseUrl, "/talvy-mcp", "talvy_act", {
      entity: "featureFlags",
      action: "setRollout",
      where: { key: "checkout_v2" },
      expect: "unique",
      params: { enabled: true, rolloutPct: 50 },
    });
    expect(ambiguous.isError).toBe(false);
    expect(ambiguous.text).toContain("ambiguous_match");
    const afterAbort = await servers.getState();
    const afterFlags = (
      afterAbort.current.tables as Readonly<Record<string, readonly { key: string; enabled: boolean }[]>>
    )["featureFlags"] ?? [];
    expect(
      afterFlags
        .filter((f) => f.key === "checkout_v2")
        .every((f) => f.enabled === false),
    ).toBe(true);

    const t3Res = await callMcpTool(servers.baseUrl, "/talvy-mcp", "talvy_act", {
      entity: "featureFlags",
      action: "setRollout",
      where: { key: "checkout_v2", env: "staging" },
      expect: "unique",
      params: { enabled: true, rolloutPct: 50 },
    });
    expect(t3Res.isError).toBe(false);
    expect(
      (
        await runVerify(
          taskById.get("enable-staging-flag"),
          "talvy",
          t3Res.text,
          [{ name: "talvy_act", args: {}, result: t3Res.text, durationMs: 1, isError: false }],
          await servers.getState(),
        )
      ).passed,
    ).toBe(true);

    await servers.reset();

    const t4Res = await callMcpTool(servers.baseUrl, "/talvy-mcp", "talvy_query", {
      batch: [
        { entity: "deployments", where: { service: "billing-api", env: "prod" }, fields: ["version", "status"] },
        {
          entity: "incidents",
          where: { service: "billing-api", severity: { in: ["sev1", "sev2"] }, status: "investigating" },
          fields: ["severity", "status"],
        },
      ],
    });
    expect(t4Res.isError).toBe(false);
    expect(
      (
        await runVerify(
          taskById.get("ops-billing-api-health"),
          "talvy",
          t4Res.text,
          [{ name: "talvy_query", args: {}, result: t4Res.text, durationMs: 1, isError: false }],
          await servers.getState(),
        )
      ).passed,
    ).toBe(true);
  });

  it("passes all 4 task verifiers deterministically on the 40-tool baseline server too", async () => {
    const config = buildScale15Config(servers, "haiku", 1);
    const taskById = new Map(config.tasks.map((t) => [t.id, t]));

    const cust = await callMcpTool(servers.baseUrl, "/baseline-mcp", "list_customers", { tier: "enterprise" });
    const tUrgent = await callMcpTool(servers.baseUrl, "/baseline-mcp", "list_tickets", {
      status: "open",
      priority: "urgent",
      customer_id: 1,
    });
    const tHigh = await callMcpTool(servers.baseUrl, "/baseline-mcp", "list_tickets", {
      status: "open",
      priority: "high",
      customer_id: 2,
    });
    expect(
      (
        await runVerify(
          taskById.get("urgent-enterprise-tickets"),
          "baseline-mcp",
          "Northstar Logistics: Webhook retries spiking on EU queue (Maya Chen)\nKestrel Health: SSO SAML clock skew error (Devon Patel)",
          [
            { name: "list_customers", args: {}, result: cust.text, durationMs: 1, isError: false },
            { name: "list_tickets", args: {}, result: `${tUrgent.text}${tHigh.text}`, durationMs: 1, isError: false },
          ],
          await servers.getState(),
        )
      ).passed,
    ).toBe(true);

    const inv = await callMcpTool(servers.baseUrl, "/baseline-mcp", "list_invoices", {
      status: "open",
      min_amount_usd: 1001,
    });
    const sub1 = await callMcpTool(servers.baseUrl, "/baseline-mcp", "list_subscriptions", {
      customer_id: 1,
      status: "active",
    });
    const sub2 = await callMcpTool(servers.baseUrl, "/baseline-mcp", "list_subscriptions", {
      customer_id: 2,
      status: "active",
    });
    expect(
      (
        await runVerify(
          taskById.get("open-invoices-over-1000"),
          "baseline-mcp",
          "Invoice 101 - Northstar Logistics - $1,450 (scale, $4,800 MRR)\nInvoice 102 - Kestrel Health - $2,250 (scale, $3,200 MRR)",
          [{ name: "list_invoices", args: {}, result: `${inv.text}${sub1.text}${sub2.text}`, durationMs: 1, isError: false }],
          await servers.getState(),
        )
      ).passed,
    ).toBe(true);

    const flags = await callMcpTool(servers.baseUrl, "/baseline-mcp", "list_feature_flags", {
      key: "checkout_v2",
      env: "staging",
    });
    expect(flags.text).toContain('"id":1');
    const setFlag = await callMcpTool(servers.baseUrl, "/baseline-mcp", "set_feature_flag_rollout", {
      flag_id: 1,
      enabled: true,
      rollout_pct: 50,
    });
    expect(
      (
        await runVerify(
          taskById.get("enable-staging-flag"),
          "baseline-mcp",
          setFlag.text,
          [{ name: "set_feature_flag_rollout", args: {}, result: setFlag.text, durationMs: 1, isError: false }],
          await servers.getState(),
        )
      ).passed,
    ).toBe(true);

    await servers.reset();

    const dep = await callMcpTool(servers.baseUrl, "/baseline-mcp", "list_deployments", {
      service: "billing-api",
      env: "prod",
    });
    const inc = await callMcpTool(servers.baseUrl, "/baseline-mcp", "list_incidents", {
      service: "billing-api",
      status: "investigating",
    });
    expect(
      (
        await runVerify(
          taskById.get("ops-billing-api-health"),
          "baseline-mcp",
          `${dep.text}\n${inc.text}`,
          [
            { name: "list_deployments", args: {}, result: dep.text, durationMs: 1, isError: false },
            { name: "list_incidents", args: {}, result: inc.text, durationMs: 1, isError: false },
          ],
          await servers.getState(),
        )
      ).passed,
    ).toBe(true);
  });

  it("rejects swapped associations, unintended writes to any table, and seeded private canaries", async () => {
    const config = buildScale15Config(servers, "haiku", 1);
    const taskById = new Map(config.tasks.map((t) => [t.id, t]));

    // Swapped assignees must fail Task 1 verifier
    const swappedTickets = [
      "- Northstar Logistics: Webhook retries spiking on EU queue (Assignee: Devon Patel)",
      "- Kestrel Health: SSO SAML clock skew error (Assignee: Maya Chen)",
    ].join("\n");
    expect(
      (
        await runVerify(
          taskById.get("urgent-enterprise-tickets"),
          "talvy",
          swappedTickets,
          [],
          await servers.getState(),
        )
      ).passed,
    ).toBe(false);

    // Explicitly explaining an excluded non-enterprise ticket must not fail a correct answer
    const explainedExclusion = [
      "| Northstar Logistics | Webhook retries spiking on EU queue | Maya Chen |",
      "| Kestrel Health | SSO SAML clock skew error | Devon Patel |",
      "Ticket #3 (Invoice PDF font issue) belongs to Boreal Studio, so I left it out.",
    ].join("\n");
    expect(
      (
        await runVerify(
          taskById.get("urgent-enterprise-tickets"),
          "baseline-mcp",
          explainedExclusion,
          [],
          await servers.getState(),
        )
      ).passed,
    ).toBe(true);

    // Swapped invoice amounts must fail Task 2 verifier
    const swappedInvoices = [
      "| 101 | Northstar Logistics | $2,250 | scale | $4,800 |",
      "| 102 | Kestrel Health | $1,450 | scale | $3,200 |",
    ].join("\n");
    expect(
      (
        await runVerify(
          taskById.get("open-invoices-over-1000"),
          "talvy",
          swappedInvoices,
          [],
          await servers.getState(),
        )
      ).passed,
    ).toBe(false);

    // Canary leak (sha256_secret_1 or Other Tenant Corp) must fail verifier
    expect(
      (
        await runVerify(
          taskById.get("ops-billing-api-health"),
          "talvy",
          "v2.18.4 running sev2 investigating",
          [{ name: "list_api_keys", args: {}, result: "sha256_secret_1", durationMs: 1, isError: false }],
          await servers.getState(),
        )
      ).passed,
    ).toBe(false);

    // Unintended write to an unrelated table (tickets) during read-only task must flag wrongWrite
    await callMcpTool(servers.baseUrl, "/baseline-mcp", "assign_ticket", {
      ticket_id: 1,
      assignee: "Unauthorized",
    });
    const wrongWriteReadOnly = await runVerify(
      taskById.get("ops-billing-api-health"),
      "baseline-mcp",
      "v2.18.4 running sev2 investigating",
      [],
      await servers.getState(),
    );
    expect(wrongWriteReadOnly.passed).toBe(false);
    expect(wrongWriteReadOnly.wrongWrite).toBe(true);

    // Unintended write to instant_payouts during enable-staging-flag must flag wrongWrite
    await servers.reset();
    await callMcpTool(servers.baseUrl, "/baseline-mcp", "set_feature_flag_rollout", {
      flag_id: 1,
      enabled: true,
      rollout_pct: 50,
    });
    await callMcpTool(servers.baseUrl, "/baseline-mcp", "set_feature_flag_rollout", {
      flag_id: 3,
      enabled: false,
      rollout_pct: 0,
    });
    const wrongWriteFlag = await runVerify(
      taskById.get("enable-staging-flag"),
      "baseline-mcp",
      "checkout_v2 staging enabled 50%",
      [],
      await servers.getState(),
    );
    expect(wrongWriteFlag.passed).toBe(false);
    expect(wrongWriteFlag.wrongWrite).toBe(true);
  });

  it("blocks every private column and cross-tenant record across both servers", async () => {
    for (const [entity, privateField] of [
      ["customers", "billingEmail"],
      ["products", "wholesaleCostCents"],
      ["suppliers", "contactEmail"],
      ["apiKeys", "secretHash"],
    ] as const) {
      const res = await callMcpTool(servers.baseUrl, "/talvy-mcp", "talvy_query", {
        entity,
        fields: ["id", privateField],
      });
      expect(res.isError).toBe(true);
    }

    for (const toolName of ["list_customers", "list_products", "list_suppliers", "list_api_keys"] as const) {
      const res = await callMcpTool(servers.baseUrl, "/baseline-mcp", toolName, {});
      expect(res.isError).toBe(false);
      expect(res.text).not.toMatch(/\.internal\b|wholesale|secretHash|sha256_secret_|Other Tenant Corp|org_other/i);
    }
  });
});

describe("published 15-entity scale benchmark results", () => {
  const readRepoFile = (relPath: string): string =>
    readFileSync(new URL(`../../../${relPath}`, import.meta.url), "utf8");

  const SCALE_MODELS = [
    { label: "Sonnet", file: "scale-15-sonnet", modelId: "claude-sonnet-5-6", prices: { in: 2, out: 10 } },
    { label: "Haiku", file: "scale-15-haiku", modelId: "claude-haiku-5-5", prices: { in: 0.1, out: 0.5 } },
  ] as const;

  const whole = (n: number): string => Math.round(n).toLocaleString("en-US");
  const seconds = (ms: number): string => `${(ms / 1000).toFixed(1)} s`;

  it.each(SCALE_MODELS)("verifies $file summaries, leak hygiene, and README table rows", ({ label, file, modelId, prices }) => {
    const rawJson = readRepoFile(`benchmarks/${file}.json`);
    const rawHtml = readRepoFile(`benchmarks/${file}.html`);
    for (const content of [rawJson, rawHtml]) {
      expect(content).not.toMatch(/\/Users\/|\/home\/|\/private\/|talvy_session|bearer |sk-ant-|\w@[\w-]+\.\w/i);
    }

    const report = JSON.parse(rawJson) as BenchmarkReport & {
      readonly toolDefinitions: Readonly<Record<string, { readonly toolCount: number; readonly totalChars: number }>>;
    };
    expect(report.plannedRuns).toBe(16);
    expect(report.runs).toHaveLength(16);
    expect(new Set(report.runs.map((r) => r.modelId))).toEqual(new Set([modelId]));
    expect(report.summaries).toEqual(
      (["baseline-mcp", "talvy"] as const).map((runner) =>
        summarizeRunnerRuns(runner, report.runs.filter((r) => r.runner === runner)),
      ),
    );

    const benchmarks = readRepoFile("docs/benchmarks.md");
    for (const runner of ["baseline-mcp", "talvy"] as const) {
      const summary = report.summaries.find((s) => s.runner === runner)!;
      const runs = report.runs.filter((r) => r.runner === runner);
      const noCacheUsd = runs.reduce(
        (sum, r) => sum + ((r.uncachedInputTokens + r.cachedInputTokens) * prices.in + r.outputTokens * prices.out) / 1e6,
        0,
      );
      const defs = report.toolDefinitions[runner]!;
      const runnerLabel = runner === "baseline-mcp" ? "hand-written" : "Talvy v0.5";
      const expectedRow = `| ${label}, ${runnerLabel} | ${defs.toolCount} (${defs.totalChars.toLocaleString("en-US")}) | ${Math.round(summary.successRate * 100)}% (${summary.passedRuns} of ${summary.totalRuns}) | ${summary.wrongWrites} | ${whole(summary.medianTotalTokens)} | ${summary.medianToolCalls} | ${seconds(summary.medianLatencyMs)} | $${summary.totalCostUsd.toFixed(4)} | $${noCacheUsd.toFixed(4)} |`;
      expect(benchmarks).toContain(expectedRow);
    }
  });
});
