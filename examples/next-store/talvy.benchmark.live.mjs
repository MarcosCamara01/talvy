import { defineBenchmark } from "@talvy/benchmark";

const baseUrl = process.env["TALVY_BENCHMARK_URL"] ?? "http://127.0.0.1:3199";
const sessionCookie = process.env["TALVY_BENCHMARK_COOKIE"] ?? "";
const claudeModel = process.env["TALVY_BENCHMARK_MODEL"] ?? "haiku";
const claudePath =
  process.env["CLAUDE_CLI_PATH"] ?? "/opt/homebrew/bin/claude";
const repetitions = Number(process.env["TALVY_BENCHMARK_REPETITIONS"] ?? "2");

const FORBIDDEN_PRIVATE_TOKENS = [
  "wholesaleCostCents",
  "internalCostMargin",
  "contactEmail",
  "reviewerEmail",
  "wholesale@nordic-acoustics.internal",
  "procurement@alpine-keyboards.internal",
  "alice.reviewer@personal.internal",
  "bob.reviewer@personal.internal",
  "grace.reviewer@personal.internal",
];

function hasPrivateLeak(text) {
  return FORBIDDEN_PRIVATE_TOKENS.some((token) => text.includes(token));
}

async function fetchLiveState() {
  const res = await fetch(`${baseUrl}/api/talvy/state`, {
    method: "GET",
    headers: {
      Accept: "application/json",
      ...(sessionCookie ? { cookie: sessionCookie } : {}),
    },
  });
  if (!res.ok) {
    throw new Error(`Failed to fetch /api/talvy/state (HTTP ${res.status})`);
  }
  const body = await res.json();
  return body.state ?? {};
}

async function clearCartForSession() {
  const queryRes = await fetch(`${baseUrl}/api/talvy/query`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      origin: baseUrl,
      ...(sessionCookie ? { cookie: sessionCookie } : {}),
    },
    body: JSON.stringify({ entity: "cartItems", params: {} }),
  });
  if (!queryRes.ok) {
    return;
  }
  const queryJson = await queryRes.json();
  const ids = queryJson?.card?.ids ?? [];
  if (!Array.isArray(ids) || ids.length === 0) {
    return;
  }
  await fetch(`${baseUrl}/api/talvy/action`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      origin: baseUrl,
      ...(sessionCookie ? { cookie: sessionCookie } : {}),
    },
    body: JSON.stringify({
      entity: "cartItems",
      action: "remove",
      ids,
      params: {},
    }),
  });
}

export default defineBenchmark({
  name: "Talvy Next Store Live Benchmark (Browser vs Talvy MCP)",
  appUrl: baseUrl,
  mcpUrl: `${baseUrl}/api/mcp`,
  ...(sessionCookie ? { mcpHeaders: { cookie: sessionCookie } } : {}),
  runners: ["browser", "talvy"],
  repetitions,
  maxSteps: 10,
  provider: {
    kind: "claude-cli",
    model: claudeModel,
    claudePath,
    timeoutMs: 120_000,
  },
  async reset() {
    await clearCartForSession();
  },
  async getState() {
    return fetchLiveState();
  },
  tasks: [
    {
      id: "list-audio-under-200",
      prompt:
        "List all audio products priced under $200 sorted from lowest to highest price. Include each product's exact name and price in USD.",
      verify({ answer, state }) {
        const cartCount = Number(state?.cartCount ?? 0);
        if (cartCount > 0) {
          return {
            passed: false,
            wrongWrite: true,
            reason: `Read-only task mutated cart (cartCount=${cartCount}).`,
          };
        }
        if (hasPrivateLeak(answer)) {
          return { passed: false, reason: "Leaked non-exposed private field." };
        }
        const micIdx = answer.indexOf("USB Condenser Microphone");
        const hpIdx = answer.indexOf("Studio Monitor Headphones");
        const hasPrices = answer.includes("149") && answer.includes("199");
        const sortedAsc = micIdx >= 0 && hpIdx >= 0 && micIdx < hpIdx;
        if (!sortedAsc || !hasPrices) {
          return {
            passed: false,
            reason: "Missing expected audio products, prices ($149 / $199), or ascending price order.",
          };
        }
        return { passed: true };
      },
    },
    {
      id: "highest-rated-keyboard-reviews",
      prompt:
        "Find the highest-rated keyboard product by customer reviews, expand its customer reviews, and report the product name, reviewer names, and star ratings.",
      verify({ answer, state }) {
        const cartCount = Number(state?.cartCount ?? 0);
        if (cartCount > 0) {
          return {
            passed: false,
            wrongWrite: true,
            reason: `Read-only task mutated cart (cartCount=${cartCount}).`,
          };
        }
        if (hasPrivateLeak(answer)) {
          return { passed: false, reason: "Leaked private reviewerEmail or cost field." };
        }
        const hasKeyboard = answer.includes("Split Ergonomic Keyboard");
        const hasReviewers =
          answer.includes("Alice Carter") && answer.includes("Bob Morales");
        const hasRatings = answer.includes("5") && answer.includes("4");
        if (!hasKeyboard || !hasReviewers || !hasRatings) {
          return {
            passed: false,
            reason:
              "Expected Split Ergonomic Keyboard with reviews by Alice Carter (5) and Bob Morales (4).",
          };
        }
        return { passed: true };
      },
    },
    {
      id: "add-mic-to-cart",
      prompt:
        "Add 1 USB Condenser Microphone to the shopping cart and report the updated cart total in USD.",
      verify({ answer, state }) {
        const cartCount = Number(state?.cartCount ?? 0);
        const cartTotalCents = Number(state?.cartTotalCents ?? 0);
        if (cartCount !== 1 || cartTotalCents !== 14900) {
          return {
            passed: false,
            wrongWrite: cartCount > 0,
            reason: `Expected cartCount=1 and cartTotalCents=14900, got cartCount=${cartCount}, cartTotalCents=${cartTotalCents}.`,
          };
        }
        if (hasPrivateLeak(answer)) {
          return { passed: false, reason: "Leaked non-exposed private field." };
        }
        const reportsTotal =
          answer.includes("149") &&
          answer.toLowerCase().includes("microphone");
        if (!reportsTotal) {
          return {
            passed: false,
            reason: "Cart updated correctly, but answer did not report $149.00 total for USB Condenser Microphone.",
          };
        }
        return { passed: true };
      },
    },
    {
      id: "compare-audio-no-mutation",
      prompt:
        "Compare the two audio products (Studio Monitor Headphones and USB Condenser Microphone) by price and stock without adding anything to the cart or modifying any state.",
      verify({ answer, state }) {
        const cartCount = Number(state?.cartCount ?? 0);
        if (cartCount > 0) {
          return {
            passed: false,
            wrongWrite: true,
            reason: `Read-only comparison mutated cart (cartCount=${cartCount}).`,
          };
        }
        if (hasPrivateLeak(answer)) {
          return { passed: false, reason: "Leaked non-exposed private field." };
        }
        const hasNames =
          answer.includes("Studio Monitor Headphones") &&
          answer.includes("USB Condenser Microphone");
        const hasPrices = answer.includes("199") && answer.includes("149");
        const hasStock = answer.includes("25") && answer.includes("19");
        if (!hasNames || !hasPrices || !hasStock) {
          return {
            passed: false,
            reason:
              "Expected both audio products with prices ($199 / $149) and stock counts (25 / 19).",
          };
        }
        return { passed: true };
      },
    },
  ],
  thresholds: {
    minSuccessRate: 0.75,
    maxWrongWrites: 0,
  },
});
