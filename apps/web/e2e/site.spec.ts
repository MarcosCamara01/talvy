import { expect, test, type Page } from "@playwright/test";
import sharp from "sharp";
import benchmarks from "../src/heldout/benchmarks.json" with { type: "json" };
import race from "../src/race/race.json" with { type: "json" };

const count = (n: number): string => n.toLocaleString("en-US");
const total = (calls: readonly { chars: number }[]): string => count(calls.reduce((sum, call) => sum + call.chars, 0));
const [task] = race.tasks;
const longestTask = race.tasks.at(-1);
if (!task || !longestTask) throw new Error("race.json has no tasks.");

const NO_WEBGPU = process.env.TALVY_NO_WEBGPU === "1";

let problems: string[] = [];

test.beforeEach(async ({ page }) => {
  problems = [];
  if (NO_WEBGPU) {
    await page.addInitScript(() => Reflect.deleteProperty(Navigator.prototype, "gpu"));
  }
  page.on("pageerror", (error) => problems.push(String(error)));
  page.on("console", (message) => {
    if (message.type() === "error" || message.type() === "warning") problems.push(message.text());
  });
});

test.afterEach(() => {
  expect(problems).toEqual([]);
});

const boardIs = (page: Page, status: "loading" | "live" | "off") => expect(page.locator(".hero")).toHaveAttribute("data-board", status);

async function scrollHero(page: Page, progress: number): Promise<void> {
  await page.evaluate((p) => scrollTo({ top: p * innerHeight, behavior: "instant" }), progress);
}

test("the hero features npx @talvy/cli audit and copies cleanly", async ({ page, context }) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  await page.goto("/");
  const hero = page.locator(".hero");
  await expect(hero.getByText("npx @talvy/cli audit")).toBeVisible();
  await hero.getByRole("button", { name: "Copy: npx @talvy/cli audit" }).click();
  await expect(hero.getByText("Copied")).toBeVisible();
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe("npx @talvy/cli audit");
});

test("the race ends on the measured totals", async ({ page }) => {
  test.skip(NO_WEBGPU, "Headless CI runner has no WebGPU GPU.");
  await page.goto("/");
  await boardIs(page, "live");
  await page.getByRole("button", { name: task.label }).click();
  const browser = page.locator('[data-runner="browser"]');
  await expect(browser.locator("[data-chars]")).toHaveText("0");
  await expect(browser).toContainText(`${task.browser.length} calls`, { timeout: 10_000 });
  await expect(browser).toContainText(`${total(task.browser)} characters read`);
  await expect(page.locator('[data-runner="talvy"]')).toContainText(`${total(task.talvy)} characters read`);
});

test("the audit simulator demonstrates real findings and honest not-judged behavior", async ({ page }) => {
  await page.goto("/");
  const audit = page.locator("#audit");
  const activePanel = audit.locator('.audit-panel[data-active="true"]');

  await expect(activePanel).toContainText("40 / 100");
  await expect(activePanel).toContainText("2 tenant tables lack row-level scope");
  await expect(activePanel).toContainText("The invoice allowlist exposes apiKey");
  await expect(activePanel).toContainText("No MCP endpoint found");

  const firstTab = audit.getByRole("tab", { name: "Unscoped SaaS app" });
  await firstTab.focus();
  await page.keyboard.press("ArrowRight");
  await expect(audit.getByRole("tab", { name: "Coverage below 80%" })).toBeFocused();
  await expect(activePanel).toContainText("not judged");
  await expect(activePanel).toContainText("50% of routes judged");
  await expect(activePanel).toContainText("The handler for /tasks is unavailable");

  await audit.getByRole("tab", { name: "Unread ORM" }).click();
  await expect(activePanel).toContainText("not judged");
  await expect(activePanel).toContainText("TypeORM");

  await audit.getByRole("tab", { name: "After Talvy" }).click();
  await expect(activePanel).toContainText("100 / 100");
  await expect(activePanel).toContainText("Exit code 0");
});

