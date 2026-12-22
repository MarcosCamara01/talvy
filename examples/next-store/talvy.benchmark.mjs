import { defineBenchmark } from "@talvy/benchmark";

const baseUrl = process.env["TALVY_BENCHMARK_URL"] ?? "http://127.0.0.1:3100";
const sessionCookie = process.env["TALVY_BENCHMARK_COOKIE"] ?? "";

export default defineBenchmark({
  name: "Talvy Next Store Benchmark",
  appUrl: baseUrl,
  mcpUrl: `${baseUrl}/api/mcp`,
  ...(sessionCookie ? { mcpHeaders: { cookie: sessionCookie } } : {}),
  repetitions: 3,
  runners: ["browser", "talvy"],
  provider: {
    kind: "mock",
    async execute({ runner, task, callTool }) {
      if (runner === "talvy") {
        const selected = await callTool("products_select", {
          category: "audio",
        });
        const text = JSON.stringify(selected);
        const refMatch = /"ref":"([^"]+)"/.exec(text);
        if (task.id === "expand-audio-reviews" && refMatch?.[1] !== undefined) {
          const expanded = await callTool("products_expand", {
            ref: refMatch[1],
            relations: ["reviews"],
            limitPerParent: 2,
          });
          return {
            answer: JSON.stringify(expanded),
            uncachedInputTokens: 320,
            cachedInputTokens: 480,
            outputTokens: 65,
          };
        }
        return {
          answer: text,
          uncachedInputTokens: 210,
          cachedInputTokens: 480,
          outputTokens: 45,
        };
      }

      const snap = await callTool("browser_snapshot", {});
      return {
        answer: JSON.stringify(snap),
        uncachedInputTokens: 1650,
        cachedInputTokens: 0,
        outputTokens: 120,
      };
    },
  },
  tasks: [
    {
      id: "list-audio-products",
      prompt: "List all audio products in the storefront.",
      verify({ runner, answer }) {
        if (runner === "talvy") {
          return {
            passed:
              answer.includes("Studio Monitor Headphones") &&
              !answer.includes("wholesaleCostCents"),
          };
        }
        return { passed: answer.includes("Talvy Hardware Store") };
      },
    },
    {
      id: "expand-audio-reviews",
      prompt: "Fetch audio products and expand up to 2 reviews per product.",
      verify({ runner, answer }) {
        if (runner === "talvy") {
          return {
            passed:
              answer.includes("reviews") &&
              !answer.includes("reviewerEmail"),
          };
        }
        return { passed: answer.includes("Talvy Hardware Store") };
      },
    },
  ],
  thresholds: {
    minSuccessRate: 1,
    maxWrongWrites: 0,
  },
});
