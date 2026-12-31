const BASE_TITLE_RECORDING_FEE = 1450;
const APPRAISAL_FEE = 625;
const ORIGINATION_TIER_CAP = 400000;
const ORIGINATION_RATE_LOW = 0.0065;
const ORIGINATION_RATE_HIGH = 0.005;
const PMI_DROP_OFF_LTV_RATIO = 0.78;
const MAX_SAVED_SCENARIOS = 6;

const savedScenarios = [];
let currentCalculationInput = null;
let currentScheduleResult = null;
let domHooks = null;

export function round2(value) {
  if (!Number.isFinite(value)) {
    throw new Error("Expected a finite numeric value");
  }
  const rounded =
    Math.round((value + (value >= 0 ? Number.EPSILON : -Number.EPSILON)) * 100) / 100;
  return Object.is(rounded, -0) ? 0 : rounded;
}

function assertFiniteNumber(value, name, { min = -Infinity, max = Infinity, integer = false } = {}) {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new Error(`${name} must be a finite number`);
  }
  if (integer && !Number.isInteger(value)) {
    throw new Error(`${name} must be an integer`);
  }
  if (value < min || value > max) {
    throw new Error(`${name} must be between ${min} and ${max}`);
  }
  return value;
}

export function getPmiAnnualRatePercent(loanAmount, homePrice) {
  if (loanAmount <= homePrice * 0.8 + 1e-9) return 0;
  if (loanAmount <= homePrice * 0.85 + 1e-9) return 0.38;
  if (loanAmount <= homePrice * 0.9 + 1e-9) return 0.58;
  if (loanAmount <= homePrice * 0.95 + 1e-9) return 0.82;
  return 1.15;
}

export function calculateClosingCosts(loanAmount) {
  const firstTierLoan = Math.min(loanAmount, ORIGINATION_TIER_CAP);
  const secondTierLoan = Math.max(0, loanAmount - ORIGINATION_TIER_CAP);
  const originationFee = round2(
    firstTierLoan * ORIGINATION_RATE_LOW + secondTierLoan * ORIGINATION_RATE_HIGH,
  );
  const total = round2(BASE_TITLE_RECORDING_FEE + originationFee + APPRAISAL_FEE);
  return {
    titleAndRecordingFee: BASE_TITLE_RECORDING_FEE,
    appraisalFee: APPRAISAL_FEE,
    originationFee,
    estimatedClosingCosts: total,
  };
}

function calculatePrincipalAndInterest(loanAmount, annualRatePercent, termYears) {
  const totalMonths = termYears * 12;
  const monthlyRate = annualRatePercent / 100 / 12;
  if (monthlyRate === 0) {
    return round2(loanAmount / totalMonths);
  }
  const growth = Math.pow(1 + monthlyRate, totalMonths);
  return round2((loanAmount * monthlyRate * growth) / (growth - 1));
}

function validateMortgageInput(rawInput) {
  if (typeof rawInput !== "object" || rawInput === null) {
    throw new Error("Mortgage input must be an object");
  }
  const homePrice = assertFiniteNumber(rawInput.homePrice, "homePrice", {
    min: 1,
    max: 100_000_000,
  });
  const downPayment = assertFiniteNumber(rawInput.downPayment, "downPayment", {
    min: 0,
    max: 100_000_000,
  });
  if (downPayment >= homePrice) {
    throw new Error("downPayment must be less than homePrice");
  }
  const annualRatePercent = assertFiniteNumber(rawInput.annualRatePercent, "annualRatePercent", {
    min: 0,
    max: 50,
  });
  const termYears = assertFiniteNumber(rawInput.termYears, "termYears", {
    min: 1,
    max: 50,
    integer: true,
  });
  const propertyTaxAnnual = assertFiniteNumber(
    rawInput.propertyTaxAnnual ?? 0,
    "propertyTaxAnnual",
    { min: 0, max: 10_000_000 },
  );
  const homeInsuranceAnnual = assertFiniteNumber(
    rawInput.homeInsuranceAnnual ?? 0,
    "homeInsuranceAnnual",
    { min: 0, max: 10_000_000 },
  );
  const hoaMonthly = assertFiniteNumber(rawInput.hoaMonthly ?? 0, "hoaMonthly", {
    min: 0,
    max: 1_000_000,
  });
  const extraMonthlyPrincipal = assertFiniteNumber(
    rawInput.extraMonthlyPrincipal ?? 0,
    "extraMonthlyPrincipal",
    { min: 0, max: 100_000_000 },
  );

  return {
    homePrice,
    downPayment,
    annualRatePercent,
    termYears,
    propertyTaxAnnual,
    homeInsuranceAnnual,
    hoaMonthly,
    extraMonthlyPrincipal,
  };
}

