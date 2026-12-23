import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createClient, type Client as LibsqlClient } from "@libsql/client";
import {
  createTalvyRuntime,
  defineAction,
  type TalvyContext,
} from "@talvy/core";
import {
  createDrizzleSessionStore,
  drizzleEntity,
  ensureTalvySessionStoreSchema,
} from "@talvy/drizzle";
import { createTalvyMcpHttpHandler } from "@talvy/mcp";
import { eq, inArray } from "drizzle-orm";
import { drizzle } from "drizzle-orm/libsql";
import { integer, sqliteTable, text } from "drizzle-orm/sqlite-core";
import { afterEach, describe, expect, it } from "vitest";
import { z } from "zod";
import {
  BenchmarkRegressionError,
  defaultModelPricing,
  defineBenchmark,
  estimateCostUsd,
  evaluateRegressions,
  formatBenchmarkHtml,
  formatTerminalTable,
  median,
  percentile,
  runBenchmark,
  summarizeRunnerRuns,
  type BenchmarkReport,
  type BenchmarkSetup,
  type BrowserPageSnapshot,
  type TaskRunRecord,
} from "../src/index.js";

const ordersTable = sqliteTable("orders", {
  id: integer("id").primaryKey(),
  tenantId: text("tenant_id").notNull(),
  customer: text("customer").notNull(),
  status: text("status").notNull(),
  note: text("note").notNull(),
  priority: integer("priority", { mode: "boolean" }).notNull(),
  totalCents: integer("total_cents").notNull(),
});

const orderSchema = z.object({
  id: z.number().int(),
  tenantId: z.string(),
  customer: z.string(),
  status: z.string(),
  note: z.string(),
  priority: z.boolean(),
  totalCents: z.number().int(),
});

const updateBodySchema = z.object({
  orderId: z.number().int(),
  status: z.enum(["pending", "packed", "shipped"]),
  note: z.string(),
  priority: z.boolean(),
});

const snapshotSchema = z.object({
  url: z.string(),
  title: z.string(),
  headings: z.array(z.string()),
  text: z.string(),
  controls: z.array(
    z.object({
      ref: z.string(),
      tag: z.string(),
      type: z.string().exactOptional(),
      name: z.string().exactOptional(),
      text: z.string().exactOptional(),
      value: z.string().exactOptional(),
      checked: z.boolean().exactOptional(),
    }),
  ),
});

const selectToolResultSchema = z.object({
  count: z.number().int(),
  ref: z.string().min(1),
});

const benchmarkCtx: TalvyContext = {
  tenantId: "tenant_bench",
  userId: "user_operator",
  sessionId: "sess_bench_1",
  roles: ["admin", "operator"],
};

const orderStateArraySchema = z.array(orderSchema);

const sampleSetup: BenchmarkSetup = {
  systemPrompt: "Help the user.",
  maxSteps: 12,
  tasks: [{ id: "task-1", prompt: "Do the first task." }],
};

function makeSampleRun(overrides: Partial<TaskRunRecord> = {}): TaskRunRecord {
  return {
    taskId: "task-1",
    runner: "talvy",
    repetition: 1,
    passed: true,
    wrongWrite: false,
    answer: "done",
    durationMs: 100,
    toolCalls: [],
    toolCallCount: 2,
    uncachedInputTokens: 400,
    cachedInputTokens: 100,
    outputTokens: 50,
    totalTokens: 550,
    costUsd: 0.002,
    ...overrides,
  };
}

async function readNodeRequestBody(req: IncomingMessage): Promise<Uint8Array> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
  }
  return new Uint8Array(Buffer.concat(chunks));
}

async function writeWebResponse(
  res: ServerResponse,
  webResponse: Response,
): Promise<void> {
  res.statusCode = webResponse.status;
  webResponse.headers.forEach((value, key) => {
    res.setHeader(key, value);
  });
  const body = new Uint8Array(await webResponse.arrayBuffer());
  res.end(body);
}

