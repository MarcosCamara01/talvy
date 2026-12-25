#!/usr/bin/env node
// Replays three shopping tasks on examples/next-store, once through the browser toolkit and once through Talvy's MCP server, and records what each tool call returned.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { createBrowserToolkit, createMcpToolkit } from "@talvy/benchmark";

const STORE = fileURLToPath(new URL("../../../examples/next-store/", import.meta.url));
const OUT = fileURLToPath(new URL("../src/race/race.json", import.meta.url));
const PORT = 3197;
const URL_BASE = `http://127.0.0.1:${PORT}`;
// A model takes at least this long to pick its next call, so the page has settled by then.
const THINK_MS = 1000;

async function startStore(dbDir) {
  const next = join(STORE, "node_modules/next/dist/bin/next");
  const child = spawn(process.execPath, [next, "start", "-p", String(PORT)], {
    cwd: STORE,
    env: { ...process.env, TALVY_MOCK_LLM: "1", TALVY_DB_URL: `file:${join(dbDir, "race.db")}` },
    stdio: ["ignore", "ignore", "inherit"],
  });
  for (let attempt = 0; attempt < 60; attempt += 1) {
    if (child.exitCode !== null) break;
    const res = await fetch(URL_BASE).catch(() => null);
    if (res?.ok) return child;
    await sleep(250);
  }
  child.kill();
  throw new Error("The store did not start. Run `pnpm --filter @talvy/next-store build` first.");
}

async function signIn() {
  const res = await fetch(`${URL_BASE}/api/session`, {
    method: "POST",
    headers: { "content-type": "application/json", origin: URL_BASE },
    body: "{}",
  });
  return res.headers.getSetCookie().map((cookie) => cookie.split(";")[0]).join("; ");
}

async function browserRun(script) {
  const kit = await createBrowserToolkit({ appUrl: URL_BASE });
  const calls = [];
  let page;
  const call = async (tool, args = {}, target = "") => {
    await sleep(THINK_MS);
    page = await kit.callTool(tool, args);
    calls.push({ tool, target, chars: JSON.stringify(page).length });
    if (page.text.includes("Updating...")) await call("browser_snapshot");
    return page;
  };
  const find = async (label, tag) => {
    for (let look = 0; look < 3; look += 1) {
      const control = page.controls.find((c) => (c.text ?? c.label ?? "").startsWith(label) && c.tag === tag);
      if (control) return control.ref;
      await call("browser_snapshot");
    }
    throw new Error(`no ${tag} "${label}" on the page`);
  };
  const agent = {
    look: () => call("browser_snapshot"),
    click: async (label) => call("browser_click", { ref: await find(label, "button") }, label),
    select: async (label, value) => call("browser_select", { ref: await find(label, "select"), value }, value),
  };
  try {
    await script(agent);
    return { calls, page };
  } finally {
    await kit.close();
  }
}

async function talvyRun(script) {
  const cookie = await signIn();
  const kit = await createMcpToolkit({ transport: "http", url: `${URL_BASE}/api/mcp`, headers: { cookie } });
  const calls = [];
  try {
    const result = await script(async (tool, args) => {
      const value = await kit.callTool(tool, args);
      calls.push({ tool, target: "", chars: JSON.stringify(value).length });
      return value;
    });
    return { calls, result, cookie };
  } finally {
    await kit.close();
  }
}

// Page snapshots can land before a reply does, which costs the browser an extra look. Its cheapest run of three counts.
async function bestBrowserRun(task) {
  const runs = [];
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const run = await browserRun(task.browser);
    task.check(run.page);
    runs.push(run);
  }
  return runs.toSorted((a, b) => sum(a.calls) - sum(b.calls))[0];
}

const sum = (calls) => calls.reduce((total, call) => total + call.chars, 0);