function simulateAmortization({
  homePrice,
  loanAmount,
  annualRatePercent,
  termYears,
  principalAndInterest,
  initialMonthlyPmi,
  extraMonthlyPrincipal,
}) {
  const totalScheduledMonths = termYears * 12;
  const monthlyRate = annualRatePercent / 100 / 12;
  const pmiDropThreshold = homePrice * PMI_DROP_OFF_LTV_RATIO;

  let balance = round2(loanAmount);
  let pmiActive = initialMonthlyPmi > 0;
  let pmiDropOffMonth = null;
  let totalInterestPaid = 0;
  let totalPmiPaid = 0;
  let month = 0;

  const yearlyMap = new Map();
  const maxMonths = totalScheduledMonths + 24;

  while (balance > 0.005 && month < maxMonths) {
    month += 1;
    const interestForMonth = round2(balance * monthlyRate);
    const pmiForMonth = pmiActive ? initialMonthlyPmi : 0;

    let scheduledPrincipal = round2(principalAndInterest - interestForMonth);
    if (scheduledPrincipal < 0) {
      scheduledPrincipal = 0;
    }

    let principalPayment = round2(scheduledPrincipal + extraMonthlyPrincipal);
    const isFinalScheduledBaselineMonth =
      extraMonthlyPrincipal === 0 && month === totalScheduledMonths;

    if (
      principalPayment >= balance ||
      (isFinalScheduledBaselineMonth && balance - principalPayment < 10)
    ) {
      principalPayment = balance;
    }

    balance = round2(Math.max(0, balance - principalPayment));
    totalInterestPaid = round2(totalInterestPaid + interestForMonth);
    totalPmiPaid = round2(totalPmiPaid + pmiForMonth);

    if (pmiActive && balance <= pmiDropThreshold + 1e-9) {
      pmiDropOffMonth = month;
      pmiActive = false;
    }

    const yearNumber = Math.ceil(month / 12);
    let yearRow = yearlyMap.get(yearNumber);
    if (!yearRow) {
      yearRow = {
        year: yearNumber,
        principalPaid: 0,
        interestPaid: 0,
        pmiPaid: 0,
        endingBalance: balance,
        cumulativeInterest: totalInterestPaid,
      };
      yearlyMap.set(yearNumber, yearRow);
    }

    yearRow.principalPaid = round2(yearRow.principalPaid + principalPayment);
    yearRow.interestPaid = round2(yearRow.interestPaid + interestForMonth);
    yearRow.pmiPaid = round2(yearRow.pmiPaid + pmiForMonth);
    yearRow.endingBalance = balance;
    yearRow.cumulativeInterest = totalInterestPaid;
  }

  return {
    payoffMonths: month,
    totalInterestPaid,
    totalPmiPaid,
    pmiDropOffMonth,
    years: Array.from(yearlyMap.values()),
  };
}