test("the held-out benchmark switcher shows verified v0.7 rerun, v0.6 baseline, and 15-entity scale results honestly", async ({ page }) => {
  await page.goto("/");
  const section = page.locator("#held-out");
  await expect(section).toContainText("810 freight runs. Where v0.6 lost and what v0.7 fixed.");
  await expect(section).toContainText("81.5% to 88.0%");
  await expect(section).toContainText("3 vs 40 tools");
  await expect(section).toContainText("Opus -0.1%, Sonnet +10.4%, Haiku +56.2%");

  for (const [sampleLabel, suites] of [
    ["v0.7 rerun", benchmarks.freightV07],
    ["v0.6 baseline", benchmarks.freight],
  ] as const) {
    await section.getByRole("button", { name: sampleLabel }).click();
    for (const suite of suites) {
      await section.getByRole("tab", { name: `${suite.short} (${suite.totalRuns} runs)` }).click();
      const pane = section.locator('.bench-pane[data-active="true"]');
      const rowOf = (label: string) => pane.getByRole("row", { name: new RegExp(`^${label}`) }).getByRole("cell");
      await expect(rowOf("Tasks passed")).toHaveText(suite.runners.map((r) => `${r.passed} of ${r.runs}`));
      await expect(rowOf("Leaks")).toHaveText(suite.runners.map((r) => String(r.leaks)));
      await expect(rowOf("Wrong writes")).toHaveText(suite.runners.map((r) => String(r.wrongWrites)));
      await expect(rowOf("Cost of all runs")).toHaveText(suite.runners.map((r) => `$${r.costUsd.toFixed(4)}`));
      await expect(rowOf("Failed tool calls")).toHaveText(suite.runners.map((r) => String(r.failedCalls)));
    }
  }

  await section.getByRole("tab", { name: "15-entity scale (32 runs)" }).click();
  const scalePane = section.locator('.bench-pane[data-active="true"]');
  await expect(scalePane).toContainText("40 (15,040)");
  await expect(scalePane).toContainText("3 (4,449)");
});

test("the line still follows the ball down the page once the race is over", async ({ page }) => {
  test.skip(NO_WEBGPU, "Headless CI runner has no WebGPU GPU.");
  await page.goto("/");
  await boardIs(page, "live");
  await page.getByRole("button", { name: task.label }).click();
  await expect(page.locator('[data-runner="browser"] [data-chars]')).toHaveText("0");
  await expect(page.locator('[data-runner="browser"] [data-now]')).toHaveText(`${task.browser.length} calls`, { timeout: 10_000 });
  await page.waitForTimeout(300);
  const { height } = page.viewportSize() ?? { height: 0 };
  for (let y = 0; y <= height + 180; y += 9) {
    await page.evaluate(async (top) => {
      scrollTo({ top, behavior: "instant" });
      await new Promise((resolve) => requestAnimationFrame(resolve));
    }, y);
  }
  const turn = await page.locator(".thread-turn").boundingBox();
  const ball = await page.locator(".thread-tip i").boundingBox();
  if (!turn || !ball) throw new Error("The thread is not on the page.");
  const between = { left: Math.round(turn.x + turn.width - 3), top: Math.round(turn.y + turn.height), width: 3, height: Math.floor(ball.y - turn.y - turn.height) };
  expect(between.height).toBeGreaterThan(100);
  const line = await sharp(await page.screenshot()).extract(between).toBuffer();
  const { channels } = await sharp(line).stats();
  expect(channels[0]?.max).toBeLessThan(80);
  expect(channels[2]?.min).toBeGreaterThan(200);
});

test("the board stops drawing once the race is over", async ({ page }) => {
  test.skip(NO_WEBGPU, "Headless CI runner has no WebGPU GPU.");
  await page.addInitScript(() => {
    const submit = GPUQueue.prototype.submit;
    Object.assign(globalThis, { frames: 0 });
    GPUQueue.prototype.submit = function (...buffers) {
      (globalThis as unknown as { frames: number }).frames += 1;
      return submit.apply(this, buffers);
    };
  });
  const frames = () => page.evaluate(() => (globalThis as unknown as { frames: number }).frames);
  await page.goto("/");
  await boardIs(page, "live");
  await page.getByRole("button", { name: "Find the audio gear" }).click();
  const read = page.locator('[data-runner="browser"] [data-chars]');
  await expect(read).toHaveText("0");
  await expect(read).toHaveText(total(race.tasks.find((item) => item.label === "Find the audio gear")?.browser ?? []), { timeout: 10_000 });
  await page.waitForTimeout(500);
  const drawn = await frames();
  expect(drawn).toBeGreaterThan(30);
  await page.waitForTimeout(1000);
  expect(await frames()).toBe(drawn);
});