const tasks = [
  {
    id: "find",
    label: "Find the audio gear",
    async browser(agent) {
      await agent.look();
      await agent.click("Browse catalog");
      await agent.select("Category", "audio");
    },
    async talvy(call) {
      const found = await call("talvy_query", { entity: "products", where: { category: "audio" } });
      assert.equal(found.count, 2, "Talvy found both audio products");
      return found;
    },
    check: (page) => assert(page.text.includes("Studio Monitor Headphones") && page.text.includes("2 products"), "browser found both audio products"),
  },
  {
    id: "add",
    label: "Add the cheapest keyboard",
    async browser(agent) {
      await agent.look();
      await agent.click("Browse catalog");
      await agent.select("Category", "keyboards");
      await agent.click("Add to cart");
    },
    async talvy(call) {
      const found = await call("talvy_query", { entity: "products", where: { category: "keyboards" }, limit: 1 });
      const added = await call("talvy_act", { entity: "products", ref: found.ref, action: "addToCart", params: { quantity: 1 } });
      assert.equal(added.status, "executed", "Talvy added the keyboard");
      return added;
    },
    check: (page) => assert(/Cart:\s*1/.test(page.text), "browser added the keyboard"),
  },
  {
    id: "checkout",
    label: "Buy the microphone",
    async browser(agent) {
      await agent.look();
      await agent.click("Browse catalog");
      await agent.select("Category", "audio");
      await agent.click("Add to cart");
      await agent.click("What is in my cart?");
      await agent.click("Checkout");
    },
    async talvy(call) {
      const found = await call("talvy_query", { entity: "products", where: { category: "audio" }, limit: 1 });
      await call("talvy_act", { entity: "products", ref: found.ref, action: "addToCart", params: { quantity: 1 } });
      const cart = await call("talvy_query", { entity: "cartItems" });
      const staged = await call("talvy_act", { entity: "cartItems", ref: cart.ref, action: "checkout" });
      assert.equal(staged.status, "awaiting_human_confirmation", "Talvy stopped for a person");
      return staged;
    },
    check: (page) => assert(page.controls.some((c) => c.text === "Confirm order"), "browser stopped for a person"),
  },
];

async function confirmTwice({ result, cookie }) {
  const confirm = async () => {
    const res = await fetch(`${URL_BASE}/api/talvy/confirm`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: URL_BASE, cookie },
      body: JSON.stringify({ confirmationId: result.confirmation.confirmationId }),
    });
    return { status: res.status, body: await res.json() };
  };
  const first = await confirm();
  const replay = await confirm();
  assert.equal(first.status, 200, "the first confirmation runs");
  assert.equal(replay.status, 409, "the replay is refused");
  return {
    tool: "talvy_act",
    status: result.status,
    summary: result.confirmation.summary,
    confirmed: first.body.result.status,
    replayStatus: replay.status,
    replayCode: replay.body.error.code,
  };
}

async function definitionSize(kit) {
  const list = Object.entries(kit.tools).map(([name, tool]) => ({
    name,
    description: tool.description,
    inputSchema: tool.inputSchema.jsonSchema,
  }));
  await kit.close();
  return JSON.stringify(list).length;
}

const dbDir = mkdtempSync(join(tmpdir(), "talvy-race-"));
const store = await startStore(dbDir);
try {
  const cookie = await signIn();
  const [browserDefs, talvyDefs, ...runs] = await Promise.all([
    createBrowserToolkit({ appUrl: URL_BASE }).then(definitionSize),
    createMcpToolkit({ transport: "http", url: `${URL_BASE}/api/mcp`, headers: { cookie } }).then(definitionSize),
    ...tasks.map(async (task) => {
      const [browser, talvy] = await Promise.all([bestBrowserRun(task), talvyRun(task.talvy)]);
      return { task, browser, talvy };
    }),
  ]);
  const checkout = runs.find((run) => run.task.id === "checkout");
  const data = {
    measuredOn: new Date().toISOString().slice(0, 10),
    definitions: { browser: browserDefs, talvy: talvyDefs },
    tasks: runs.map(({ task, browser, talvy }) => ({ id: task.id, label: task.label, browser: browser.calls, talvy: talvy.calls })),
    gate: await confirmTwice(checkout.talvy),
  };
  writeFileSync(OUT, `${JSON.stringify(data, null, 2)}\n`);
  for (const t of data.tasks) console.log(t.label, `browser ${t.browser.length} calls ${sum(t.browser)} chars`, `talvy ${t.talvy.length} calls ${sum(t.talvy)} chars`);
  console.log("definitions", data.definitions, "gate", data.gate);
} finally {
  store.kill();
  rmSync(dbDir, { recursive: true, force: true });
}