export function calculateMortgage(rawInput) {
  const input = validateMortgageInput(rawInput);
  const loanAmount = round2(input.homePrice - input.downPayment);
  const ltvPercent = round2((loanAmount / input.homePrice) * 100);
  const pmiAnnualRatePercent = getPmiAnnualRatePercent(loanAmount, input.homePrice);
  const initialMonthlyPmi = round2((loanAmount * (pmiAnnualRatePercent / 100)) / 12);

  const principalAndInterest = calculatePrincipalAndInterest(
    loanAmount,
    input.annualRatePercent,
    input.termYears,
  );
  const monthlyPropertyTax = round2(input.propertyTaxAnnual / 12);
  const monthlyInsurance = round2(input.homeInsuranceAnnual / 12);
  const monthlyHoa = round2(input.hoaMonthly);
  const totalMonthlyPayment = round2(
    principalAndInterest + monthlyPropertyTax + monthlyInsurance + monthlyHoa + initialMonthlyPmi,
  );

  const closing = calculateClosingCosts(loanAmount);
  const cashToClose = round2(input.downPayment + closing.estimatedClosingCosts);

  const simulation = simulateAmortization({
    homePrice: input.homePrice,
    loanAmount,
    annualRatePercent: input.annualRatePercent,
    termYears: input.termYears,
    principalAndInterest,
    initialMonthlyPmi,
    extraMonthlyPrincipal: input.extraMonthlyPrincipal,
  });

  let monthsSaved = 0;
  if (input.extraMonthlyPrincipal > 0) {
    const baseline = simulateAmortization({
      homePrice: input.homePrice,
      loanAmount,
      annualRatePercent: input.annualRatePercent,
      termYears: input.termYears,
      principalAndInterest,
      initialMonthlyPmi,
      extraMonthlyPrincipal: 0,
    });
    monthsSaved = Math.max(0, baseline.payoffMonths - simulation.payoffMonths);
  }

  const totalCostOfLoan = round2(
    loanAmount + simulation.totalInterestPaid + simulation.totalPmiPaid + closing.estimatedClosingCosts,
  );

  return {
    homePrice: round2(input.homePrice),
    downPayment: round2(input.downPayment),
    loanAmount,
    ltvPercent,
    pmiAnnualRatePercent,
    initialMonthlyPmi,
    pmiDropOffMonth: simulation.pmiDropOffMonth,
    principalAndInterest,
    monthlyPropertyTax,
    monthlyInsurance,
    monthlyHoa,
    totalMonthlyPayment,
    estimatedClosingCosts: closing.estimatedClosingCosts,
    cashToClose,
    payoffMonths: simulation.payoffMonths,
    monthsSaved,
    totalInterestPaid: simulation.totalInterestPaid,
    totalPmiPaid: simulation.totalPmiPaid,
    totalCostOfLoan,
  };
}

export function getAmortizationSchedule(rawInput) {
  const input = validateMortgageInput(rawInput);
  const loanAmount = round2(input.homePrice - input.downPayment);
  const pmiAnnualRatePercent = getPmiAnnualRatePercent(loanAmount, input.homePrice);
  const initialMonthlyPmi = round2((loanAmount * (pmiAnnualRatePercent / 100)) / 12);
  const principalAndInterest = calculatePrincipalAndInterest(
    loanAmount,
    input.annualRatePercent,
    input.termYears,
  );

  const simulation = simulateAmortization({
    homePrice: input.homePrice,
    loanAmount,
    annualRatePercent: input.annualRatePercent,
    termYears: input.termYears,
    principalAndInterest,
    initialMonthlyPmi,
    extraMonthlyPrincipal: input.extraMonthlyPrincipal,
  });

  const filterYear =
    rawInput.year !== undefined
      ? assertFiniteNumber(rawInput.year, "year", { min: 1, max: 50, integer: true })
      : null;
  const fromYear =
    rawInput.fromYear !== undefined
      ? assertFiniteNumber(rawInput.fromYear, "fromYear", { min: 1, max: 50, integer: true })
      : null;
  const toYear =
    rawInput.toYear !== undefined
      ? assertFiniteNumber(rawInput.toYear, "toYear", { min: 1, max: 50, integer: true })
      : null;

  if (fromYear !== null && toYear !== null && fromYear > toYear) {
    throw new Error("fromYear must be less than or equal to toYear");
  }

  let years = simulation.years;
  if (filterYear !== null) {
    years = years.filter((row) => row.year === filterYear);
  } else if (fromYear !== null || toYear !== null) {
    years = years.filter((row) => {
      if (fromYear !== null && row.year < fromYear) return false;
      if (toYear !== null && row.year > toYear) return false;
      return true;
    });
  }

  return {
    summary: {
      loanAmount,
      payoffMonths: simulation.payoffMonths,
      totalInterestPaid: simulation.totalInterestPaid,
      totalPmiPaid: simulation.totalPmiPaid,
      pmiDropOffMonth: simulation.pmiDropOffMonth,
    },
    years,
  };
}

