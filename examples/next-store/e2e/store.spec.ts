import { expect, test } from "@playwright/test";

const FORBIDDEN_PRIVATE_TOKENS = [
  "wholesaleCostCents",
  "internalCostMargin",
  "contactEmail",
  "wholesale@nordic-acoustics.internal",
  "procurement@alpine-keyboards.internal",
  "supply@craftdesk-studio.internal",
  "partner@signalworks-labs.internal",
];

function assertNoPrivateLeak(payload: string, source: string): void {
  for (const token of FORBIDDEN_PRIVATE_TOKENS) {
    expect(
      payload,
      `Private non-exposed token "${token}" leaked via ${source}`,
    ).not.toContain(token);
  }
}

test.describe("Talvy Store E2E", () => {
  test("zero-inference card actions, UI-to-agent sync, human-confirmed checkout, Web Component parity, and security boundaries", async ({
    page,
    request,
    baseURL,
  }) => {
    const networkPayloads: Array<{ readonly url: string; readonly body: string }> =
      [];
    const pendingPayloadReads: Promise<void>[] = [];

    page.on("response", (response) => {
      const url = response.url();
      if (url.includes("/api/talvy") || url.includes("/api/chat") || url.includes("/api/mcp")) {
        pendingPayloadReads.push(
          response
            .text()
            .then((text) => {
              networkPayloads.push({ url, body: text });
            })
            .catch(() => {
              // Ignore unreadable body streams on aborted responses.
            }),
        );
      }
    });

    await page.goto("/");
    await expect(page.getByTestId("session-status")).toContainText("Signed in as");

    await expect(page.getByTestId("telemetry-llm")).toHaveText("0");
    await expect(page.getByTestId("telemetry-zero")).toHaveText("0");

    await page.getByTestId("quick-prompt-browse").click();
    const productCard = page.getByTestId("product-grid-card").first();
    await expect(productCard).toBeVisible();
    await expect(productCard.getByTestId("products-count")).toHaveText("8 products");
    await expect(page.getByTestId("telemetry-llm")).toHaveText("1");
    await expect(page.getByTestId("telemetry-zero")).toHaveText("0");

    await productCard.getByTestId("products-category-select").selectOption("keyboards");
    await expect(productCard.getByTestId("products-count")).toHaveText("2 products");
    await expect(page.getByTestId("telemetry-llm")).toHaveText("1");
    await expect(page.getByTestId("telemetry-zero")).toHaveText("1");

    await productCard.getByTestId("products-sort-select").selectOption("priceCents:desc");
    await expect(page.getByTestId("telemetry-llm")).toHaveText("1");
    await expect(page.getByTestId("telemetry-zero")).toHaveText("2");

    const favoriteBtn = productCard.getByTestId("favorite-btn-1");
    await favoriteBtn.click();
    await expect(favoriteBtn).toHaveText("Favorited");
    await expect(page.getByTestId("telemetry-llm")).toHaveText("1");
    await expect(page.getByTestId("telemetry-zero")).toHaveText("3");

    await productCard.getByTestId("add-to-cart-btn-1").click();
    await expect(page.getByTestId("live-cart-count")).toHaveText("1");
    await productCard.getByTestId("add-to-cart-btn-5").click();
    await expect(page.getByTestId("live-cart-count")).toHaveText("2");
    await expect(page.getByTestId("telemetry-llm")).toHaveText("1");
    const zeroCountAfterCardClicks = Number(
      await page.getByTestId("telemetry-zero").textContent(),
    );
    expect(zeroCountAfterCardClicks).toBeGreaterThanOrEqual(5);

    await page.getByTestId("quick-prompt-cart").click();
    await expect(page.getByTestId("telemetry-llm")).toHaveText("2");
    const cartCard = page.getByTestId("cart-card").last();
    await expect(cartCard).toBeVisible();
    await expect(cartCard).toContainText("Split Ergonomic Keyboard");
    await expect(cartCard).toContainText("Low-Profile Tactile Keyboard");

    const assistantMessages = page.getByTestId("chat-message-assistant");
    await expect(assistantMessages.last()).toContainText("Split Ergonomic Keyboard");
    await expect(assistantMessages.last()).toContainText("Low-Profile Tactile Keyboard");

    await page.getByTestId("quick-prompt-checkout").click();
    await expect(page.getByTestId("telemetry-llm")).toHaveText("3");
    await expect(page.getByTestId("live-order-count")).toHaveText("0");

    const confirmationBanner = page.getByTestId("confirmation-banner").last();
    await expect(confirmationBanner).toBeVisible();
    const confirmationId = (
      (await confirmationBanner.getByTestId("confirmation-id").textContent()) ?? ""
    ).trim();
    expect(confirmationId.length).toBeGreaterThan(5);

    const unauthStateRes = await request.get(`${baseURL}/api/talvy/state`);
    expect(unauthStateRes.status()).toBe(401);

    const unauthMcpRes = await request.post(`${baseURL}/api/mcp`, {
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      data: { jsonrpc: "2.0", id: 1, method: "tools/list", params: {} },
    });
    expect(unauthMcpRes.status()).toBe(401);

    const sessionBadgeText = (await page.getByTestId("session-status").textContent()) ?? "";
    const currentUserId = sessionBadgeText.replace("Signed in as", "").trim();
    expect(currentUserId.length).toBeGreaterThan(0);

    const sameUserOtherSessionRes = await request.post(`${baseURL}/api/session`, {
      data: { userId: currentUserId },
    });
    expect(sameUserOtherSessionRes.status()).toBe(200);
    const sameUserOtherCookie = sameUserOtherSessionRes.headers()["set-cookie"] ?? "";
    expect(sameUserOtherCookie).toContain("talvy_session=");

    const sameUserCrossSessionConfirmRes = await request.post(
      `${baseURL}/api/talvy/confirm`,
      {
        headers: {
          cookie: sameUserOtherCookie.split(";")[0] ?? "",
          "content-type": "application/json",
        },
        data: { confirmationId },
      },
    );
    expect([403, 404]).toContain(sameUserCrossSessionConfirmRes.status());

    const bobSessionRes = await request.post(`${baseURL}/api/session`, {
      data: { userId: "buyer_bob" },
    });
    expect(bobSessionRes.status()).toBe(200);
    const bobCookie = bobSessionRes.headers()["set-cookie"] ?? "";
    expect(bobCookie).toContain("talvy_session=");

    const crossSessionConfirmRes = await request.post(`${baseURL}/api/talvy/confirm`, {
      headers: {
        cookie: bobCookie.split(";")[0] ?? "",
        "content-type": "application/json",
      },
      data: { confirmationId },
    });
    expect([403, 404]).toContain(crossSessionConfirmRes.status());

    await expect(page.getByTestId("live-order-count")).toHaveText("0");

    await page.getByTestId("confirm-order-btn").last().click();
    await expect(page.getByTestId("order-receipt").last()).toBeVisible();
    await expect(page.getByTestId("live-order-count")).toHaveText("1");
    await expect(page.getByTestId("live-cart-count")).toHaveText("0");
    await expect(page.getByTestId("telemetry-llm")).toHaveText("3");

    const replayRes = await page.request.post(`${baseURL}/api/talvy/confirm`, {
      data: { confirmationId },
    });
    expect(replayRes.status()).toBe(409);
    const replayJson: unknown = await replayRes.json();
    expect(JSON.stringify(replayJson)).toContain("CONFIRMATION_CONSUMED");

    const llmBeforeWebComponent = await page.getByTestId("telemetry-llm").textContent();
    const zeroBeforeWebComponent = Number(
      await page.getByTestId("telemetry-zero").textContent(),
    );

    await page.getByTestId("tab-web-component").click();
    await expect(page.getByTestId("vanilla-card-demo")).toBeVisible();
    await expect(page.getByTestId("vanilla-products-count")).toHaveText("8 items");

    await page.getByTestId("vanilla-filter-audio").click();
    await expect(page.getByTestId("vanilla-products-count")).toHaveText("2 items");
    await expect(page.getByTestId("vanilla-products-view")).toContainText(
      "Studio Monitor Headphones",
    );
    await expect(page.getByTestId("telemetry-llm")).toHaveText(
      llmBeforeWebComponent ?? "3",
    );
    const zeroAfterWebComponent = Number(
      await page.getByTestId("telemetry-zero").textContent(),
    );
    expect(zeroAfterWebComponent).toBeGreaterThan(zeroBeforeWebComponent);

    const mcpToolsRes = await page.request.post(`${baseURL}/api/mcp`, {
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      data: {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: {
          name: "products_select",
          arguments: { category: "audio" },
        },
      },
    });
    expect(mcpToolsRes.status()).toBe(200);
    const mcpBody = await mcpToolsRes.text();
    expect(mcpBody).toContain("Studio Monitor Headphones");
    expect(mcpBody).toContain("ui://talvy/entity/products");
    assertNoPrivateLeak(mcpBody, "/api/mcp");

    await Promise.all(pendingPayloadReads);
    expect(networkPayloads.length).toBeGreaterThan(0);
    const domText = (await page.locator("body").textContent()) ?? "";
    assertNoPrivateLeak(domText, "DOM");
    for (const captured of networkPayloads) {
      assertNoPrivateLeak(captured.body, captured.url);
    }
  });
});