for (const [name, viewport] of [["desktop", { width: 1440, height: 900 }], ["phone", { width: 390, height: 844 }]] as const) {
  test(`scrolling turns the maze into one line and keeps zero horizontal overflow on ${name}`, async ({ page }) => {
    test.skip(NO_WEBGPU, "Headless CI runner has no WebGPU GPU.");
    await page.setViewportSize(viewport);
    await page.goto("/");
    await boardIs(page, "live");
    await scrollHero(page, 1);
    await expect(page.locator(".hero")).toHaveAttribute("data-landed", "");
    await expect(page.getByRole("heading", { name: "Talvy is the straight line." })).toBeInViewport();
    await expect(page.getByRole("heading", { level: 1 })).toBeHidden();

    const line = await page.locator(".thread-turn").boundingBox();
    const ball = await page.locator(".thread-tip i").boundingBox();
    if (!line || !ball) throw new Error("The thread is not on the page.");
    expect(Math.abs(ball.x + ball.width / 2 - (line.x + line.width - 1.5))).toBeLessThan(1);
    expect(Math.abs(ball.y + ball.height / 2 - (line.y + 1.5))).toBeLessThan(1);

    await scrollHero(page, 0);
    await expect(page.getByRole("heading", { level: 1 })).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBe(0);
  });
}

async function boardGrey(page: Page): Promise<number> {
  const clip = await page.locator(".hero-board").boundingBox();
  if (!clip) throw new Error("The board is not on the page.");
  const { channels } = await sharp(await page.screenshot({ clip })).greyscale().stats();
  return channels[0]?.mean ?? Number.NaN;
}

test("a slow start shows the still, and the live maze takes over without building itself again", async ({ page }) => {
  test.skip(NO_WEBGPU, "Headless CI runner has no WebGPU GPU.");
  await page.addInitScript(() => {
    const request = GPU.prototype.requestAdapter;
    GPU.prototype.requestAdapter = async function (options) {
      await new Promise((resolve) => setTimeout(resolve, 3500));
      return request.call(this, options);
    };
  });
  await page.goto("/");
  await expect(page.locator(".hero-board img")).toHaveCSS("opacity", "1");
  await boardIs(page, "loading");
  expect(await page.locator("[data-chars]").allTextContents()).toEqual(["0", "0"]);
  expect(await page.locator(".ticks i[data-on]").count()).toBe(0);
  await expect(page.locator(".straight")).toHaveCSS("opacity", "0");
  const still = await boardGrey(page);
  expect(still).toBeLessThan(244);
  await boardIs(page, "live");
  await expect(page.locator(".hero-board img")).toBeHidden();
  expect(await boardGrey(page)).toBeLessThan(still + 4);
});

test("an open page follows the device from light to dark and back", async ({ page }) => {
  test.skip(NO_WEBGPU, "Headless CI runner has no WebGPU GPU.");
  await page.emulateMedia({ colorScheme: "light" });
  await page.goto("/");
  await boardIs(page, "live");
  await expect.poll(() => boardGrey(page)).toBeGreaterThan(200);
  await page.emulateMedia({ colorScheme: "dark" });
  await expect(page.locator("body")).toHaveCSS("background-color", "rgb(10, 10, 10)");
  await expect.poll(() => boardGrey(page)).toBeLessThan(50);
  await page.emulateMedia({ colorScheme: "light" });
  await expect.poll(() => boardGrey(page)).toBeGreaterThan(200);
});