export function compareScenarios(scenarios) {
  if (!Array.isArray(scenarios) || scenarios.length < 2 || scenarios.length > 6) {
    throw new Error("compareScenarios requires between 2 and 6 scenarios");
  }

  const computed = scenarios.map((scenario, index) => {
    if (typeof scenario !== "object" || scenario === null) {
      throw new Error(`Scenario at index ${index} must be an object`);
    }
    const label = typeof scenario.label === "string" ? scenario.label.trim() : "";
    if (label.length === 0) {
      throw new Error(`Scenario at index ${index} must have a non-empty label`);
    }
    return {
      label,
      ...calculateMortgage(scenario),
    };
  });

  let lowestMonthly = computed[0];
  let highestMonthly = computed[0];
  let lowestInterest = computed[0];
  let highestInterest = computed[0];

  for (let i = 1; i < computed.length; i += 1) {
    const item = computed[i];
    if (item.totalMonthlyPayment < lowestMonthly.totalMonthlyPayment) {
      lowestMonthly = item;
    }
    if (item.totalMonthlyPayment > highestMonthly.totalMonthlyPayment) {
      highestMonthly = item;
    }
    if (item.totalInterestPaid < lowestInterest.totalInterestPaid) {
      lowestInterest = item;
    }
    if (item.totalInterestPaid > highestInterest.totalInterestPaid) {
      highestInterest = item;
    }
  }

  return {
    scenarios: computed,
    lowestMonthlyPayment: {
      label: lowestMonthly.label,
      totalMonthlyPayment: lowestMonthly.totalMonthlyPayment,
    },
    lowestTotalInterest: {
      label: lowestInterest.label,
      totalInterestPaid: lowestInterest.totalInterestPaid,
    },
    monthlySpread: round2(highestMonthly.totalMonthlyPayment - lowestMonthly.totalMonthlyPayment),
    totalInterestSpread: round2(
      highestInterest.totalInterestPaid - lowestInterest.totalInterestPaid,
    ),
  };
}

export function findMaxHomePrice(rawInput) {
  if (typeof rawInput !== "object" || rawInput === null) {
    throw new Error("Affordability input must be an object");
  }
  const maxMonthlyPayment = assertFiniteNumber(rawInput.maxMonthlyPayment, "maxMonthlyPayment", {
    min: 1,
    max: 1_000_000,
  });
  const downPaymentPercent = assertFiniteNumber(
    rawInput.downPaymentPercent,
    "downPaymentPercent",
    { min: 0, max: 99.99 },
  );
  const annualRatePercent = assertFiniteNumber(rawInput.annualRatePercent, "annualRatePercent", {
    min: 0,
    max: 50,
  });
  const termYears = assertFiniteNumber(rawInput.termYears, "termYears", {
    min: 1,
    max: 50,
    integer: true,
  });
  const propertyTaxRatePercent = assertFiniteNumber(
    rawInput.propertyTaxRatePercent ?? 0,
    "propertyTaxRatePercent",
    { min: 0, max: 20 },
  );
  const homeInsuranceAnnual = assertFiniteNumber(
    rawInput.homeInsuranceAnnual ?? 0,
    "homeInsuranceAnnual",
    { min: 0, max: 10_000_000 },
  );
  const hoaMonthly = assertFiniteNumber(rawInput.hoaMonthly ?? 0, "hoaMonthly", {
    min: 0,
    max: 1_000_000,
  });

  function evaluatePrice(homePrice) {
    const downPayment = round2(homePrice * (downPaymentPercent / 100));
    const loanAmount = round2(homePrice - downPayment);
    const ltvPercent = round2((loanAmount / homePrice) * 100);
    const pmiAnnualRatePercent = getPmiAnnualRatePercent(loanAmount, homePrice);
    const initialMonthlyPmi = round2((loanAmount * (pmiAnnualRatePercent / 100)) / 12);
    const principalAndInterest = calculatePrincipalAndInterest(
      loanAmount,
      annualRatePercent,
      termYears,
    );
    const propertyTaxAnnual = homePrice * (propertyTaxRatePercent / 100);
    const monthlyPropertyTax = round2(propertyTaxAnnual / 12);
    const monthlyInsurance = round2(homeInsuranceAnnual / 12);
    const monthlyHoa = round2(hoaMonthly);
    const totalMonthlyPayment = round2(
      principalAndInterest + monthlyPropertyTax + monthlyInsurance + monthlyHoa + initialMonthlyPmi,
    );
    const closing = calculateClosingCosts(loanAmount);
    const cashToClose = round2(downPayment + closing.estimatedClosingCosts);

    return {
      maxHomePrice: homePrice,
      downPayment,
      loanAmount,
      ltvPercent,
      initialMonthlyPmi,
      principalAndInterest,
      monthlyPropertyTax,
      monthlyInsurance,
      monthlyHoa,
      totalMonthlyPayment,
      remainingMonthlyBudget: round2(maxMonthlyPayment - totalMonthlyPayment),
      estimatedClosingCosts: closing.estimatedClosingCosts,
      cashToClose,
    };
  }

  const minEval = evaluatePrice(1);
  if (minEval.totalMonthlyPayment > maxMonthlyPayment) {
    throw new Error(
      "Fixed monthly costs (insurance and HOA) exceed maxMonthlyPayment; no home price fits within budget",
    );
  }

  let low = 1;
  let high = 100_000;
  const maxCap = 100_000_000;

  while (high < maxCap && evaluatePrice(high).totalMonthlyPayment <= maxMonthlyPayment) {
    low = high;
    high = Math.min(maxCap, high * 2);
  }

  if (high === maxCap && evaluatePrice(maxCap).totalMonthlyPayment <= maxMonthlyPayment) {
    return evaluatePrice(maxCap);
  }

  while (low < high) {
    const mid = Math.floor((low + high + 1) / 2);
    if (evaluatePrice(mid).totalMonthlyPayment <= maxMonthlyPayment) {
      low = mid;
    } else {
      high = mid - 1;
    }
  }

  while (low < maxCap && evaluatePrice(low + 1).totalMonthlyPayment <= maxMonthlyPayment) {
    low += 1;
  }

  return evaluatePrice(low);
}

