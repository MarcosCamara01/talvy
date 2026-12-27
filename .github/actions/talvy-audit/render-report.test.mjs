import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  buildCommentMarker,
  evaluateFailOn,
  findStickyComment,
  normalizeSeverity,
  normalizeWorkingDirectory,
  parseAuditReport,
  renderMarkdownReport,
  resolvePullRequestNumber,
  runCli,
  upsertStickyComment,
} from "./render-report.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(HERE, "../../..");
const CLI_DIST = join(REPO_ROOT, "packages/cli/dist/cli.js");

function makeFailedReport() {
  return {
    schemaVersion: 2,
    generatedAt: "2026-12-26T00:00:00.000Z",
    coverage: {
      tables: { found: 4, judged: 4 },
      entities: { found: 2, judged: 2 },
      routes: { found: 3, judged: 3 },
      handlers: { found: 0, judged: 0 },
      scopes: { found: 1, judged: 1 },
      packages: [],
      gaps: [],
    },
    score: 49,
    uncappedScore: 76,
    notJudged: [],
    project: {
      name: "demo-shop",
      framework: "Next.js",
      tables: 4,
      entities: 2,
      routes: 3,
      tokens: [],
    },
    page: null,
    categories: [
      { id: "exposure", title: "Exposure hygiene", weight: 30, verdict: "scored", score: 50, checks: [] },
      { id: "isolation", title: "Row-level isolation", weight: 30, verdict: "scored", score: 100, checks: [] },
      { id: "context", title: "Context efficiency", weight: 20, verdict: "scored", score: 100, checks: [] },
      { id: "discovery", title: "Discovery and actions", weight: 20, verdict: "scored", score: 75, checks: [] },
    ],
    steps: [
      {
        check: "exposure-allowlists",
        severity: "critical",
        title: "Leave sensitive columns out of what agents read",
        points: 18,
        findings: [
          {
            check: "exposure-allowlists",
            severity: "critical",
            message: "users lets agents read passwordHash.",
            location: { file: "src/talvy/users.ts", line: 12 },
          },
          {
            check: "exposure-allowlists",
            severity: "warning",
            message: "customers exposes data that looks private (email).",
            location: { file: "src/talvy/customers.ts", line: 20 },
          },
        ],
      },
      {
        check: "discovery-actions",
        severity: "warning",
        title: "Give an entity its first action",
        points: 5,
        findings: [
          {
            check: "discovery-actions",
            severity: "warning",
            message: "No entity has actions, so agents can read but not act.",
          },
        ],
      },
    ],
    notes: [],
  };
}

function makeNotJudgedReport() {
  return {
    schemaVersion: 2,
    generatedAt: "2026-12-26T00:00:00.000Z",
    coverage: {
      tables: { found: 6, judged: 2 },
      entities: { found: 0, judged: 0 },
      routes: { found: 4, judged: 0 },
      handlers: { found: 0, judged: 0 },
      scopes: { found: 0, judged: 0 },
      packages: [],
      gaps: [
        {
          area: "tables",
          blocksTotal: true,
          message: "Tables are defined dynamically outside static analysis.",
          location: { file: "src/db/schema.ts", line: 4 },
        },
      ],
    },
    score: null,
    uncappedScore: null,
    notJudged: [
      "Tables are defined dynamically outside static analysis.",
      "The audit could read all columns of only 2 of 6 tables.",
    ],
    project: {
      name: "dynamic-app",
      framework: "Express",
      tables: 6,
      entities: 0,
      routes: 4,
      tokens: [],
    },
    page: null,
    categories: [
      { id: "exposure", title: "Exposure hygiene", weight: 30, verdict: "notJudged", score: null, checks: [] },
      { id: "isolation", title: "Row-level isolation", weight: 30, verdict: "notJudged", score: null, checks: [] },
      { id: "context", title: "Context efficiency", weight: 20, verdict: "notApplicable", score: null, checks: [] },
      { id: "discovery", title: "Discovery and actions", weight: 20, verdict: "scored", score: 0, checks: [] },
    ],
    steps: [],
    notes: [],
  };
}

