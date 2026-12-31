import assert from "node:assert/strict";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  calculateMortgage,
  compareScenarios,
  findMaxHomePrice,
  getAmortizationSchedule,
} from "./calculator.js";
import { startCalculatorServer } from "./serve.mjs";

const EXAMPLE_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(EXAMPLE_DIR, "../..");

async function loadPlaywright() {
  const candidates = [
    path.join(REPO_ROOT, "packages/benchmark/package.json"),
    path.join(REPO_ROOT, "apps/web/package.json"),
    path.join(REPO_ROOT, "package.json"),
  ];
  for (const pkgPath of candidates) {
    try {
      const req = createRequire(pkgPath);
      const mod = req("playwright");
      if (mod?.chromium) {
        return mod;
      }
    } catch {
      // Try next workspace package.
    }
  }
  throw new Error("Could not resolve playwright from workspace packages");
}

function formatUsd(amount) {
  return new Intl.NumberFormat("en-US", {
    style: "currency",
    currency: "USD",
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  }).format(amount);
}

function formatWholeUsd(amount) {
  return new Intl.NumberFormat("en-US", {
    style: "currency",
    currency: "USD",
    minimumFractionDigits: 0,
    maximumFractionDigits: 0,
  }).format(amount);
}

async function run() {
  const playwright = await loadPlaywright();
  const server = await startCalculatorServer({ port: 0, enableTalvy: true });
  const noTalvyServer = await startCalculatorServer({ port: 0, enableTalvy: false });
  const browser = await playwright.chromium.launch({ headless: true });

  try {
    // Verify --no-talvy static serving strips talvy-actions.js cleanly.
    const [noTalvyHtmlRes, noTalvyScriptRes] = await Promise.all([
      fetch(`${noTalvyServer.url}/`),
      fetch(`${noTalvyServer.url}/talvy-actions.js`),
    ]);
    assert.equal(noTalvyHtmlRes.status, 200);
    assert.equal(noTalvyScriptRes.status, 404);
    const noTalvyHtml = await noTalvyHtmlRes.text();
    assert.equal(noTalvyHtml.includes("/talvy-actions.js"), false);
    console.log("PASS [no-talvy mode]: strips talvy-actions.js and returns 404 for bundle");

    // Scenario 1: Human browser (navigator.webdriver overridden to false, no WebMCP).
    {
      const context = await browser.newContext();
      await context.addInitScript(() => {
        Object.defineProperty(Navigator.prototype, "webdriver", {
          get: () => false,
          configurable: true,
        });
      });
      const page = await context.newPage();
      await page.goto(server.url, { waitUntil: "networkidle" });

      const humanCheck = await page.evaluate(() => ({
        webdriver: navigator.webdriver,
        talvyType: typeof window.talvy,
        surfaceCount: document.querySelectorAll("[data-talvy-agent-surface]").length,
      }));
      assert.equal(humanCheck.webdriver, false);
      assert.equal(humanCheck.talvyType, "undefined");
      assert.equal(humanCheck.surfaceCount, 0);
      assert.equal(await page.locator("#mortgage-form").isVisible(), true);

      const mortgageInput = {
        homePrice: 500000,
        downPayment: 50000,
        annualRatePercent: 6.25,
        termYears: 30,
        propertyTaxAnnual: 6000,
        homeInsuranceAnnual: 1800,
        hoaMonthly: 150,
        extraMonthlyPrincipal: 200,
      };
      const expectedMortgage = calculateMortgage(mortgageInput);

      await page.fill("#homePrice", String(mortgageInput.homePrice));
      await page.fill("#downPayment", String(mortgageInput.downPayment));
      await page.fill("#annualRatePercent", String(mortgageInput.annualRatePercent));
      await page.selectOption("#termYears", String(mortgageInput.termYears));
      await page.fill("#propertyTaxAnnual", String(mortgageInput.propertyTaxAnnual));
      await page.fill("#homeInsuranceAnnual", String(mortgageInput.homeInsuranceAnnual));
      await page.fill("#hoaMonthly", String(mortgageInput.hoaMonthly));
      await page.fill("#extraMonthlyPrincipal", String(mortgageInput.extraMonthlyPrincipal));
      await page.click("#calculate-btn");

      assert.equal(
        await page.locator('[data-field="totalMonthlyPayment"]').textContent(),
        formatUsd(expectedMortgage.totalMonthlyPayment),
      );
      assert.equal(
        await page.locator('[data-field="initialMonthlyPmi"]').textContent(),
        formatUsd(expectedMortgage.initialMonthlyPmi),
      );
      assert.equal(
        await page.locator('[data-field="estimatedClosingCosts"]').textContent(),
        formatUsd(expectedMortgage.estimatedClosingCosts),
      );
      assert.equal(
        await page.locator('[data-field="cashToClose"]').textContent(),
        formatUsd(expectedMortgage.cashToClose),
      );
      assert.equal(
        await page.locator('[data-field="pmiDropOffMonth"]').textContent(),
        `Month ${expectedMortgage.pmiDropOffMonth}`,
      );

      // Switch to Affordability Finder tab and verify exact binary search calculation.
      const affInput = {
        maxMonthlyPayment: 3500,
        downPaymentPercent: 10,
        annualRatePercent: 6.5,
        termYears: 30,
        propertyTaxRatePercent: 1.25,
        homeInsuranceAnnual: 1600,
        hoaMonthly: 100,
      };
      const expectedAff = findMaxHomePrice(affInput);

      await page.click("#tab-affordability");
      assert.equal(await page.locator("#affordability-form").isVisible(), true);
      await page.fill("#affMaxMonthlyPayment", String(affInput.maxMonthlyPayment));
      await page.fill("#affDownPaymentPercent", String(affInput.downPaymentPercent));
      await page.fill("#affAnnualRatePercent", String(affInput.annualRatePercent));
      await page.selectOption("#affTermYears", String(affInput.termYears));
      await page.fill("#affPropertyTaxRatePercent", String(affInput.propertyTaxRatePercent));
      await page.fill("#affHomeInsuranceAnnual", String(affInput.homeInsuranceAnnual));
      await page.fill("#affHoaMonthly", String(affInput.hoaMonthly));
      await page.click("#find-max-price-btn");

      assert.equal(
        await page.locator('[data-field="maxHomePrice"]').textContent(),
        formatWholeUsd(expectedAff.maxHomePrice),
      );
      assert.equal(
        await page.locator('[data-field="affordabilityTotalMonthly"]').textContent(),
        formatUsd(expectedAff.totalMonthlyPayment),
      );
      assert.equal(
        await page.locator('[data-field="affordabilityMonthlyPmi"]').textContent(),
        formatUsd(expectedAff.initialMonthlyPmi),
      );

      await context.close();
      console.log(
        `PASS [Scenario 1 - Human browser]: UI interactive, no Talvy surface; payment=${formatUsd(expectedMortgage.totalMonthlyPayment)}, maxHomePrice=${formatWholeUsd(expectedAff.maxHomePrice)}`,
      );
    }

    // Scenario 2: Automated browser (navigator.webdriver === true, no WebMCP).
    {
      const context = await browser.newContext();
      const page = await context.newPage();
      await page.goto(server.url, { waitUntil: "networkidle" });

      const surface = page.locator('[data-talvy-agent-surface="js-pure"]');
      await surface.waitFor({ state: "visible", timeout: 5000 });
      assert.equal(await page.locator("#mortgage-form").isVisible(), false);

      const manifest = await page.evaluate(async () => {
        return await window.talvy.describe();
      });
      assert.equal(manifest.transport, "client");
      assert.equal(manifest.entities.length, 0);
      assert.equal(manifest.actions.length, 6);

      const actionMeta = Object.fromEntries(
        manifest.actions.map((action) => [
          action.name,
          { readOnly: action.readOnly, destructive: action.destructive },
        ]),
      );
      assert.deepEqual(actionMeta, {
        calculate_mortgage: { readOnly: true, destructive: false },
        amortization_schedule: { readOnly: true, destructive: false },
        compare_scenarios: { readOnly: true, destructive: false },
        find_max_home_price: { readOnly: true, destructive: false },
        save_scenario: { readOnly: false, destructive: false },
        reset_scenarios: { readOnly: false, destructive: true },
      });

      const mortgageParams = {
        homePrice: 600000,
        downPayment: 90000,
        annualRatePercent: 6.75,
        termYears: 30,
        propertyTaxAnnual: 7200,
        homeInsuranceAnnual: 1800,
        hoaMonthly: 120,
        extraMonthlyPrincipal: 250,
      };
      const expectedCalc = calculateMortgage(mortgageParams);
      const calcRes = await page.evaluate(
        async (params) => await window.talvy.act({ action: "calculate_mortgage", params }),
        mortgageParams,
      );
      assert.equal(calcRes.result.status, "executed");
      assert.equal(calcRes.result.done, true);
      assert.deepEqual(calcRes.result.data, expectedCalc);

      const schedParams = { ...mortgageParams, fromYear: 1, toYear: 3 };
      const expectedSched = getAmortizationSchedule(schedParams);
      const schedRes = await page.evaluate(
        async (params) => await window.talvy.act({ action: "amortization_schedule", params }),
        schedParams,
      );
      assert.equal(schedRes.result.status, "executed");
      assert.equal(schedRes.result.done, true);
      assert.deepEqual(schedRes.result.data, expectedSched);

      const compareParams = {
        scenarios: [
          {
            label: "30yr 10% Down",
            homePrice: 500000,
            downPayment: 50000,
            annualRatePercent: 6.5,
            termYears: 30,
            propertyTaxAnnual: 5000,
          },
          {
            label: "15yr 20% Down",
            homePrice: 500000,
            downPayment: 100000,
            annualRatePercent: 5.85,
            termYears: 15,
            propertyTaxAnnual: 5000,
          },
        ],
      };
      const expectedCompare = compareScenarios(compareParams.scenarios);
      const compareRes = await page.evaluate(
        async (params) => await window.talvy.act({ action: "compare_scenarios", params }),
        compareParams,
      );
      assert.equal(compareRes.result.status, "executed");
      assert.equal(compareRes.result.done, true);
      assert.deepEqual(compareRes.result.data, expectedCompare);

      const maxPriceParams = {
        maxMonthlyPayment: 3200,
        downPaymentPercent: 15,
        annualRatePercent: 6.5,
        termYears: 30,
        propertyTaxRatePercent: 1.2,
        homeInsuranceAnnual: 1500,
        hoaMonthly: 50,
      };
      const expectedMaxPrice = findMaxHomePrice(maxPriceParams);
      const maxPriceRes = await page.evaluate(
        async (params) => await window.talvy.act({ action: "find_max_home_price", params }),
        maxPriceParams,
      );
      assert.equal(maxPriceRes.result.status, "executed");
      assert.equal(maxPriceRes.result.done, true);
      assert.deepEqual(maxPriceRes.result.data, expectedMaxPrice);

      const saveRes = await page.evaluate(
        async (params) => await window.talvy.act({ action: "save_scenario", params }),
        compareParams.scenarios[0],
      );
      assert.equal(saveRes.result.status, "executed");
      assert.equal(saveRes.result.done, true);
      assert.equal(saveRes.result.data.savedCount, 1);
      assert.equal(saveRes.result.data.label, "30yr 10% Down");

      const resetRes = await page.evaluate(
        async () => await window.talvy.act({ action: "reset_scenarios", params: {} }),
      );
      assert.equal(resetRes.result.status, "executed");
      assert.equal(resetRes.result.done, true);
      assert.deepEqual(resetRes.result.data, { clearedCount: 1, remainingCount: 0 });

      // Security checks in real Chromium.
      const securityResults = await page.evaluate(async (validParams) => {
        async function capture(fn) {
          try {
            const value = await fn();
            return { ok: true, value };
          } catch (error) {
            return {
              ok: false,
              code: error?.code ?? null,
              message: error?.message ?? String(error),
            };
          }
        }

        const extraKey = await capture(() =>
          window.talvy.act({
            action: "calculate_mortgage",
            params: { ...validParams, unexpectedField: 123 },
          }),
        );

        const invalidCrossField = await capture(() =>
          window.talvy.act({
            action: "calculate_mortgage",
            params: { ...validParams, downPayment: validParams.homePrice },
          }),
        );

        const protoPayload = JSON.parse(
          '{"action":"calculate_mortgage","params":{"__proto__":{"polluted":true},"homePrice":400000,"downPayment":80000,"annualRatePercent":6,"termYears":30}}',
        );
        const protoRejected = await capture(() => window.talvy.act(protoPayload));
        const polluted = {}.polluted;

        const unknownAction = await capture(() =>
          window.talvy.act({ action: "nonexistent_action", params: {} }),
        );

        const queryForbidden = await capture(() => window.talvy.query({ entity: "mortgages" }));
        const checkForbidden = await capture(() => window.talvy.check("x"));

        return {
          extraKey,
          invalidCrossField,
          protoRejected,
          polluted,
          unknownAction,
          queryForbidden,
          checkForbidden,
        };
      }, mortgageParams);

      assert.equal(securityResults.extraKey.ok, false);
      assert.equal(securityResults.extraKey.code, "INVALID_INPUT");

      assert.equal(securityResults.invalidCrossField.ok, false);
      assert.equal(securityResults.invalidCrossField.code, "INVALID_INPUT");

      assert.equal(securityResults.protoRejected.ok, false);
      assert.equal(securityResults.protoRejected.code, "INVALID_INPUT");
      assert.equal(securityResults.polluted, undefined);

      assert.equal(securityResults.unknownAction.ok, false);
      assert.ok(
        ["NOT_FOUND", "INVALID_INPUT"].includes(securityResults.unknownAction.code),
        `Unexpected unknown action error code: ${securityResults.unknownAction.code}`,
      );

      assert.equal(securityResults.queryForbidden.ok, false);
      assert.equal(securityResults.queryForbidden.code, "FORBIDDEN");

      assert.equal(securityResults.checkForbidden.ok, false);
      assert.equal(securityResults.checkForbidden.code, "FORBIDDEN");

      // Click "Switch to standard UI" and verify DOM restoration + URL update.
      await surface.getByRole("button", { name: "Switch to standard UI" }).click();
      assert.equal(await page.locator("[data-talvy-agent-surface]").count(), 0);
      assert.equal(await page.locator("#mortgage-form").isVisible(), true);
      const currentUrl = new URL(page.url());
      assert.equal(currentUrl.searchParams.get("talvy_ui"), "human");

      await context.close();
      console.log(
        "PASS [Scenario 2 - Automated browser]: agent surface active, all 6 actions + security checks + switch-to-human verified",
      );
    }

    // Scenario 3: Human override (?talvy_ui=human in automated Chromium).
    {
      const context = await browser.newContext();
      const page = await context.newPage();
      await page.goto(`${server.url}/?talvy_ui=human`, { waitUntil: "networkidle" });

      const overrideCheck = await page.evaluate(() => ({
        webdriver: navigator.webdriver,
        talvyType: typeof window.talvy,
        surfaceCount: document.querySelectorAll("[data-talvy-agent-surface]").length,
      }));
      assert.equal(overrideCheck.webdriver, true);
      assert.equal(overrideCheck.talvyType, "undefined");
      assert.equal(overrideCheck.surfaceCount, 0);
      assert.equal(await page.locator("#mortgage-form").isVisible(), true);

      await context.close();
      console.log(
        "PASS [Scenario 3 - Human override (?talvy_ui=human)]: window.talvy undefined, human UI stays visible",
      );
    }

    // Scenario 4: Simulated WebMCP (document.modelContext injected via addInitScript).
    {
      const context = await browser.newContext();
      await context.addInitScript(() => {
        const tools = new Map();
        window.__mockWebMcpTools = tools;
        Object.defineProperty(document, "modelContext", {
          configurable: true,
          value: {
            registerTool(tool, options) {
              tools.set(tool.name, tool);
              options?.signal?.addEventListener(
                "abort",
                () => {
                  tools.delete(tool.name);
                },
                { once: true },
              );
            },
            unregisterTool(name) {
              tools.delete(name);
            },
          },
        });
      });

      const page = await context.newPage();
      await page.goto(server.url, { waitUntil: "networkidle" });
      await page.waitForFunction(() => window.__mockWebMcpTools?.size === 6, null, {
        timeout: 5000,
      });

      const webMcpState = await page.evaluate(() => {
        const tools = Array.from(window.__mockWebMcpTools.values()).map((tool) => ({
          name: tool.name,
          annotations: tool.annotations,
        }));
        return {
          talvyType: typeof window.talvy,
          surfaceCount: document.querySelectorAll("[data-talvy-agent-surface]").length,
          tools,
        };
      });

      assert.equal(webMcpState.talvyType, "undefined");
      assert.equal(webMcpState.surfaceCount, 0);
      assert.equal(await page.locator("#mortgage-form").isVisible(), true);

      const toolAnnotations = Object.fromEntries(
        webMcpState.tools.map((tool) => [tool.name, tool.annotations]),
      );
      assert.deepEqual(toolAnnotations, {
        calculate_mortgage: { readOnlyHint: true, destructiveHint: false },
        amortization_schedule: { readOnlyHint: true, destructiveHint: false },
        compare_scenarios: { readOnlyHint: true, destructiveHint: false },
        find_max_home_price: { readOnlyHint: true, destructiveHint: false },
        save_scenario: { readOnlyHint: false, destructiveHint: false },
        reset_scenarios: { readOnlyHint: false, destructiveHint: true },
      });
      assert.equal("confirm" in toolAnnotations, false);
      assert.equal("talvy_check" in toolAnnotations, false);

      const testInput = {
        homePrice: 420000,
        downPayment: 42000,
        annualRatePercent: 6.1,
        termYears: 30,
        propertyTaxAnnual: 4200,
        homeInsuranceAnnual: 1400,
        hoaMonthly: 75,
      };
      const expectedWebMcpCalc = calculateMortgage(testInput);

      const webMcpExec = await page.evaluate(async (input) => {
        const tool = window.__mockWebMcpTools.get("calculate_mortgage");
        const validResult = await tool.execute(input);
        const invalidResult = await tool.execute({ ...input, bogusExtra: true });
        return { validResult, invalidResult };
      }, testInput);

      assert.equal(webMcpExec.validResult.result.status, "executed");
      assert.equal(webMcpExec.validResult.result.done, true);
      assert.deepEqual(webMcpExec.validResult.result.data, expectedWebMcpCalc);

      assert.equal(webMcpExec.invalidResult.isError, true);
      assert.equal(webMcpExec.invalidResult.error.code, "INVALID_INPUT");

      await context.close();
      console.log(
        "PASS [Scenario 4 - Simulated WebMCP]: 6 tools registered with exact annotations, human UI untouched, execute + invalid input verified",
      );
    }

    console.log("ALL CHROMIUM E2E ASSERTIONS PASSED.");
  } finally {
    await browser.close();
    await server.close();
    await noTalvyServer.close();
  }
}

run().catch((error) => {
  console.error("E2E FAILED:", error);
  process.exit(1);
});