export function getSavedScenarios() {
  return savedScenarios.map((entry) => ({
    label: entry.label,
    input: { ...entry.input },
    result: { ...entry.result },
  }));
}

export function saveScenario(rawScenario) {
  if (typeof rawScenario !== "object" || rawScenario === null) {
    throw new Error("Scenario must be an object");
  }
  const label = typeof rawScenario.label === "string" ? rawScenario.label.trim() : "";
  if (label.length === 0) {
    throw new Error("Scenario label must be a non-empty string");
  }
  const input = validateMortgageInput(rawScenario);
  const result = calculateMortgage(input);

  const existingIndex = savedScenarios.findIndex(
    (entry) => entry.label.toLowerCase() === label.toLowerCase(),
  );
  if (existingIndex === -1 && savedScenarios.length >= MAX_SAVED_SCENARIOS) {
    throw new Error(`Cannot save more than ${MAX_SAVED_SCENARIOS} scenarios`);
  }

  const record = { label, input, result };
  if (existingIndex >= 0) {
    savedScenarios[existingIndex] = record;
  } else {
    savedScenarios.push(record);
  }

  domHooks?.renderSavedScenarios();

  return {
    label,
    savedCount: savedScenarios.length,
    result,
    savedLabels: savedScenarios.map((entry) => entry.label),
  };
}

export function resetSavedScenarios() {
  const clearedCount = savedScenarios.length;
  savedScenarios.length = 0;
  domHooks?.renderSavedScenarios();
  return {
    clearedCount,
    remainingCount: 0,
  };
}

function formatCurrency(amount) {
  return new Intl.NumberFormat("en-US", {
    style: "currency",
    currency: "USD",
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  }).format(amount);
}

function formatWholeCurrency(amount) {
  return new Intl.NumberFormat("en-US", {
    style: "currency",
    currency: "USD",
    minimumFractionDigits: 0,
    maximumFractionDigits: 0,
  }).format(amount);
}

function formatPercent(value) {
  return `${value.toFixed(2)}%`;
}

function formatPayoff(months) {
  const years = Math.floor(months / 12);
  const remMonths = months % 12;
  if (remMonths === 0) {
    return `${months} mo (${years} yr)`;
  }
  return `${months} mo (${years} yr ${remMonths} mo)`;
}