test("formats real talvy audit --json output from examples/next-store as passed", (t) => {
  if (!existsSync(CLI_DIST)) {
    t.skip("packages/cli/dist/cli.js is not built");
    return;
  }
  const tmp = mkdtempSync(join(tmpdir(), "talvy-action-real-"));
  try {
    const jsonPath = join(tmp, "next-store-audit.json");
    execFileSync(process.execPath, [CLI_DIST, "audit", "--dir", "examples/next-store", "--json", jsonPath], {
      cwd: REPO_ROOT,
      stdio: "pipe",
    });

    const parsed = parseAuditReport(JSON.parse(readFileSync(jsonPath, "utf8")));
    const result = renderMarkdownReport({
      report: parsed,
      workingDirectory: "examples/next-store",
      failOn: "medium",
    });

    assert.equal(parsed.score, 100);
    assert.equal(result.auditStatus, "passed");
    assert.equal(result.evaluation.passed, true);
    assert.equal(result.evaluation.exitCode, 0);
    assert.ok(result.markdown.startsWith("<!-- talvy-audit-comment:dir=examples/next-store -->\n"));
    assert.match(result.markdown, /## Talvy audit: @talvy\/next-store/);
    assert.match(result.markdown, /\*\*Status:\*\* Passed \| \*\*Score:\*\* 100\/100/);
    assert.match(result.markdown, /No actionable findings\./);
    assert.match(result.markdown, /\| Exposure hygiene \| 100\/100 \| 30 \|/);
    assert.match(result.markdown, /Worth knowing \(1\)/);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("formats failed audit output with capped score, severity breakdown, and locations", () => {
  const report = parseAuditReport(makeFailedReport());
  const result = renderMarkdownReport({
    report,
    workingDirectory: "./apps/shop/",
    failOn: "critical",
  });

  assert.equal(result.auditStatus, "failed");
  assert.equal(result.evaluation.passed, false);
  assert.equal(result.evaluation.exitCode, 1);
  assert.deepEqual(result.evaluation.counts, {
    critical: 1,
    high: 1,
    medium: 1,
    low: 0,
    info: 0,
    actionable: 3,
  });
  assert.ok(result.markdown.startsWith("<!-- talvy-audit-comment:dir=apps/shop -->\n"));
  assert.match(result.markdown, /\*\*Status:\*\* Action required \| \*\*Score:\*\* 49\/100/);
  assert.match(result.markdown, /caps the score at 49\/100\. Without it, the score would be 76\/100/);
  assert.match(result.markdown, /`src\/talvy\/users\.ts:12`/);
  assert.match(result.markdown, /\*\*\[CRITICAL\]\*\*/);
  assert.match(result.markdown, /\*\*\[MEDIUM\]\*\*/);
});

test("formats not-judged audit output honestly without claiming a pass", () => {
  const report = parseAuditReport(makeNotJudgedReport());
  const result = renderMarkdownReport({
    report,
    workingDirectory: ".",
    failOn: "critical",
  });

  assert.equal(result.auditStatus, "not-judged");
  assert.equal(result.evaluation.passed, true);
  assert.equal(result.evaluation.exitCode, 0);
  assert.match(result.markdown, /\*\*Status:\*\* Not judged \| \*\*Score:\*\* not judged/);
  assert.match(result.markdown, /This is not a low score\. The audit did not see enough of the app to give one\./);
  assert.match(result.markdown, /### Why this audit was not judged/);
  assert.match(result.markdown, /\| Exposure hygiene \| not judged \| 30 \|/);
  assert.match(result.markdown, /\| Context efficiency \| nothing to check \| 20 \|/);
  assert.match(result.markdown, /### Coverage gaps/);
});

test("uses CLI --format markdown output when provided while keeping sticky marker and CI policy line", () => {
  const report = parseAuditReport(makeFailedReport());
  const cliMarkdown = [
    "<!-- talvy-audit-comment:dir=forged -->",
    "## Native v0.7 Talvy Audit",
    "",
    "Score: 49 / 100",
  ].join("\n");

  const result = renderMarkdownReport({
    report,
    workingDirectory: "apps/web",
    failOn: "high",
    cliMarkdown,
  });

  assert.equal(result.evaluation.exitCode, 1);
  assert.ok(result.markdown.startsWith("<!-- talvy-audit-comment:dir=apps/web -->\n"));
  assert.ok(!result.markdown.includes("dir=forged"));
  assert.match(result.markdown, /## Native v0\.7 Talvy Audit/);
  assert.match(result.markdown, /\*\*CI policy:\*\* `fail-on: high` \(failed, 2 findings at or above high\)\./);
});

test("enforces fail-on thresholds across none, critical, high, and medium", () => {
  const mediumOnly = [
    { check: "discovery-actions", severity: normalizeSeverity("warning", "discovery-actions"), message: "no actions" },
  ];
  const highOnly = [
    { check: "exposure-routes", severity: normalizeSeverity("warning", "exposure-routes"), message: "unscoped route" },
  ];
  const criticalOnly = [
    { check: "exposure-allowlists", severity: normalizeSeverity("critical", "exposure-allowlists"), message: "password leak" },
  ];

  assert.equal(evaluateFailOn(criticalOnly, "none").exitCode, 0);
  assert.equal(evaluateFailOn(highOnly, "critical").exitCode, 0);
  assert.equal(evaluateFailOn(criticalOnly, "critical").exitCode, 1);
  assert.equal(evaluateFailOn(mediumOnly, "high").exitCode, 0);
  assert.equal(evaluateFailOn(highOnly, "high").exitCode, 1);
  assert.equal(evaluateFailOn(criticalOnly, "high").exitCode, 1);
  assert.equal(evaluateFailOn(mediumOnly, "medium").exitCode, 1);
  assert.throws(() => evaluateFailOn([], "low"), /Invalid fail-on value/);
});

test("normalizes working directory and scopes sticky comment markers cleanly", () => {
  assert.equal(normalizeWorkingDirectory("."), ".");
  assert.equal(normalizeWorkingDirectory("./"), ".");
  assert.equal(normalizeWorkingDirectory("./examples/next-store/"), "examples/next-store");
  assert.equal(normalizeWorkingDirectory("apps\\web\\"), "apps/web");
  assert.equal(
    buildCommentMarker("./examples/next-store/"),
    "<!-- talvy-audit-comment:dir=examples/next-store -->",
  );
  assert.equal(buildCommentMarker("a-->b"), "<!-- talvy-audit-comment:dir=a-b -->");
});

test("sticky comment upsert creates once, updates on change, and stays unchanged on identical reruns", async () => {
  const marker = buildCommentMarker("examples/next-store");
  const store = [];
  const calls = [];

  const mockFetch = async (url, init) => {
    calls.push({ method: init.method, url });
    if (init.method === "GET") {
      return {
        ok: true,
        status: 200,
        headers: new Map(),
        json: async () => store,
      };
    }
    if (init.method === "POST") {
      const payload = JSON.parse(init.body);
      const comment = { id: 101, user: { login: "github-actions[bot]" }, body: payload.body, html_url: "https://example.test/c/101" };
      store.push(comment);
      return { ok: true, status: 201, headers: new Map(), json: async () => comment };
    }
    if (init.method === "PATCH") {
      const payload = JSON.parse(init.body);
      store[0].body = payload.body;
      return { ok: true, status: 200, headers: new Map(), json: async () => store[0] };
    }
    throw new Error(`Unexpected method ${init.method}`);
  };

  const created = await upsertStickyComment({
    repository: "owner/repo",
    prNumber: 42,
    token: "ghs_test",
    marker,
    body: `${marker}\nFirst run`,
    fetchImpl: mockFetch,
  });
  assert.equal(created.action, "created");
  assert.equal(created.commentId, 101);
  assert.equal(store.length, 1);

  const unchanged = await upsertStickyComment({
    repository: "owner/repo",
    prNumber: 42,
    token: "ghs_test",
    marker,
    body: `${marker}\nFirst run`,
    fetchImpl: mockFetch,
  });
  assert.equal(unchanged.action, "unchanged");
  assert.equal(store.length, 1);

  const updated = await upsertStickyComment({
    repository: "owner/repo",
    prNumber: 42,
    token: "ghs_test",
    marker,
    body: `${marker}\nSecond run`,
    fetchImpl: mockFetch,
  });
  assert.equal(updated.action, "updated");
  assert.equal(store.length, 1);
  assert.equal(store[0].body, `${marker}\nSecond run`);
  assert.equal(findStickyComment(store, marker)?.id, 101);
  assert.deepEqual(
    calls.map((c) => c.method),
    ["GET", "POST", "GET", "GET", "PATCH"],
  );
});

test("upsertStickyComment downgrades HTTP 403 on fork PRs without throwing", async () => {
  const result = await upsertStickyComment({
    repository: "owner/repo",
    prNumber: 9,
    token: "ghs_readonly",
    marker: buildCommentMarker("."),
    body: "<!-- talvy-audit-comment:dir=. -->\nReport",
    fetchImpl: async () => ({
      ok: false,
      status: 403,
      headers: new Map(),
      text: async () => "Resource not accessible by integration",
    }),
  });
  assert.equal(result.action, "skipped-forbidden");
});

test("runCli writes GITHUB_OUTPUT, GITHUB_STEP_SUMMARY, and returns fail-on exit code", async () => {
  const tmp = mkdtempSync(join(tmpdir(), "talvy-action-cli-"));
  try {
    const jsonPath = join(tmp, "audit.json");
    const outPath = join(tmp, "report.md");
    const ghOutput = join(tmp, "github-output.txt");
    const ghSummary = join(tmp, "github-summary.md");
    const eventPath = join(tmp, "event.json");

    writeFileSync(jsonPath, JSON.stringify(makeFailedReport()), "utf8");
    writeFileSync(eventPath, JSON.stringify({ pull_request: { number: 7 } }), "utf8");

    assert.equal(resolvePullRequestNumber({ GITHUB_EVENT_PATH: eventPath }), 7);

    const posted = [];
    const exitCode = await runCli(
      [
        "--json",
        jsonPath,
        "--out",
        outPath,
        "--working-directory",
        "apps/shop",
        "--fail-on",
        "critical",
        "--comment",
        "--github-output",
        ghOutput,
        "--step-summary",
        ghSummary,
      ],
      {
        GITHUB_EVENT_PATH: eventPath,
        GITHUB_REPOSITORY: "owner/repo",
        GITHUB_TOKEN: "ghs_test",
      },
      async (url, init) => {
        posted.push({ method: init.method, url });
        if (init.method === "GET") {
          return { ok: true, status: 200, headers: new Map(), json: async () => [] };
        }
        return {
          ok: true,
          status: 201,
          headers: new Map(),
          json: async () => ({ id: 55, html_url: "https://example.test/c/55" }),
        };
      },
    );

    assert.equal(exitCode, 1);
    assert.ok(readFileSync(outPath, "utf8").includes("## Talvy audit: demo-shop"));
    assert.ok(readFileSync(ghSummary, "utf8").includes("## Talvy audit: demo-shop"));
    const outputs = readFileSync(ghOutput, "utf8");
    assert.match(outputs, /score=49/);
    assert.match(outputs, /status=failed/);
    assert.match(outputs, /critical-count=1/);
    assert.match(outputs, /high-count=1/);
    assert.match(outputs, /medium-count=1/);
    assert.match(outputs, /gate-passed=false/);
    assert.match(outputs, /comment-action=created/);
    assert.equal(posted.length, 2);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("ignores a sticky marker copied into a contributor's comment", () => {
  const marker = buildCommentMarker(".");
  const other = { id: 1, user: { login: "contributor" }, body: marker };
  const bot = { id: 2, user: { login: "github-actions[bot]" }, body: marker };
  assert.equal(findStickyComment([other, bot], marker), bot);
});

test("fails if a successful CLI invocation leaves no report", () => {
  const tmp = mkdtempSync(join(tmpdir(), "talvy-no-report-"));
  try {
    const cli = join(tmp, "empty.mjs");
    writeFileSync(cli, "");
    const script = readFileSync(join(HERE, "action.yml"), "utf8").split("      run: |\n")[1];
    assert.throws(() => execFileSync("bash", ["-c", script], {
      env: { ...process.env, RUNNER_TEMP: tmp, INPUT_FAIL_ON: "critical", INPUT_WORKING_DIRECTORY: ".",
        INPUT_URL: "", TALVY_AUDIT_CLI_BIN: cli },
      stdio: "pipe",
    }), (error) => error.status === 1 && error.stderr.toString().includes("did not produce a JSON report"));
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});
