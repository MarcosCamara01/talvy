import { describe, expect, it } from "vitest";
import { z } from "zod";
import { createMemorySessionStore, createSourceEntity, createTalvyRuntime, type TalvyContext } from "../src/index.js";
import { clipText } from "../src/clip-text.js";

const ana: TalvyContext = { tenantId: "acme", userId: "ana", sessionId: "s1", roles: [] };

// The cut of the budget falls after 119 characters.
const note = `${"a".repeat(118)}\u{1F600}${"b".repeat(2_000)}`;

/** A lone surrogate is escaped in JSON, and a whole emoji is not. */
const LONE_SURROGATE_PATTERN = /\\ud[89a-f]/i;

describe("a text that is cut to fit", () => {
  it("keeps or drops an emoji whole in the answer of a tool", async () => {
    const orders = createSourceEntity({
      name: "orders",
      schema: z.object({ id: z.number().int(), note: z.string() }),
      expose: ["id", "note"],
      source: { list: async () => [{ id: 1, note }] },
    });
    const runtime = createTalvyRuntime({
      entities: [orders],
      optimization: { maxResponseTokens: 120 },
      store: createMemorySessionStore(),
    });

    const answer = JSON.stringify(await runtime.callTool(ana, "talvy_query", { entity: "orders" }));
    expect(answer).toContain("a…");
    expect(answer.split("_talvyCard")[0]).not.toMatch(LONE_SURROGATE_PATTERN);
  });

  it("keeps or drops an emoji whole at any length", () => {
    for (let maxChars = 0; maxChars <= 9; maxChars += 1) {
      const clipped = clipText("ab\u{1F600}cd\u{1F600}", maxChars);
      expect(JSON.stringify(clipped)).not.toMatch(LONE_SURROGATE_PATTERN);
      expect(clipped.length).toBeLessThanOrEqual(maxChars);
    }
  });
});