function renderStorefrontHtml(
  rows: readonly {
    readonly id: number;
    readonly customer: string;
    readonly status: string;
    readonly note: string;
    readonly priority: boolean;
  }[],
): string {
  const options = rows
    .map((row) => `<option value="${row.id}">#${row.id} - ${row.customer}</option>`)
    .join("");
  const tableRows = rows
    .map(
      (row) =>
        `<tr data-order-id="${row.id}"><td>#${row.id}</td><td>${row.customer}</td><td class="status">${row.status}</td><td class="note">${row.note}</td><td class="priority">${row.priority ? "yes" : "no"}</td></tr>`,
    )
    .join("");

  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <title>Talvy Storefront Orders</title>
</head>
<body>
  <h1>Storefront Orders</h1>
  <div id="stale-banner" data-agent-ref="e999">Pre-existing stale attribute</div>
  <div id="feedback">Ready</div>
  <table>
    <thead>
      <tr><th>Order</th><th>Customer</th><th>Status</th><th>Note</th><th>Priority</th></tr>
    </thead>
    <tbody id="orders-body">${tableRows}</tbody>
  </table>
  <form id="order-form">
    <label for="orderId">Order</label>
    <select id="orderId" name="orderId">${options}</select>
    <label for="status">Status</label>
    <select id="status" name="status">
      <option value="pending">Pending</option>
      <option value="packed">Packed</option>
      <option value="shipped">Shipped</option>
    </select>
    <label for="note">Shipping Note</label>
    <input id="note" name="note" type="text" value="" />
    <label><input id="priority" name="priority" type="checkbox" /> Priority Handling</label>
    <button id="submit-btn" type="submit">Update Order</button>
  </form>
  <script>
    const form = document.getElementById("order-form");
    form.addEventListener("submit", async (event) => {
      event.preventDefault();
      const orderId = Number(document.getElementById("orderId").value);
      const status = document.getElementById("status").value;
      const note = document.getElementById("note").value;
      const priority = document.getElementById("priority").checked;
      const response = await fetch("/api/orders/update", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ orderId, status, note, priority }),
      });
      const updated = await response.json();
      const tbody = document.getElementById("orders-body");
      tbody.innerHTML = updated.orders
        .map((row) =>
          '<tr data-order-id="' + row.id + '"><td>#' + row.id + '</td><td>' + row.customer +
          '</td><td class="status">' + row.status + '</td><td class="note">' + row.note +
          '</td><td class="priority">' + (row.priority ? 'yes' : 'no') + '</td></tr>'
        )
        .join("");
      document.getElementById("feedback").textContent =
        "Updated order #" + orderId + " to " + status + " (" + note + ")";
    });
  </script>
