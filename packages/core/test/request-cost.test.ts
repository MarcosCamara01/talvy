import { describe, expect, it } from "vitest";
import { createTalvyFetchHandler } from "../src/http.js";
import { ana, openShop } from "./helpers/shop.js";

const handler = createTalvyFetchHandler({ runtime: openShop().runtime, getContext: () => ana });
const send = (route: string, body: BodyInit, init: RequestInit = {}) =>
  handler(
    new Request(`https://shop.test/api/talvy/${route}`, {
      method: "POST",
      body,
      ...init,
      headers: { "content-type": "application/json", ...init.headers },
    }),
  );

describe("one expensive request", () => {
  it.each([
    ["action", `"action":"refund","ids"`],
    ["expand", `"relations":["lines"],"ids"`],
    ["expand", `"ids":["o1"],"relations"`],
  ])("to /%s with a list of bad values is refused without describing each one", async (route, start) => {
    const list = Array(300_000).fill("[]").join(",");
    const before = process.memoryUsage().heapUsed;
    const response = await send(route, `{"entity":"orders",${start}:[${list}]}`);
    expect(response.status).toBe(400);
    expect((process.memoryUsage().heapUsed - before) / 1024 ** 2).toBeLessThan(150);
  });

  it("is refused past 1 MiB, before it is parsed", async () => {
    const response = await send("query", JSON.stringify({ entity: "orders", params: { customer: "x".repeat(1024 ** 2) } }));
    expect(response.status).toBe(413);
    expect(await response.json()).toMatchObject({ error: { hint: expect.stringContaining("maxBodyBytes") } });
  });

  it("stops reading a stream without a length at the limit", async () => {
    let sent = 0;
    const endless = new ReadableStream<Uint8Array>({
      pull(controller) {
        sent += 1;
        controller.enqueue(new Uint8Array(64 * 1024).fill(32));
      },
    });
    const init: RequestInit & { duplex: "half" } = { duplex: "half" };
    expect((await send("query", endless, init)).status).toBe(413);
    expect(sent).toBeLessThan(25);
  });

  it("may be larger when the app says so", async () => {
    const roomy = createTalvyFetchHandler({
      runtime: openShop().runtime,
      getContext: () => ana,
      maxBodyBytes: 3 * 1024 ** 2,
    });
    const body = JSON.stringify({ entity: "orders", params: {} }) + " ".repeat(2 * 1024 ** 2);
    expect(
      (
        await roomy(
          new Request("https://shop.test/api/talvy/query", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body,
          }),
        )
      ).status,
    ).toBe(200);
  });

  it("keeps text whose characters are split between two chunks", async () => {
    const bytes = new TextEncoder().encode(JSON.stringify({ entity: "orders", params: { customer: "\u00f1" } }));
    const split = bytes.indexOf(0xc3) + 1;
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(bytes.slice(0, split));
        controller.enqueue(bytes.slice(split));
        controller.close();
      },
    });
    const init: RequestInit & { duplex: "half" } = { duplex: "half" };
    expect(await (await send("query", body, init)).json()).toMatchObject({ card: { query: { customer: "\u00f1" } } });
  });
});