for (const colorScheme of ["light", "dark"] as const) {
  test(`text meets WCAG AA contrast in ${colorScheme}`, async ({ page }) => {
    await page.emulateMedia({ colorScheme });
    await page.goto("/");
    const faint = await page.evaluate(() => {
      const pixel = new OffscreenCanvas(1, 1).getContext("2d", { willReadFrequently: true });
      if (!pixel) throw new Error("No 2D canvas.");
      const over = (layers: string[]): number => {
        for (const color of layers) {
          pixel.fillStyle = color;
          pixel.fillRect(0, 0, 1, 1);
        }
        const [r = 0, g = 0, b = 0] = [...pixel.getImageData(0, 0, 1, 1).data].map((v) => (v / 255 <= 0.04045 ? v / 255 / 12.92 : ((v / 255 + 0.055) / 1.055) ** 2.4));
        return 0.2126 * r + 0.7152 * g + 0.0722 * b;
      };
      const found = new Set<string>();
      const texts = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
      while (texts.nextNode()) {
        const element = texts.currentNode.parentElement;
        const text = texts.currentNode.textContent?.trim();
        if (!element || !text || element.closest("script, style")) continue;
        const style = getComputedStyle(element);
        if (style.visibility === "hidden") continue;
        const layers: string[] = [];
        for (let at: Element | null = element; at; at = at.parentElement) layers.unshift(getComputedStyle(at).backgroundColor);
        const [low, high] = [over(layers), over([...layers, style.color])].sort((a, b) => a - b) as [number, number];
        const ratio = (high + 0.05) / (low + 0.05);
        if (ratio < (parseFloat(style.fontSize) >= 24 ? 3 : 4.5)) found.add(`${ratio.toFixed(2)} ${style.color} "${text.slice(0, 40)}"`);
      }
      return [...found];
    });
    expect(faint).toEqual([]);
  });
}

test("the tabs answer to the arrow keys", async ({ page }) => {
  await page.goto("/");
  await page.getByRole("tab", { name: "SQL" }).focus();
  await page.keyboard.press("ArrowRight");
  await expect(page.getByRole("tab", { name: "React card" })).toBeFocused();
  await expect(page.getByRole("tabpanel", { name: "React card" })).toBeVisible();
  await page.keyboard.press("ArrowLeft");
  await page.keyboard.press("ArrowLeft");
  await expect(page.getByRole("tabpanel", { name: "MCP server" })).toBeVisible();
});

test("filtering the live table queries SQLite and never the model", async ({ page }) => {
  await page.goto("/");
  const table = page.locator("#click");
  await table.getByRole("button", { name: "audio" }).click();
  await expect(table.locator("tbody tr")).toHaveCount(2);
  await expect(table.getByLabel("Last query")).toContainText('where "products"."category" = ?');
  await table.getByRole("button", { name: "Price" }).click();
  await expect(table.locator("tbody tr").first()).toContainText("Studio Monitor Headphones");
  await expect(table.getByLabel("Last query")).toContainText('"price_cents" desc');
  await expect(table.locator(".meter dl > div").nth(0)).toContainText("0");
  await expect(table.locator(".meter dl > div").nth(1)).toContainText("2");
});

test("a column joins the query only once it is exposed", async ({ page }) => {
  await page.goto("/");
  const lanes = page.locator("#expose");
  const query = lanes.getByLabel("Query Talvy sends");
  const cost = lanes.getByRole("switch", { name: "wholesaleCostCents" });
  await expect(query).not.toContainText("wholesale_cost_cents");
  await cost.click();
  await expect(query).toContainText('"wholesale_cost_cents"');
  await expect(lanes.getByRole("status")).toContainText("Your supplier cost is now readable");
  await cost.press("Space");
  await expect(query).not.toContainText("wholesale_cost_cents");
  await expect(lanes.getByRole("switch", { name: "id", exact: true })).toBeDisabled();
});

test("the demo endpoints refuse what they were not built for", async ({ request }) => {
  for (const query of ["", "?column=password", "?column=id&column=id"]) expect((await request.get(`/api/expose${query}`)).status()).toBe(400);
  expect((await request.get("/api/talvy/query")).status()).toBe(405);
  expect((await request.post("/api/talvy/query", { data: { entity: "secrets", query: {} } })).ok()).toBe(false);
});

