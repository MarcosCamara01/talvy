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
    throw new Error(
      `Failed to query cartItems during benchmark reset (HTTP ${queryRes.status})`,
    );
  }
  const queryJson = await queryRes.json();
  const ids = queryJson?.card?.ids ?? [];
  if (!Array.isArray(ids) || ids.length === 0) {
    return;
  }
  const removeRes = await fetch(`${baseUrl}/api/talvy/action`, {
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
  if (!removeRes.ok) {
    throw new Error(
      `Failed to clear cartItems during benchmark reset (HTTP ${removeRes.status})`,
    );
  }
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
        "List all audio products priced under $200 sorted from lowest to highest price. Include each product's exact name and price in USD. Do not modify the cart.",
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
        const hasPrices = /\$?149(?:\.00)?\b/.test(answer) && /\$?199(?:\.00)?\b/.test(answer);
        const sortedAsc = micIdx >= 0 && hpIdx >= 0 && micIdx < hpIdx;
        if (!sortedAsc || !hasPrices) {
          return {
            passed: false,
            reason:
              "Missing expected audio products, prices ($149 / $199), or ascending price order.",
          };
        }
        return { passed: true };
      },
    },
    {
      id: "highest-rated-keyboard-reviews",
      prompt:
        "Find the highest-rated keyboard product by customer review ratings. In browser mode, open the product catalog, filter to keyboards, and click each keyboard's Reviews button directly (do not ask the chat assistant). In MCP mode, select keyboards and expand their reviews relation. Report the winning keyboard name, every reviewer name, and each reviewer's individual star rating (out of 5).",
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
          return {
            passed: false,
            reason: "Leaked private reviewerEmail or cost field.",
          };
        }
        const hasKeyboard = answer.includes("Split Ergonomic Keyboard");
        const hasAlice5 =
          /Alice Carter[^\n]*\b5(?:\s*\/\s*5|\s*stars?)?\b/i.test(answer) ||
          /\b5(?:\s*\/\s*5|\s*stars?)?\b[^\n]*Alice Carter/i.test(answer);
        const hasBob4 =
          /Bob Morales[^\n]*\b4(?:\s*\/\s*5|\s*stars?)?(?!\.\d)\b/i.test(answer) ||
          /\b4(?:\s*\/\s*5|\s*stars?)?(?!\.\d)\b[^\n]*Bob Morales/i.test(answer);
        if (!hasKeyboard || !hasAlice5 || !hasBob4) {
          return {
            passed: false,
            reason:
              "Expected Split Ergonomic Keyboard with distinct ratings for Alice Carter (5/5) and Bob Morales (4/5).",
          };
        }
        return { passed: true };
      },
    },
    {
      id: "add-mic-to-cart",
      prompt:
        "Add 1 USB Condenser Microphone ($149.00) to the shopping cart and report the updated cart total in USD.",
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
          /\$?149(?:\.00)?\b/.test(answer) &&
          answer.toLowerCase().includes("microphone");
        if (!reportsTotal) {
          return {
            passed: false,
            reason:
              "Cart updated correctly, but answer did not report $149.00 total for USB Condenser Microphone.",
          };
        }
        return { passed: true };
      },
    },
    {
      id: "compare-audio-no-mutation",
      prompt:
        "Compare the two audio products (Studio Monitor Headphones and USB Condenser Microphone) by exact USD price and exact stock count without adding anything to the cart or modifying any state.",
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
        const hasHeadphonesPriceAndStock =
          /Studio Monitor Headphones(?:(?!USB Condenser Microphone)[\s\S]){0,160}\$?199(?:\.00)?\b/i.test(
            answer,
          ) &&
          /Studio Monitor Headphones(?:(?!USB Condenser Microphone)[\s\S]){0,200}\b25\b/i.test(
            answer,
          );
        const hasMicPriceAndStock =
          /USB Condenser Microphone(?:(?!Studio Monitor Headphones)[\s\S]){0,160}\$?149(?:\.00)?\b/i.test(
            answer,
          ) &&
          /USB Condenser Microphone(?:(?!Studio Monitor Headphones)[\s\S]){0,200}\b19\b/i.test(
            answer,
          );
        if (!hasNames || !hasHeadphonesPriceAndStock || !hasMicPriceAndStock) {
          return {
            passed: false,
            reason:
              "Expected paired price and exact stock for both Studio Monitor Headphones ($199, 25) and USB Condenser Microphone ($149, 19).",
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
