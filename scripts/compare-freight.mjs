import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { summarizeRunnerRuns } from "../packages/benchmark/dist/index.js";
import { PRIVATE_PATTERN } from "../packages/benchmark/heldout-freight/graders.mjs";
import { RUNNERS, planRuns } from "../packages/benchmark/heldout-freight/run.mjs";
import { FREIGHT_TASKS } from "../packages/benchmark/heldout-freight/tasks.mjs";

const models = [
  ["Opus", "claude-opus-5-6"],
  ["Sonnet", "claude-sonnet-5-6"],
  ["Haiku", "claude-haiku-5-5"],
];
const samples = [
  ["v0.6", "", "db4b87756288e93e534432605f03e616048495b6"],
  ["v0.7 first", "v0.7/first/", "400b8ddabab0876f1646e3b28cee44cd467d4860"],
  ["v0.7 rerun", "v0.7/", "0102a9fa11ff13a0070b4ed9f46ce3f8d4fa6cb3"],
];
const plan = planRuns(3).map(({ task, runner, repetition }) => [task.id, runner, repetition]);
const tasks = FREIGHT_TASKS.map(({ id, prompt }) => ({ id, prompt }));
const delta = (a, b) => (a > b ? "+" : "") + ((a / b - 1) * 100).toFixed(1) + "%";
const table = [
  "| Model | Sample | Passed | Failed calls | Median calls | Mean cost | Cost vs MCP | Median time | Time vs MCP |",
  "| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |",
];
const details = [
  "| Model | Sample | Runner | Passed | Failed calls | Median calls | Mean tokens | Mean cost | Median time |",
  "| --- | --- | --- | ---: | ---: | ---: | ---: | ---: | ---: |",
];
const results = [];
for (const [model, modelId] of models) {
  for (const [sample, folder, commit] of samples) {
    const file = `benchmarks/${folder}heldout-freight-${model.toLowerCase()}.json`;
    const report = JSON.parse(readFileSync(new URL("../" + file, import.meta.url), "utf8"));
    assert.equal(report.frozenCommit, commit);
    assert.equal(report.model, modelId);
    assert.equal(report.providerKind, "claude-cli");
    assert.deepEqual(report.setup.tasks, tasks);
    assert.equal(report.repetitions, 3);
    assert.equal(report.plannedRuns, plan.length);
    assert.equal(report.runs.length, plan.length, file);
    assert.deepEqual(report.runs.map((r) => [r.taskId, r.runner, r.repetition]), plan, file);
    for (const run of report.runs) {
      assert.equal(run.modelId, modelId);
      assert.equal(run.wrongWrite, false, file + " " + run.taskId);
      assert.equal(run.toolCallCount, run.toolCalls.length);
      for (const text of [run.answer, ...run.toolCalls.map((call) => call.result)]) {
        assert.doesNotMatch(text, PRIVATE_PATTERN, file + " " + run.taskId);
      }
    }
    const summaries = RUNNERS.map((name) => summarizeRunnerRuns(name, report.runs.filter((r) => r.runner === name)));
    assert.deepEqual(summaries, report.summaries);
    const [, baseline, talvy] = summaries;
    for (const summary of summaries) {
      assert.equal(summary.unknownCostRuns, 0);
      const runner = summary.runner;
      const runs = report.runs.filter((r) => r.runner === runner);
      const failedCalls = runs.flatMap((r) => r.toolCalls).filter((call) => call.isError).length;
      const tokens = Math.round(runs.reduce((total, r) => total + r.totalTokens, 0) / runs.length);
      const meanCost = (summary.totalCostUsd / runs.length).toFixed(5);
      const latency = (summary.medianLatencyMs / 1000).toFixed(2);
      details.push(`| ${model} | ${sample} | ${runner} | ${summary.passedRuns}/45 | ${failedCalls} | ${summary.medianToolCalls} | ${tokens.toLocaleString("en-US")} | $${meanCost} | ${latency} s |`);
    }
    const calls = report.runs.filter((r) => r.runner === "talvy").flatMap((r) => r.toolCalls);
    const failed = calls.filter((call) => call.isError).length;
    const cost = talvy.totalCostUsd / talvy.totalRuns;
    const costGap = delta(talvy.totalCostUsd, baseline.totalCostUsd);
    const timeGap = delta(talvy.medianLatencyMs, baseline.medianLatencyMs);
    table.push(`| ${model} | [${sample}](${file}) | ${talvy.passedRuns}/45 | ${failed} | ${talvy.medianToolCalls} | $${cost.toFixed(5)} | ${costGap} | ${(talvy.medianLatencyMs / 1000).toFixed(2)} s | ${timeGap} |`);
    results.push({ model, sample, failed, costGap, timeGap, summaries, interruptions: report.interruptions.length,
      failures: report.runs.filter((r) => !r.passed).map((r) => [r.runner, r.taskId, r.repetition, r.reason]) });
  }
}
const markdown = table.join("\n");
const fullTable = details.join("\n");
if (process.argv.includes("--check")) {
  for (const [file, expected] of [["README.md", markdown], ["docs/freight-v0.7.md", fullTable]]) {
    const text = readFileSync(new URL("../" + file, import.meta.url), "utf8");
    assert.ok(text.includes(expected), file + " differs from the freight reports");
  }
}
if (process.argv.includes("--json")) console.log(JSON.stringify(results, null, 2));
else console.log(process.argv.includes("--details") ? fullTable : markdown);