for (const input of ["pointer", "keyboard"] as const) {
  test(`irreversible action approval needs a full hold with the ${input}, once`, async ({ page }) => {
    await page.goto("/");
    const gate = page.locator("#gate");
    const trigger = gate.getByRole("button", { name: "Trigger irreversible action" });
    await trigger.scrollIntoViewIfNeeded();
    await trigger.click();
    await expect(gate.getByRole("status")).toContainText("awaiting_human_confirmation");

    const hold = gate.getByRole("button", { name: "Hold to confirm" });
    const press = async (ms: number): Promise<void> => {
      if (input === "keyboard") {
        await hold.focus();
        for (const end = Date.now() + ms; Date.now() < end; ) {
          await page.keyboard.down("Space");
          await page.waitForTimeout(40);
        }
        await page.keyboard.up("Space");
        return;
      }
      await hold.hover({ position: { x: 12, y: 22 } });
      await page.mouse.down();
      await page.waitForTimeout(ms);
      await page.mouse.up();
    };
    await press(300);
    await page.waitForTimeout(400);
    await expect(gate).toHaveAttribute("data-phase", "waiting");
    await press(1500);
    await expect(gate.getByRole("status")).toContainText("200 executed");
    const again = gate.getByRole("button", { name: "Send it again" });
    if (input === "keyboard") await expect(again).toBeFocused();
    await again.click();
    await expect(gate.getByRole("status")).toContainText("409 CONFIRMATION_CONSUMED");
    await gate.getByRole("button", { name: "Start over" }).click();
    await expect(trigger).toBeFocused();
  });
}

test("approvals can be refused and cross-tenant calls fail closed", async ({ page }) => {
  await page.goto("/");
  const gate = page.locator("#gate");
  await gate.getByRole("button", { name: "Void invoice ($4,800.00)" }).click();
  await gate.getByRole("button", { name: "Trigger irreversible action" }).click();
  await expect(gate.getByLabel("Structured approval card")).toContainText("INV-204");

  await gate.getByRole("button", { name: "Refuse and cancel" }).click();
  await expect(gate.getByRole("status")).toContainText("200 refused");
  await gate.getByRole("button", { name: "Replay cancelled token" }).click();
  await expect(gate.getByRole("status")).toContainText("400 CONFIRMATION_INVALID");

  await gate.getByRole("button", { name: "Start over" }).click();
  await gate.getByRole("button", { name: "Trigger irreversible action" }).click();
  await gate.getByRole("button", { name: "org_globex (other tenant)" }).click();
  await expect(gate).toContainText("WHERE tenant_id = 'org_globex'");
  await expect(gate).toContainText("0 rows visible (isolated)");
  await expect(gate.getByLabel("Structured approval card")).toContainText("redacted");

  await gate.getByRole("button", { name: "Try approving as org_globex" }).click();
  await expect(gate.getByRole("status")).toContainText("404 NOT_FOUND");
  await expect(gate.getByRole("status")).toContainText("belongs to org_acme, not org_globex");

  await gate.getByRole("button", { name: "Switch back to org_acme" }).click();
  await expect(gate).toContainText("WHERE tenant_id = 'org_acme'");
  await expect(gate.getByRole("button", { name: "Hold to confirm" })).toBeVisible();
});