</body>
</html>`;
}

describe("stats", () => {
  it("computes median and percentiles accurately", () => {
    expect(median([])).toBe(0);
    expect(median([10])).toBe(10);
    expect(median([30, 10, 20])).toBe(20);
    expect(median([40, 10, 30, 20])).toBe(25);

    expect(percentile([], 95)).toBe(0);
    expect(percentile([10, 20, 30, 40, 50], 0)).toBe(10);
    expect(percentile([10, 20, 30, 40, 50], 50)).toBe(30);
    expect(percentile([10, 20, 30, 40, 50], 95)).toBe(48);
    expect(percentile([10, 20, 30, 40, 50], 100)).toBe(50);
  });

  it("estimates USD cost with cached and uncached input rates", () => {
    const pricing = defaultModelPricing({
      kind: "anthropic",
      model: "claude-sonnet-4-5",
    });
    expect(pricing.inputPerMillionUsd).toBe(3);
    expect(pricing.cachedInputPerMillionUsd).toBe(0.3);
    expect(pricing.outputPerMillionUsd).toBe(15);

    const cost = estimateCostUsd(
      {
        uncachedInputTokens: 500_000,
        cachedInputTokens: 1_000_000,
        outputTokens: 100_000,
      },
      pricing,
    );
    expect(cost).toBeCloseTo(1.5 + 0.3 + 1.5, 6);
  });

  it("evaluates regression thresholds for both passing and failing reports", () => {
    const browserRuns = [
      makeSampleRun({ runner: "browser", durationMs: 200, totalTokens: 2000 }),
      makeSampleRun({ runner: "browser", durationMs: 220, totalTokens: 2200 }),
    ];
    const talvyGoodRuns = [
      makeSampleRun({ runner: "talvy", durationMs: 80, totalTokens: 600 }),
      makeSampleRun({ runner: "talvy", durationMs: 90, totalTokens: 650 }),
    ];

    const passingReport: Omit<BenchmarkReport, "regression"> = {
      name: "Passing Suite",
      generatedAt: "2026-01-01T00:00:00.000Z",
      repetitions: 2,
      plannedRuns: 4,
      providerKind: "mock",
      model: "mock-executor",
      setup: sampleSetup,
      runners: ["browser", "talvy"],
      summaries: [
        summarizeRunnerRuns("browser", browserRuns),
        summarizeRunnerRuns("talvy", talvyGoodRuns),
      ],
      runs: [...browserRuns, ...talvyGoodRuns],
    };

    const passCheck = evaluateRegressions(passingReport, {
      minSuccessRate: 0.95,
      maxWrongWrites: 0,
      maxLatencyRegressionPct: 10,
      maxTokenRegressionPct: 10,
    });
    expect(passCheck.passed).toBe(true);
    expect(passCheck.violations).toHaveLength(0);

    const talvyBadRuns = [
      makeSampleRun({
        runner: "talvy",
        passed: false,
        wrongWrite: true,
        durationMs: 500,
        totalTokens: 5000,
      }),
      makeSampleRun({
        runner: "talvy",
        passed: true,
        wrongWrite: false,
        durationMs: 600,
        totalTokens: 6000,
      }),
    ];

    const failingReport: Omit<BenchmarkReport, "regression"> = {
      ...passingReport,
      summaries: [
        summarizeRunnerRuns("browser", browserRuns),
        summarizeRunnerRuns("talvy", talvyBadRuns),
      ],
      runs: [...browserRuns, ...talvyBadRuns],
    };

    const failCheck = evaluateRegressions(failingReport, {
      minSuccessRate: 0.9,
      maxWrongWrites: 0,
      maxLatencyRegressionPct: 10,
      maxTokenRegressionPct: 10,
    });
    expect(failCheck.passed).toBe(false);
    expect(failCheck.violations.map((v) => v.metric).sort()).toEqual([
      "latency",
      "successRate",
      "tokens",
      "wrongWrites",
    ]);
  });
});

describe("defineBenchmark validation & HTML escaping", () => {
  it("rejects invalid benchmark configurations", () => {
    expect(() =>
      defineBenchmark({
        appUrl: "http://127.0.0.1:9999",
        provider: { kind: "mock" },
        tasks: [],
      }),
    ).toThrow(/at least one task/i);

    expect(() =>
      defineBenchmark({
        appUrl: "http://127.0.0.1:9999",
        repetitions: 0,
        provider: { kind: "mock" },
        tasks: [{ id: "t1", prompt: "test", verify: () => true }],
      }),
    ).toThrow(/positive integer/i);

    expect(() =>
      defineBenchmark({
        runners: ["talvy"],
        provider: { kind: "mock" },
        tasks: [{ id: "t1", prompt: "test", verify: () => true }],
      }),
    ).toThrow(/talvyMcp.*mcpUrl/i);
  });

  it("escapes untrusted HTML content in generated reports", () => {
    const xss = '<script>alert("xss")</script>';
    const run = makeSampleRun({
      taskId: xss,
      answer: xss,
      reason: xss,
      passed: false,
      modelId: xss,
      toolCalls: [{ name: xss, args: { [xss]: xss }, durationMs: 1, isError: true, result: xss }],
    });
    const report: BenchmarkReport = {
      name: `Suite ${xss}`,
      generatedAt: "2026-01-01T00:00:00.000Z",
      repetitions: 1,
      plannedRuns: 1,
      providerKind: "mock",
      model: xss,
      setup: { systemPrompt: xss, maxSteps: 1, tasks: [{ id: xss, prompt: xss }] },
      runners: ["talvy"],
      summaries: [summarizeRunnerRuns("talvy", [run])],
      runs: [run],
      regression: {
        passed: false,
        violations: [
          {
            runner: "talvy",
            metric: "successRate",
            actual: 0,
            threshold: 1,
            message: `failed ${xss}`,
          },
        ],
      },
    };

    const html = formatBenchmarkHtml(report);
    expect(html).not.toContain("<script>");
    expect(html).toContain("&lt;script&gt;alert(&quot;xss&quot;)&lt;/script&gt;");
  });
});

describe("end-to-end benchmark (real Playwright browser + real Talvy MCP HTTP)", () => {
  let libsql: LibsqlClient | undefined;
  let serverClose: (() => Promise<void>) | undefined;
  let tempOutDir: string | undefined;

  afterEach(async () => {
    if (serverClose !== undefined) {
      await serverClose();
      serverClose = undefined;
    }
    if (libsql !== undefined) {
      libsql.close();
      libsql = undefined;
    }
    if (tempOutDir !== undefined) {
      await rm(tempOutDir, { recursive: true, force: true });
      tempOutDir = undefined;
    }
  });

  it("runs browser and talvy runners across 2 repetitions and writes JSON/HTML artifacts", async () => {
    libsql = createClient({ url: ":memory:" });
    const db = drizzle(libsql);

    await libsql.execute(`
      CREATE TABLE orders (
        id INTEGER PRIMARY KEY,
        tenant_id TEXT NOT NULL,
        customer TEXT NOT NULL,
        status TEXT NOT NULL,
        note TEXT NOT NULL,
        priority INTEGER NOT NULL,
        total_cents INTEGER NOT NULL
      )
    `);
    await ensureTalvySessionStoreSchema(libsql);

    const seedOrders = async (): Promise<void> => {
      await db.delete(ordersTable);
      await db.insert(ordersTable).values([
        {
          id: 101,
          tenantId: "tenant_bench",
          customer: "Ada Lovelace",
          status: "pending",
          note: "Standard",
          priority: false,
          totalCents: 4200,
        },
        {
          id: 102,
          tenantId: "tenant_bench",
          customer: "Grace Hopper",
          status: "pending",
          note: "",
          priority: false,
          totalCents: 9900,
        },
      ]);
    };

    await seedOrders();

    const ordersEntity = drizzleEntity({
      name: "orders",
      db,
      table: ordersTable,
      schema: orderSchema,
      expose: ["id", "customer", "status", "note", "priority", "totalCents"],
      scope: (ctx, table) => eq(table.tenantId, ctx.tenantId),
      filters: {
        id: ["eq"],
        status: ["eq"],
      },
      actions: {
        update_status: defineAction({
          risk: "reversible",
          description: "Update order status, note, and priority flag.",
          params: {
            status: z.enum(["pending", "packed", "shipped"]),
            note: z.string(),
            priority: z.boolean(),
          },
          authorize: ({ ctx }) => ctx.roles.includes("operator"),
          execute: async ({ ids, params, tx }) => {
            const numericIds = ids.filter((id): id is number => typeof id === "number");
            await tx
              .update(ordersTable)
              .set({
                status: params.status,
                note: params.note,
                priority: params.priority,
              })
              .where(inArray(ordersTable.id, numericIds));
            return { updatedIds: numericIds, status: params.status };
          },
        }),
      },
    });

    const store = createDrizzleSessionStore(db);
    const runtime = createTalvyRuntime({
      entities: [ordersEntity],
      store,
    });

    const mcpHandler = createTalvyMcpHttpHandler({
      name: "talvy-bench-store",
      version: "0.2.0",
      runtime,
      getContext: () => benchmarkCtx,
    });

    const httpServer = createServer((req, res) => {
      void (async () => {
        const host = req.headers.host ?? "127.0.0.1";
        const url = new URL(req.url ?? "/", `http://${host}`);

        if (url.pathname === "/mcp") {
          const headers = new Headers();
          for (const [key, value] of Object.entries(req.headers)) {
            if (Array.isArray(value)) {
              for (const item of value) {
                headers.append(key, item);
              }
            } else if (value !== undefined) {
              headers.set(key, value);
            }
          }
          const method = req.method ?? "GET";
          const hasBody = method !== "GET" && method !== "HEAD";
          const bodyBytes = hasBody ? await readNodeRequestBody(req) : undefined;
          const webReq = new Request(url.toString(), {
            method,
            headers,
            ...(bodyBytes !== undefined ? { body: Buffer.from(bodyBytes) } : {}),
          });
          const webRes = await mcpHandler(webReq);
          await writeWebResponse(res, webRes);
          return;
        }

        if (url.pathname === "/" && req.method === "GET") {
          const rows = await db.select().from(ordersTable);
          res.statusCode = 200;
          res.setHeader("content-type", "text/html; charset=utf-8");
          res.end(renderStorefrontHtml(rows));
          return;
        }

        if (url.pathname === "/api/orders/update" && req.method === "POST") {
          const rawBody = await readNodeRequestBody(req);
          const parsed = updateBodySchema.parse(
            JSON.parse(Buffer.from(rawBody).toString("utf8")),
          );
          await db
            .update(ordersTable)
            .set({
              status: parsed.status,
              note: parsed.note,
              priority: parsed.priority,
            })
            .where(eq(ordersTable.id, parsed.orderId));
          const orders = await db.select().from(ordersTable);
          res.statusCode = 200;
          res.setHeader("content-type", "application/json; charset=utf-8");
          res.end(JSON.stringify({ ok: true, orders }));
          return;
        }

        res.statusCode = 404;
        res.end("Not Found");
      })().catch((error: unknown) => {
        res.statusCode = 500;
        res.end(error instanceof Error ? error.message : String(error));
      });
    });

    await new Promise<void>((resolve) => {
      httpServer.listen(0, "127.0.0.1", () => resolve());
    });
    serverClose = () =>
      new Promise<void>((resolve, reject) => {
        httpServer.close((err) => {
          if (err !== undefined && err !== null) {
            reject(err);
          } else {
            resolve();
          }
        });
      });

    const address = httpServer.address();
    if (address === null || typeof address === "string") {
      throw new Error("Expected TCP server address");
    }
    const port = address.port;
    const baseUrl = `http://127.0.0.1:${port}`;
    tempOutDir = await mkdtemp(join(tmpdir(), "talvy-bench-out-"));

    const observedBrowserSnapshots: BrowserPageSnapshot[] = [];

    const report = await runBenchmark(
      {
        name: "Storefront Orders Benchmark <v0.1>",
        appUrl: `${baseUrl}/`,
        mcpUrl: `${baseUrl}/mcp`,
        runners: ["browser", "talvy"],
        repetitions: 2,
        provider: {
          kind: "mock",
          pricing: {
            inputPerMillionUsd: 3,
            cachedInputPerMillionUsd: 0.3,
            outputPerMillionUsd: 15,
          },
          execute: async ({ runner, callTool }) => {
            if (runner === "browser") {
              const initial = snapshotSchema.parse(
                await callTool("browser_snapshot", {}),
              );
              observedBrowserSnapshots.push(initial);

              expect(initial.controls.some((c) => c.ref === "e999")).toBe(false);
              expect(initial.controls[0]?.ref).toBe("e1");

              const orderSelect = initial.controls.find((c) => c.name === "orderId");
              const statusSelect = initial.controls.find((c) => c.name === "status");
              const noteInput = initial.controls.find((c) => c.name === "note");
              const priorityBox = initial.controls.find((c) => c.name === "priority");
              const submitButton = initial.controls.find(
                (c) => c.tag === "button" && c.text === "Update Order",
              );

              expect(orderSelect).toBeDefined();
              expect(statusSelect).toBeDefined();
              expect(noteInput).toBeDefined();
              expect(priorityBox).toBeDefined();
              expect(submitButton).toBeDefined();

              const afterOrder = snapshotSchema.parse(
                await callTool("browser_select", {
                  ref: orderSelect?.ref ?? "e1",
                  value: "102",
                }),
              );
              expect(afterOrder.controls.map((c) => c.ref)).toEqual(initial.controls.map((c) => c.ref));

              const nextStatusSelect = afterOrder.controls.find((c) => c.name === "status");
              const afterStatus = snapshotSchema.parse(
                await callTool("browser_select", {
                  ref: nextStatusSelect?.ref ?? "",
                  value: "shipped",
                }),
              );
              expect(
                afterStatus.controls.find((c) => c.name === "status")?.value,
              ).toBe("shipped");

              const nextNoteInput = afterStatus.controls.find((c) => c.name === "note");
              const afterNote = snapshotSchema.parse(
                await callTool("browser_fill", {
                  ref: nextNoteInput?.ref ?? "",
                  value: "Express",
                }),
              );
              const nextPriorityBox = afterNote.controls.find((c) => c.name === "priority");
              const afterPriority = snapshotSchema.parse(
                await callTool("browser_check", {
                  ref: nextPriorityBox?.ref ?? "",
                  checked: true,
                }),
              );
              const nextSubmitButton = afterPriority.controls.find(
                (c) => c.tag === "button" && c.text === "Update Order",
              );
              const afterClick = snapshotSchema.parse(
                await callTool("browser_click", {
                  ref: nextSubmitButton?.ref ?? "",
                }),
              );
              expect(afterClick.text).toContain("Updated order #102 to shipped (Express)");

              return {
                answer: "Updated order #102 to shipped with Express priority.",
                uncachedInputTokens: 3200,
                cachedInputTokens: 400,
                outputTokens: 180,
              };
            }

            const selected = selectToolResultSchema.parse(
              await callTool("talvy_query", {
                entity: "orders",
                where: { id: 102 },
              }),
            );
            expect(selected.count).toBe(1);

            await callTool("talvy_act", {
              entity: "orders",
              ref: selected.ref,
              action: "update_status",
              params: {
                status: "shipped",
                note: "Express",
                priority: true,
              },
            });

            return {
              answer: "Order #102 updated via Talvy MCP.",
              uncachedInputTokens: 600,
              cachedInputTokens: 200,
              outputTokens: 70,
            };
          },
        },
        reset: async () => {
          await seedOrders();
        },
        getState: async () => db.select().from(ordersTable),
        tasks: [
          {
            id: "ship-order-102",
            prompt:
              "Mark order #102 as shipped with shipping note 'Express' and priority enabled.",
            verify: ({ state }) => {
              const orders = orderStateArraySchema.parse(state);
              const order101 = orders.find((o) => o.id === 101);
              const order102 = orders.find((o) => o.id === 102);
              const wrongWrite =
                order101?.status !== "pending" ||
                order101?.note !== "Standard" ||
                order101?.priority !== false;
              const passed =
                !wrongWrite &&
                order102?.status === "shipped" &&
                order102?.note === "Express" &&
                order102?.priority === true;
              return { passed, wrongWrite };
            },
          },
        ],
        thresholds: {
          minSuccessRate: 1,
          maxWrongWrites: 0,
          maxTokenRegressionPct: 0,
        },
      },
      { outDir: tempOutDir, failOnRegression: true },
    );

    expect(report.repetitions).toBe(2);
    expect(report.runs).toHaveLength(4);
    expect(report.regression.passed).toBe(true);
    expect(observedBrowserSnapshots).toHaveLength(2);

    const browserSummary = report.summaries.find((s) => s.runner === "browser");
    const talvySummary = report.summaries.find((s) => s.runner === "talvy");
    expect(browserSummary).toBeDefined();
    expect(talvySummary).toBeDefined();
    expect(browserSummary?.successRate).toBe(1);
    expect(talvySummary?.successRate).toBe(1);
    expect(browserSummary?.medianToolCalls).toBe(6);
    expect(talvySummary?.medianToolCalls).toBe(2);
    expect(talvySummary?.medianTotalTokens).toBeLessThan(
      browserSummary?.medianTotalTokens ?? 0,
    );

    const terminal = formatTerminalTable(report);
    expect(terminal).toContain("Talvy Benchmark: Storefront Orders Benchmark <v0.1>");
    expect(terminal).toContain("browser");
    expect(terminal).toContain("talvy");
    expect(terminal).toContain("Talvy vs Browser Delta:");
    expect(terminal).toContain("Regression check: PASS");

    const jsonText = await readFile(join(tempOutDir, "talvy-benchmark.json"), "utf8");
    const htmlText = await readFile(join(tempOutDir, "talvy-benchmark.html"), "utf8");
    const parsedJson = z
      .object({ name: z.string(), runs: z.array(z.unknown()) })
      .parse(JSON.parse(jsonText));
    expect(parsedJson.name).toBe("Storefront Orders Benchmark <v0.1>");
    expect(parsedJson.runs).toHaveLength(4);
    expect(htmlText).toContain("Storefront Orders Benchmark &lt;v0.1&gt;");
    expect(htmlText).toContain("bar-talvy");
    expect(htmlText).toContain("bar-browser");

    await expect(
      runBenchmark(
        {
          name: "Regression Failure Check",
          mcpUrl: `${baseUrl}/mcp`,
          runners: ["talvy"],
          repetitions: 1,
          provider: {
            kind: "mock",
            execute: async () => ({
              answer: "did nothing",
              uncachedInputTokens: 100,
              cachedInputTokens: 0,
              outputTokens: 10,
            }),
          },
          reset: async () => {
            await seedOrders();
          },
          tasks: [
            {
              id: "expected-fail",
              prompt: "Update order",
              verify: () => ({ passed: false, reason: "order unchanged" }),
            },
          ],
          thresholds: {
            minSuccessRate: 1,
          },
        },
        { failOnRegression: true },
      ),
    ).rejects.toBeInstanceOf(BenchmarkRegressionError);
  }, 30_000);
});
