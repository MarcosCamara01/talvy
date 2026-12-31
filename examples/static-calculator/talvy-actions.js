import { defineClientAction, registerClientActions } from "@talvy/client";
import { z } from "zod";
import {
  calculateMortgage,
  compareScenarios,
  findMaxHomePrice,
  getAmortizationSchedule,
  resetSavedScenarios,
  saveScenario,
} from "./calculator.js";

const mortgageBaseShape = {
  homePrice: z
    .number()
    .positive()
    .max(100_000_000)
    .describe("Home purchase price in USD"),
  downPayment: z
    .number()
    .min(0)
    .max(100_000_000)
    .describe("Down payment amount in USD (must be less than homePrice)"),
  annualRatePercent: z
    .number()
    .min(0)
    .max(50)
    .describe("Annual fixed interest rate as a percentage (e.g. 6.5)"),
  termYears: z
    .number()
    .int()
    .min(1)
    .max(50)
    .describe("Loan term in years (e.g. 15 or 30)"),
  propertyTaxAnnual: z
    .number()
    .min(0)
    .max(10_000_000)
    .optional()
    .describe("Annual property tax in USD (default 0)"),
  homeInsuranceAnnual: z
    .number()
    .min(0)
    .max(10_000_000)
    .optional()
    .describe("Annual homeowners insurance in USD (default 0)"),
  hoaMonthly: z
    .number()
    .min(0)
    .max(1_000_000)
    .optional()
    .describe("Monthly HOA dues in USD (default 0)"),
  extraMonthlyPrincipal: z
    .number()
    .min(0)
    .max(100_000_000)
    .optional()
    .describe("Optional extra monthly principal payment in USD (default 0)"),
};

const mortgageInputSchema = z.object(mortgageBaseShape).refine(
  (v) => v.downPayment < v.homePrice,
  {
    message: "downPayment must be less than homePrice",
    path: ["downPayment"],
  },
);

const amortizationInputSchema = z
  .object({
    ...mortgageBaseShape,
    year: z
      .number()
      .int()
      .min(1)
      .max(50)
      .optional()
      .describe("Optional single 1-indexed year to return"),
    fromYear: z
      .number()
      .int()
      .min(1)
      .max(50)
      .optional()
      .describe("Optional inclusive start year"),
    toYear: z
      .number()
      .int()
      .min(1)
      .max(50)
      .optional()
      .describe("Optional inclusive end year"),
  })
  .refine((v) => v.downPayment < v.homePrice, {
    message: "downPayment must be less than homePrice",
    path: ["downPayment"],
  })
  .refine((v) => v.fromYear === undefined || v.toYear === undefined || v.fromYear <= v.toYear, {
    message: "fromYear must be less than or equal to toYear",
    path: ["toYear"],
  });

const labeledScenarioSchema = z
  .object({
    label: z.string().trim().min(1).max(80).describe("Scenario display label"),
    ...mortgageBaseShape,
  })
  .refine((v) => v.downPayment < v.homePrice, {
    message: "downPayment must be less than homePrice",
    path: ["downPayment"],
  });

const compareScenariosInputSchema = z.object({
  scenarios: z
    .array(labeledScenarioSchema)
    .min(2)
    .max(6)
    .describe("Between 2 and 6 labeled mortgage scenarios to compare"),
});

const findMaxHomePriceInputSchema = z.object({
  maxMonthlyPayment: z
    .number()
    .positive()
    .max(1_000_000)
    .describe("Maximum total monthly housing payment in USD"),
  downPaymentPercent: z
    .number()
    .min(0)
    .max(99.99)
    .describe("Down payment percentage of home price (0 to less than 100)"),
  annualRatePercent: z
    .number()
    .min(0)
    .max(50)
    .describe("Annual fixed interest rate as a percentage"),
  termYears: z
    .number()
    .int()
    .min(1)
    .max(50)
    .describe("Loan term in years"),
  propertyTaxRatePercent: z
    .number()
    .min(0)
    .max(20)
    .optional()
    .describe("Annual property tax rate as percentage of home price (default 0)"),
  homeInsuranceAnnual: z
    .number()
    .min(0)
    .max(10_000_000)
    .optional()
    .describe("Annual homeowners insurance in USD (default 0)"),
  hoaMonthly: z
    .number()
    .min(0)
    .max(1_000_000)
    .optional()
    .describe("Monthly HOA dues in USD (default 0)"),
});

const calculateMortgageAction = defineClientAction({
  name: "calculate_mortgage",
  description:
    "Calculate monthly payment breakdown, LTV, tiered PMI with 78% drop-off month, marginal closing costs, cash to close, payoff duration, and total loan cost.",
  readOnly: true,
  inputSchema: mortgageInputSchema,
  execute: (input) => calculateMortgage(input),
});

const amortizationScheduleAction = defineClientAction({
  name: "amortization_schedule",
  description:
    "Compute the yearly amortization schedule with principal, interest, PMI drop-off at 78% LTV, ending balance, and cumulative interest. Optionally filter by year or fromYear/toYear.",
  readOnly: true,
  inputSchema: amortizationInputSchema,
  execute: (input) => getAmortizationSchedule(input),
});

const compareScenariosAction = defineClientAction({
  name: "compare_scenarios",
  description:
    "Compare 2 to 6 labeled mortgage scenarios side-by-side and identify lowest monthly payment, lowest total interest, and spreads.",
  readOnly: true,
  inputSchema: compareScenariosInputSchema,
  execute: (input) => compareScenarios(input.scenarios),
});

const findMaxHomePriceAction = defineClientAction({
  name: "find_max_home_price",
  description:
    "Find the exact maximum integer home price whose total monthly payment (including P&I, tiered PMI, property tax, insurance, and HOA) stays within maxMonthlyPayment.",
  readOnly: true,
  inputSchema: findMaxHomePriceInputSchema,
  execute: (input) => findMaxHomePrice(input),
});

const saveScenarioAction = defineClientAction({
  name: "save_scenario",
  description: "Save a labeled mortgage scenario to the in-page comparison table (up to 6 scenarios).",
  readOnly: false,
  destructive: false,
  inputSchema: labeledScenarioSchema,
  execute: (input) => saveScenario(input),
});

const resetScenariosAction = defineClientAction({
  name: "reset_scenarios",
  description: "Clear all saved mortgage scenarios from the comparison table.",
  readOnly: false,
  destructive: true,
  inputSchema: z.object({}),
  execute: () => resetSavedScenarios(),
});

void registerClientActions({
  name: "Home Mortgage & Affordability Calculator",
  description:
    "Pure client-side mortgage, amortization, scenario comparison, and affordability calculator.",
  actions: [
    calculateMortgageAction,
    amortizationScheduleAction,
    compareScenariosAction,
    findMaxHomePriceAction,
    saveScenarioAction,
    resetScenariosAction,
  ],
});