function initDomUi() {
  if (typeof document === "undefined") return;
  const mortgageForm = document.getElementById("mortgage-form");
  if (!mortgageForm) return;

  const tabs = Array.from(document.querySelectorAll('[role="tab"]'));
  const panels = Array.from(document.querySelectorAll('[role="tabpanel"]'));

  function activateTab(tabId) {
    for (const tab of tabs) {
      const isSelected = tab.id === tabId;
      tab.setAttribute("aria-selected", isSelected ? "true" : "false");
      tab.tabIndex = isSelected ? 0 : -1;
    }
    for (const panel of panels) {
      const isTarget = panel.getAttribute("aria-labelledby") === tabId;
      panel.hidden = !isTarget;
    }
  }

  for (const tab of tabs) {
    tab.addEventListener("click", () => activateTab(tab.id));
    tab.addEventListener("keydown", (event) => {
      const currentIdx = tabs.indexOf(tab);
      if (event.key === "ArrowRight") {
        event.preventDefault();
        const next = tabs[(currentIdx + 1) % tabs.length];
        activateTab(next.id);
        next.focus();
      } else if (event.key === "ArrowLeft") {
        event.preventDefault();
        const prev = tabs[(currentIdx - 1 + tabs.length) % tabs.length];
        activateTab(prev.id);
        prev.focus();
      }
    });
  }

  const mortgageError = document.getElementById("mortgage-error");
  const saveScenarioBtn = document.getElementById("save-scenario-btn");
  const clearScenariosBtn = document.getElementById("clear-scenarios-btn");
  const yearFilterInput = document.getElementById("amortization-year-filter");
  const clearYearFilterBtn = document.getElementById("clear-year-filter-btn");
  const affordabilityForm = document.getElementById("affordability-form");
  const affordabilityError = document.getElementById("affordability-error");
  const savedCountBadge = document.getElementById("saved-count-badge");

  function setFieldText(fieldName, text) {
    const el = document.querySelector(`[data-field="${fieldName}"]`);
    if (el) el.textContent = text;
  }

  function readMortgageFormInput() {
    const readNum = (id) => Number(document.getElementById(id).value);
    return {
      homePrice: readNum("homePrice"),
      downPayment: readNum("downPayment"),
      annualRatePercent: readNum("annualRatePercent"),
      termYears: readNum("termYears"),
      propertyTaxAnnual: readNum("propertyTaxAnnual"),
      homeInsuranceAnnual: readNum("homeInsuranceAnnual"),
      hoaMonthly: readNum("hoaMonthly"),
      extraMonthlyPrincipal: readNum("extraMonthlyPrincipal"),
    };
  }

  function renderAmortizationTable() {
    const tbody = document.getElementById("amortization-tbody");
    if (!tbody || !currentCalculationInput) return;

    const rawYear = yearFilterInput?.value.trim() ?? "";
    const filterArgs = { ...currentCalculationInput };
    if (rawYear !== "") {
      const parsedYear = Number(rawYear);
      if (Number.isInteger(parsedYear) && parsedYear >= 1) {
        filterArgs.year = parsedYear;
      }
    }

    currentScheduleResult = getAmortizationSchedule(filterArgs);
    const { summary, years } = currentScheduleResult;

    setFieldText("scheduleLoanAmount", formatCurrency(summary.loanAmount));
    setFieldText("schedulePayoffMonths", formatPayoff(summary.payoffMonths));
    setFieldText("scheduleTotalInterest", formatCurrency(summary.totalInterestPaid));
    setFieldText("scheduleTotalPmi", formatCurrency(summary.totalPmiPaid));
    setFieldText(
      "schedulePmiDropOff",
      summary.pmiDropOffMonth === null ? "No PMI" : `Month ${summary.pmiDropOffMonth}`,
    );

    tbody.textContent = "";
    if (years.length === 0) {
      const emptyRow = document.createElement("tr");
      const cell = document.createElement("td");
      cell.colSpan = 6;
      cell.className = "empty-cell";
      cell.textContent = "No amortization rows match the selected year.";
      emptyRow.appendChild(cell);
      tbody.appendChild(emptyRow);
      return;
    }

    for (const row of years) {
      const tr = document.createElement("tr");
      const values = [
        `Year ${row.year}`,
        formatCurrency(row.principalPaid),
        formatCurrency(row.interestPaid),
        formatCurrency(row.pmiPaid),
        formatCurrency(row.endingBalance),
        formatCurrency(row.cumulativeInterest),
      ];
      for (const value of values) {
        const td = document.createElement("td");
        td.textContent = value;
        tr.appendChild(td);
      }
      tbody.appendChild(tr);
    }
  }

  function renderSavedScenarios() {
    if (savedCountBadge) {
      savedCountBadge.textContent = String(savedScenarios.length);
    }
    const emptyState = document.getElementById("compare-empty");
    const summaryBar = document.getElementById("compare-summary");
    const tableWrap = document.getElementById("compare-table-wrap");
    const tbody = document.getElementById("compare-tbody");
    if (!tbody || !emptyState || !summaryBar || !tableWrap) return;

    if (savedScenarios.length === 0) {
      emptyState.hidden = false;
      emptyState.textContent =
        'No saved scenarios yet. Use "Save to Comparison" on the Calculator tab to compare up to 6 loan options side-by-side.';
      summaryBar.hidden = true;
      tableWrap.hidden = true;
      tbody.textContent = "";
      return;
    }

    emptyState.hidden = savedScenarios.length >= 2;
    if (savedScenarios.length === 1) {
      emptyState.textContent =
        "1 scenario saved. Save at least one more scenario to highlight lowest monthly payment and interest savings.";
    }

    let comparison = null;
    if (savedScenarios.length >= 2) {
      comparison = compareScenarios(
        savedScenarios.map((entry) => ({
          label: entry.label,
          ...entry.input,
        })),
      );
      summaryBar.hidden = false;
      setFieldText(
        "compareLowestMonthly",
        `${comparison.lowestMonthlyPayment.label} (${formatCurrency(comparison.lowestMonthlyPayment.totalMonthlyPayment)}/mo)`,
      );
      setFieldText(
        "compareLowestInterest",
        `${comparison.lowestTotalInterest.label} (${formatCurrency(comparison.lowestTotalInterest.totalInterestPaid)})`,
      );
      setFieldText("compareMonthlySpread", `${formatCurrency(comparison.monthlySpread)}/mo`);
      setFieldText("compareInterestSpread", formatCurrency(comparison.totalInterestSpread));
    } else {
      summaryBar.hidden = true;
    }

    tableWrap.hidden = false;
    tbody.textContent = "";

    for (const entry of savedScenarios) {
      const r = entry.result;
      const tr = document.createElement("tr");

      const labelTd = document.createElement("td");
      const labelStrong = document.createElement("strong");
      labelStrong.textContent = entry.label;
      labelTd.appendChild(labelStrong);

      if (comparison && comparison.lowestMonthlyPayment.label === entry.label) {
        const badge = document.createElement("span");
        badge.className = "badge badge-best";
        badge.textContent = "Lowest Monthly";
        labelTd.appendChild(badge);
      }
      if (comparison && comparison.lowestTotalInterest.label === entry.label) {
        const badge = document.createElement("span");
        badge.className = "badge badge-interest";
        badge.textContent = "Lowest Interest";
        labelTd.appendChild(badge);
      }
      tr.appendChild(labelTd);

      const cells = [
        formatWholeCurrency(r.homePrice),
        formatWholeCurrency(r.downPayment),
        `${entry.input.annualRatePercent.toFixed(2)}% / ${entry.input.termYears}yr`,
        formatCurrency(r.totalMonthlyPayment),
        formatCurrency(r.initialMonthlyPmi),
        formatCurrency(r.cashToClose),
        formatCurrency(r.totalInterestPaid),
        formatCurrency(r.totalCostOfLoan),
      ];
      for (const cellText of cells) {
        const td = document.createElement("td");
        td.textContent = cellText;
        tr.appendChild(td);
      }
      tbody.appendChild(tr);
    }
  }

  domHooks = { renderSavedScenarios };

  function runMortgageCalculation() {
    if (mortgageError) {
      mortgageError.hidden = true;
      mortgageError.textContent = "";
    }
    try {
      const input = readMortgageFormInput();
      const result = calculateMortgage(input);
      const closing = calculateClosingCosts(result.loanAmount);
      currentCalculationInput = input;

      setFieldText("totalMonthlyPayment", formatCurrency(result.totalMonthlyPayment));
      setFieldText("principalAndInterest", formatCurrency(result.principalAndInterest));
      setFieldText("monthlyPropertyTax", formatCurrency(result.monthlyPropertyTax));
      setFieldText("monthlyInsurance", formatCurrency(result.monthlyInsurance));
      setFieldText("monthlyHoa", formatCurrency(result.monthlyHoa));
      setFieldText("initialMonthlyPmi", formatCurrency(result.initialMonthlyPmi));
      setFieldText("loanAmount", formatCurrency(result.loanAmount));
      setFieldText("ltvPercent", formatPercent(result.ltvPercent));
      setFieldText("pmiAnnualRatePercent", formatPercent(result.pmiAnnualRatePercent));
      setFieldText(
        "pmiDropOffMonth",
        result.pmiDropOffMonth === null ? "No PMI required" : `Month ${result.pmiDropOffMonth}`,
      );
      setFieldText("estimatedClosingCosts", formatCurrency(result.estimatedClosingCosts));
      setFieldText("originationFee", formatCurrency(closing.originationFee));
      setFieldText("cashToClose", formatCurrency(result.cashToClose));
      setFieldText("payoffMonths", formatPayoff(result.payoffMonths));
      setFieldText(
        "monthsSaved",
        result.monthsSaved > 0 ? `${result.monthsSaved} months saved` : "0 months",
      );
      setFieldText("totalInterestPaid", formatCurrency(result.totalInterestPaid));
      setFieldText("totalPmiPaid", formatCurrency(result.totalPmiPaid));
      setFieldText("totalCostOfLoan", formatCurrency(result.totalCostOfLoan));

      renderAmortizationTable();
      return { input, result };
    } catch (error) {
      if (mortgageError) {
        mortgageError.hidden = false;
        mortgageError.textContent = error instanceof Error ? error.message : String(error);
      }
      return null;
    }
  }

  function runAffordabilitySearch() {
    if (affordabilityError) {
      affordabilityError.hidden = true;
      affordabilityError.textContent = "";
    }
    try {
      const readNum = (id) => Number(document.getElementById(id).value);
      const result = findMaxHomePrice({
        maxMonthlyPayment: readNum("affMaxMonthlyPayment"),
        downPaymentPercent: readNum("affDownPaymentPercent"),
        annualRatePercent: readNum("affAnnualRatePercent"),
        termYears: readNum("affTermYears"),
        propertyTaxRatePercent: readNum("affPropertyTaxRatePercent"),
        homeInsuranceAnnual: readNum("affHomeInsuranceAnnual"),
        hoaMonthly: readNum("affHoaMonthly"),
      });

      setFieldText("maxHomePrice", formatWholeCurrency(result.maxHomePrice));
      setFieldText("affordabilityTotalMonthly", formatCurrency(result.totalMonthlyPayment));
      setFieldText("affordabilityRemainingBudget", formatCurrency(result.remainingMonthlyBudget));
      setFieldText("affordabilityDownPayment", formatCurrency(result.downPayment));
      setFieldText("affordabilityLoanAmount", formatCurrency(result.loanAmount));
      setFieldText("affordabilityLtv", formatPercent(result.ltvPercent));
      setFieldText("affordabilityPrincipalInterest", formatCurrency(result.principalAndInterest));
      setFieldText("affordabilityPropertyTax", formatCurrency(result.monthlyPropertyTax));
      setFieldText("affordabilityInsurance", formatCurrency(result.monthlyInsurance));
      setFieldText("affordabilityHoa", formatCurrency(result.monthlyHoa));
      setFieldText("affordabilityMonthlyPmi", formatCurrency(result.initialMonthlyPmi));
      setFieldText("affordabilityClosingCosts", formatCurrency(result.estimatedClosingCosts));
      setFieldText("affordabilityCashToClose", formatCurrency(result.cashToClose));
    } catch (error) {
      if (affordabilityError) {
        affordabilityError.hidden = false;
        affordabilityError.textContent = error instanceof Error ? error.message : String(error);
      }
    }
  }

  mortgageForm.addEventListener("submit", (event) => {
    event.preventDefault();
    runMortgageCalculation();
  });

  saveScenarioBtn?.addEventListener("click", () => {
    const computed = runMortgageCalculation();
    if (!computed) return;
    const labelInput = document.getElementById("scenarioLabel");
    const customLabel = labelInput?.value.trim() ?? "";
    const autoLabel = `${formatWholeCurrency(computed.input.homePrice)} @ ${computed.input.annualRatePercent}% (${computed.input.termYears}yr)`;
    try {
      saveScenario({
        label: customLabel || autoLabel,
        ...computed.input,
      });
      if (labelInput) labelInput.value = "";
    } catch (error) {
      if (mortgageError) {
        mortgageError.hidden = false;
        mortgageError.textContent = error instanceof Error ? error.message : String(error);
      }
    }
  });

  clearScenariosBtn?.addEventListener("click", () => {
    resetSavedScenarios();
  });

  yearFilterInput?.addEventListener("input", () => {
    renderAmortizationTable();
  });

  clearYearFilterBtn?.addEventListener("click", () => {
    if (yearFilterInput) yearFilterInput.value = "";
    renderAmortizationTable();
  });

  affordabilityForm?.addEventListener("submit", (event) => {
    event.preventDefault();
    runAffordabilitySearch();
  });

  runMortgageCalculation();
  runAffordabilitySearch();
  renderSavedScenarios();
}

if (typeof document !== "undefined") {
  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", initDomUi, { once: true });
  } else {
    initDomUi();
  }
}
