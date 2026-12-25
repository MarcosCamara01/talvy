import { describe, expect, it } from "vitest";
import { createTalvyFetchHandler } from "../src/http.js";
import { ana, openShop, post } from "./helpers/shop.js";

describe("authorizeRead", () => {
  it.each(["runtime", "http"])("also covers the rows that a staged action returns over %s", async (channel) => {
    const { runtime } = openShop({ authorizeRead: (ctx) => ctx.roles.includes("admin") });
    await expect(runtime.query(ana, "orders")).rejects.toMatchObject({ code: "FORBIDDEN" });

    const input = { ids: ["o1"], params: { cents: 5 } };
    const text =
      channel === "http"
        ? await (
            await createTalvyFetchHandler({ runtime, getContext: () => ana })(
              post("action", { entity: "orders", action: "refund", ...input }),
            )
          ).text()
        : JSON.stringify(await runtime.executeAction(ana, "orders", "refund", input).catch(() => null));

    expect(text).not.toContain("private diagnosis");
  });
});