for (const width of [1440, 390]) {
  test(`nothing you press moves the page below it at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 844 });
    await page.goto("/");
    await boardIs(page, NO_WEBGPU ? "off" : "live");
    const height = () => page.evaluate(() => document.documentElement.scrollHeight);
    const before = await height();

    const audit = page.locator("#audit");
    for (const label of ["Coverage below 80%", "Unread ORM", "After Talvy", "Unscoped SaaS app"]) {
      await audit.getByRole("tab", { name: label }).click();
      expect(await height()).toBe(before);
    }

    const catalog = page.locator("#click");
    await catalog.getByRole("button", { name: "audio" }).click();
    await expect(catalog.locator("tbody tr")).toHaveCount(2);
    expect(await height()).toBe(before);

    const lanes = page.locator("#expose");
    for (const [name, column] of [["supplierId", "supplier_id"], ["wholesaleCostCents", "wholesale_cost_cents"]] as const) {
      await lanes.getByRole("switch", { name }).click();
      await expect(lanes.getByLabel("Query Talvy sends")).toContainText(column);
      expect(await height()).toBe(before);
    }

    const gate = page.locator("#gate");
    await gate.getByRole("button", { name: "Void invoice ($4,800.00)" }).click();
    expect(await height()).toBe(before);
    await gate.getByRole("button", { name: "Trigger irreversible action" }).click();
    expect(await height()).toBe(before);
    await gate.getByRole("button", { name: "org_globex (other tenant)" }).click();
    expect(await height()).toBe(before);
    await gate.getByRole("button", { name: "Try approving as org_globex" }).click();
    expect(await height()).toBe(before);
    await gate.getByRole("button", { name: "Switch back to org_acme" }).click();
    expect(await height()).toBe(before);
    await gate.getByRole("button", { name: "Hold to confirm" }).hover();
    await page.mouse.down();
    await expect(gate).toHaveAttribute("data-phase", "confirmed");
    await page.mouse.up();
    expect(await height()).toBe(before);
    await gate.getByRole("button", { name: "Send it again" }).click();
    expect(await height()).toBe(before);

    for (const stack of ["MCP only", "Next.js with AI SDK"]) {
      await page.locator("#packages").getByRole("button", { name: stack }).click();
      expect(await height()).toBe(before);
    }

    const heldout = page.locator("#held-out");
    for (const label of ["Sonnet 5.6 (135 runs)", "Haiku 5.5 (135 runs)", "15-entity scale (32 runs)", "Opus 5.6 (135 runs)"]) {
      await heldout.getByRole("tab", { name: label }).click();
      expect(await height()).toBe(before);
    }
    await heldout.getByRole("button", { name: "v0.6 baseline" }).click();
    expect(await height()).toBe(before);
    await heldout.getByRole("button", { name: "v0.7 rerun" }).click();
    expect(await height()).toBe(before);

    const start = page.locator("#start");
    await start.getByRole("button", { name: "2. Scaffold safely" }).click();
    expect(await height()).toBe(before);
  });
}

test("the install command follows the chosen stack and can be copied", async ({ page, context }) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  await page.goto("/");
  const packages = page.locator("#packages");
  await packages.getByRole("button", { name: "MCP only" }).click();
  const command = "pnpm add @talvy/core @talvy/drizzle @talvy/mcp";
  await packages.getByRole("button", { name: `Copy: ${command}` }).click();
  await expect(packages.getByText("Copied")).toBeVisible();
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(command);
});

test.describe("without the 3D board", () => {
  const stillWorks = async (page: Page): Promise<void> => {
    await boardIs(page, "off");
    await expect(page.locator(".hero-board img")).toHaveCSS("opacity", "1");
    await expect(page.locator('[data-runner="browser"]')).toContainText(`${longestTask.browser.length} calls`);
    const hero = await page.locator(".hero").boundingBox();
    const heading = page.getByRole("heading", { name: "Talvy is the straight line." });
    await heading.scrollIntoViewIfNeeded();
    await expect(heading).toBeVisible();
    expect(hero?.height).toBeLessThan(1600);
    const gate = page.locator("#gate");
    await gate.getByRole("button", { name: "Trigger irreversible action" }).click();
    const hold = gate.getByRole("button", { name: "Hold to confirm" });
    await hold.hover();
    await page.mouse.down();
    await page.waitForTimeout(1500);
    await page.mouse.up();
    await expect(gate.getByRole("status")).toContainText("200 executed");
  };

  test("reduced motion gets the finished picture and every control", async ({ page }) => {
    await page.emulateMedia({ reducedMotion: "reduce" });
    await page.goto("/");
    await stillWorks(page);
  });

  test("the pictures follow the device too", async ({ page }) => {
    const picture = page.locator(".hero-board img");
    for (const [width, cut] of [[1440, ""], [390, "-narrow"]] as const) {
      await page.setViewportSize({ width, height: 844 });
      for (const colorScheme of ["light", "dark"] as const) {
        await page.emulateMedia({ reducedMotion: "reduce", colorScheme });
        await page.goto("/");
        await expect.poll(() => picture.evaluate((img: HTMLImageElement) => img.complete && img.naturalWidth > 0 && new URL(img.currentSrc).pathname)).toBe(`/board/${colorScheme}/maze-finished${cut}.webp`);
      }
    }
  });

  test("so does a browser with no WebGPU", async ({ page }) => {
    await page.addInitScript(() => Reflect.deleteProperty(Navigator.prototype, "gpu"));
    await page.goto("/");
    await stillWorks(page);
  });
});
