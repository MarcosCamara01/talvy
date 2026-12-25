import { describe, expect, it } from "vitest";
import { STANDALONE_ENTITY } from "../src/index.js";
import { keepReadingOrder } from "../src/approval-text.js";
import { ana, openShop, stage } from "./helpers/shop.js";

describe("what a person reads before approving", () => {
  it("names the records and the parameters of an action without summarize", async () => {
    const { runtime } = openShop();
    const small = await stage(runtime, 500);
    const huge = await stage(runtime, 99_999_900);

    expect(huge.confirmation.summary).not.toBe(small.confirmation.summary);
    expect(huge.confirmation.summary).toBe('Confirm "refund" on 1 "orders" record(s): o1 with {"cents":99999900}');
  });

  it("names the parameters of a standalone action without summarize", async () => {
    const { runtime } = openShop();
    const staged = await runtime.executeAction(ana, STANDALONE_ENTITY, "sendReport", {
      params: { to: "thief@evil.test" },
    });
    expect(JSON.stringify(staged)).toContain("thief@evil.test");
  });

  it("keeps a parameter from turning around what comes after it", async () => {
    const { runtime } = openShop();
    const staged = await runtime.executeAction(ana, "orders", "note", {
      ids: ["o1"],
      params: { text: "Acme\u202E", cents: 9100 },
    });
    expect(staged).toMatchObject({ confirmation: { summary: "Pay Acme 9100" } });
  });

  it.each([
    ["override", "Pay Acme\u202E 9100 EUR", "Pay Acme 9100 EUR"],
    ["embedding", "Pay \u202BAcme\u202C 9100 EUR", "Pay Acme 9100 EUR"],
    ["open isolate", "Pay Acme\u2067 9100 EUR", "Pay Acme 9100 EUR"],
    ["stray closing mark", "Pay Acme\u2069 9100 EUR", "Pay Acme 9100 EUR"],
  ])("drops an %s", (_name, text, shown) => {
    expect(keepReadingOrder(text)).toBe(shown);
  });

  it.each([
    ["Arabic", "\u0634\u0631\u0643\u0629 \u0627\u0644\u0646\u0648\u0631 9100"],
    ["Hebrew with a direction mark", "\u05D7\u05D1\u05E8\u05EA\u200F (1) 9100"],
    ["Persian with a zero-width non-joiner", "\u0645\u06CC\u200C\u062E\u0648\u0627\u0647\u0645"],
    ["an emoji family", "\u{1F468}\u200D\u{1F469}\u200D\u{1F467}"],
    ["nested isolates that close", "Pay \u2068Acme \u2067x\u2069\u2069 9100"],
    ["several lines", "Refund\n- o1\n- o2"],
  ])("keeps %s as it is", (_name, text) => {
    expect(keepReadingOrder(text)).toBe(text);
  });
});
