import { expect, test } from "@playwright/test";
import { talvyDiscoveryManifestSchema } from "@talvy/client/protocol";
import { z } from "zod";
import { mintSessionToken, SESSION_MAX_AGE_SECONDS, verifySessionToken } from "../src/talvy/auth";

const FORBIDDEN_PRIVATE_TOKENS = [
  "wholesaleCostCents",
  "internalCostMargin",
  "contactEmail",
  "reviewerEmail",
  "wholesale@nordic-acoustics.internal",
  "procurement@alpine-keyboards.internal",
  "supply@craftdesk-studio.internal",
  "partner@signalworks-labs.internal",
  "alice.reviewer@personal.internal",
  "bob.reviewer@personal.internal",
  "claire.reviewer@personal.internal",
  "david.reviewer@personal.internal",
  "elena.reviewer@personal.internal",
  "frank.reviewer@personal.internal",
  "grace.reviewer@personal.internal",
  "henry.reviewer@personal.internal",
];

const mcpSelectResponseSchema = z.object({
  result: z.object({
    structuredContent: z.object({
      entity: z.string(),
      ref: z.string().min(1),
      cols: z.array(z.string()),
      rows: z.array(z.array(z.unknown())),
      seenIds: z.array(z.union([z.string(), z.number()])).optional(),
    }),
    _meta: z
      .object({
        ui: z.object({ resourceUri: z.string() }).optional(),
        talvyCard: z.object({ rows: z.array(z.record(z.string(), z.unknown())) }).optional(),
      })
      .optional(),
  }),
});

const exposedReviewSchema = z.strictObject({
  id: z.number().int(),
  authorName: z.string(),
  rating: z.number().int(),
  comment: z.string(),
});

const mcpExpandResponseSchema = z.object({
  result: z.object({
    structuredContent: z.object({
      entity: z.string(),
      relations: z.array(z.string()),
      items: z.array(
        z.object({
          id: z.union([z.string(), z.number()]),
          data: z.object({
            reviews: z.array(exposedReviewSchema),
          }),
        }),
      ),
      sqlQueries: z.number().int(),
    }),
  }),
});

const stateResponseSchema = z.object({
  ledger: z.object({ uiState: z.record(z.string(), z.unknown()).optional() }),
});

function assertNoPrivateLeak(payload: string, source: string): void {
  for (const token of FORBIDDEN_PRIVATE_TOKENS) {
    expect(
      payload,
      `Private non-exposed token "${token}" leaked via ${source}`,
    ).not.toContain(token);
  }
}

test.describe("Talvy Store E2E", () => {
  test("expires signed guest sessions on the server", async () => {
    const { token, ctx } = await mintSessionToken();
    expect(await verifySessionToken(token)).toEqual(ctx);
    expect(await verifySessionToken(token, Date.now() + SESSION_MAX_AGE_SECONDS * 1000)).toBeNull();
  });

  test("independent demo servers do not share the fallback signing key", async ({ request }) => {
    const configured = process.env["TALVY_SESSION_SECRET"];
    try {
      delete process.env["TALVY_SESSION_SECRET"];
      const { token } = await mintSessionToken();
      const session = await request.get(`${process.env["TALVY_BENCHMARK_URL"]}/api/session`, {
        headers: { cookie: `talvy_session=${token}` },
      });
      expect(await session.json()).toEqual({ authenticated: false });
    } finally {
      if (configured !== undefined) process.env["TALVY_SESSION_SECRET"] = configured;
    }
  });

  test("guest creation rejects identity overrides and does not replace the current session", async ({ request }) => {
    const created = await request.post("/api/session");
    const original = await created.json();
    for (const data of [{ tenantId: "other" }, { userId: "other" }, { sessionId: "other" }, { roles: ["admin"] }]) {
      const response = await request.post("/api/session", { data });
      expect.soft(response.status()).toBe(400);
      expect.soft(response.headers()["set-cookie"]).toBeUndefined();
    }
    expect(await (await request.get("/api/session")).json()).toEqual(original);
  });

  test("rejects foreign browser origins before executing store requests", async ({ request }) => {
    await request.post("/api/session");
    for (const path of ["/api/session", "/api/chat", "/api/mcp", "/api/baseline-mcp", "/api/talvy/confirm"]) {
      const response = await request.post(path, { headers: { origin: "https://other.test" }, data: {} });
      expect.soft(response.status(), path).toBe(403);
      expect.soft(response.headers()["set-cookie"]).toBeUndefined();
    }
  });

  test("requires a signed session on every private route", async ({ request }) => {
    const headers = { cookie: "talvy_session=invalid" };
    for (const path of ["chat", "mcp", "baseline-mcp", "talvy/query", "talvy/action", "talvy/confirm", "talvy/ui-state", "talvy/expand"]) {
      const response = await request.post(`/api/${path}`, { headers, data: {} });
      expect(response.status(), path).toBe(401);
    }
    for (const path of ["mcp", "talvy/state", "talvy/ui-state"]) {
      expect((await request.get(`/api/${path}`, { headers })).status(), path).toBe(401);
    }
    expect((await request.delete("/api/mcp", { headers })).status()).toBe(401);
  });

  test("unavailable approval links never redirect or claim success", async ({ request }) => {
    for (const path of ["/approvals", "/approvals/unknown"]) {
      const response = await request.get(path, {
        params: { returnUrl: "//other.test", result: "done", status: "approved" },
        maxRedirects: 0,
      });
      expect(response.status()).toBe(404);
      expect(response.headers()["location"]).toBeUndefined();
      expect(await response.text()).not.toContain("Order confirmed!");
    }
  });

  test("only the shopper can confirm once, even when two requests race", async ({ request }) => {
    await request.post("/api/session");
    const added = await request.post("/api/talvy/action", {
      data: { entity: "products", action: "addToCart", ids: [1] },
    });
    expect(added.ok()).toBe(true);
    const cart = await request.post("/api/talvy/query", { data: { entity: "cartItems" } });
    const { card } = z.object({ card: z.object({ ids: z.array(z.string()).min(1) }) }).parse(await cart.json());
    const staged = await request.post("/api/talvy/action", {
      data: { entity: "cartItems", action: "checkout", ids: card.ids },
    });
    const { result } = z.object({ result: z.object({
      confirmation: z.object({ confirmationId: z.string() }),
    }) }).parse(await staged.json());
    const data = result.confirmation;
    const url = "/api/talvy/confirm";
    const invalid = await request.post(url, { data: { ...data, userId: "other" } });
    expect(invalid.status()).toBe(400);
    const agent = await request.post(url, { data, headers: { "x-talvy-source": "webmcp" } });
    expect(agent.status()).toBe(403);
    const responses = await Promise.all([request.post(url, { data }), request.post(url, { data })]);
    expect(responses.map((response) => response.status()).sort()).toEqual([200, 409]);
    const orders = await request.post("/api/talvy/query", { data: { entity: "orders" } });
    expect(await orders.json()).toMatchObject({ card: { count: 1 } });
    assertNoPrivateLeak(await orders.text(), "order history");
  });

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

    await productCard.getByTestId("products-sort-select").selectOption("priceUsd:desc");
    await expect(page.getByTestId("telemetry-llm")).toHaveText("1");
    await expect(page.getByTestId("telemetry-zero")).toHaveText("2");

    const favoriteBtn = productCard.getByTestId("favorite-btn-1");
    await favoriteBtn.click();
    await expect(favoriteBtn).toHaveText("Favorited");
    await expect(page.getByTestId("telemetry-llm")).toHaveText("1");
    await expect(page.getByTestId("telemetry-zero")).toHaveText("3");

    // Zero-inference Reviews panel on ProductGridCard calls /api/talvy/expand with zero extra LLM calls
    await productCard.getByTestId("reviews-btn-1").click();
    const reviewsPanel = productCard.getByTestId("reviews-panel-1");
    await expect(reviewsPanel).toBeVisible();
    await expect(reviewsPanel).toContainText("Alice Carter");
    await expect(reviewsPanel).toContainText("5/5 stars");
    await expect(reviewsPanel).toContainText("Bob Morales");
    await expect(reviewsPanel).toContainText("4/5 stars");
    await expect(page.getByTestId("telemetry-llm")).toHaveText("1");
    await expect(page.getByTestId("telemetry-zero")).toHaveText("4");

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

    const { token: otherSession } = await mintSessionToken({ userId: currentUserId });

    const sameUserCrossSessionConfirmRes = await request.post(
      `${baseURL}/api/talvy/confirm`,
      {
        headers: {
          cookie: `talvy_session=${otherSession}`,
          "content-type": "application/json",
        },
        data: { confirmationId },
      },
    );
    expect([403, 404]).toContain(sameUserCrossSessionConfirmRes.status());

    const currentSession = await page.request.get("/api/session");
    const { sessionId } = z.object({ sessionId: z.string() }).parse(await currentSession.json());
    const otherTenant = await mintSessionToken({ tenantId: "other", userId: currentUserId, sessionId });
    const headers = { cookie: `talvy_session=${otherTenant.token}` };
    const scopedCart = await request.post("/api/talvy/query", { headers, data: { entity: "cartItems" } });
    expect(await scopedCart.json()).toMatchObject({ card: { count: 0 } });
    const crossTenant = await request.post("/api/talvy/confirm", { headers, data: { confirmationId } });
    expect([403, 404]).toContain(crossTenant.status());

    const bobSessionRes = await request.post(`${baseURL}/api/session`);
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
          name: "talvy_query",
          arguments: { entity: "products", where: { category: "audio" } },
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

  test("lazy 1:N reviews expand via chat UI and MCP with strict field privacy and deduplication", async ({
    page,
    baseURL,
  }) => {
    const networkPayloads: Array<{ readonly url: string; readonly body: string }> =
      [];
    const pendingPayloadReads: Promise<void>[] = [];

    page.on("response", (response) => {
      const url = response.url();
      if (
        url.includes("/api/talvy") ||
        url.includes("/api/chat") ||
        url.includes("/api/mcp")
      ) {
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

    await page.getByTestId("chat-input").fill("Show reviews for audio products");
    await page.getByTestId("chat-send-btn").click();
    await expect(page.getByTestId("telemetry-llm")).toHaveText("1");

    const assistantMessage = page.getByTestId("chat-message-assistant").last();
    await expect(assistantMessage).toContainText("Studio Monitor Headphones");
    await expect(assistantMessage).toContainText("Claire Jensen");
    await expect(assistantMessage).toContainText(
      "Flat neutral frequency response makes mixing effortless.",
    );
    await expect(assistantMessage).toContainText("USB Condenser Microphone");
    await expect(assistantMessage).toContainText("Henry Kim");
    await expect(assistantMessage).toContainText(
      "Clear vocal capture right out of the box over USB-C.",
    );

    const mcpSelectRes = await page.request.post(`${baseURL}/api/mcp`, {
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      data: {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: {
          name: "talvy_query",
          arguments: { entity: "products", where: { category: "audio" } },
        },
      },
    });
    expect(mcpSelectRes.status()).toBe(200);
    const mcpSelectBody = await mcpSelectRes.text();
    assertNoPrivateLeak(mcpSelectBody, "/api/mcp talvy_query");
    expect(mcpSelectBody).not.toContain("Flat neutral frequency response");
    expect(mcpSelectBody).not.toContain("Clear vocal capture");

    const parsedSelect = mcpSelectResponseSchema.parse(JSON.parse(mcpSelectBody));
    const selectContent = parsedSelect.result.structuredContent;
    expect(selectContent).not.toHaveProperty("_talvyCard");
    expect(selectContent.cols).not.toContain("reviews");
    for (const row of parsedSelect.result._meta?.talvyCard?.rows ?? []) {
      expect(Object.prototype.hasOwnProperty.call(row, "reviews")).toBe(false);
    }

    const mcpExpandRes = await page.request.post(`${baseURL}/api/mcp`, {
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      data: {
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: {
          name: "talvy_query",
          arguments: {
            entity: "products",
            ref: selectContent.ref,
            include: ["reviews"],
            limitPerParent: 2,
          },
        },
      },
    });
    expect(mcpExpandRes.status()).toBe(200);
    const mcpExpandBody = await mcpExpandRes.text();
    assertNoPrivateLeak(mcpExpandBody, "/api/mcp talvy_query expand");

    const parsedExpand = mcpExpandResponseSchema.parse(JSON.parse(mcpExpandBody));
    const expandContent = parsedExpand.result.structuredContent;
    expect(expandContent.entity).toBe("products");
    expect(expandContent.relations).toEqual(["reviews"]);
    expect(expandContent.items).toHaveLength(2);

    const headphonesItem = expandContent.items.find((item) => item.id === 2);
    expect(headphonesItem).toBeDefined();
    expect(headphonesItem?.data.reviews).toHaveLength(2);
    expect(headphonesItem?.data.reviews[0]?.authorName).toBe("Claire Jensen");

    const micItem = expandContent.items.find((item) => item.id === 6);
    expect(micItem).toBeDefined();
    expect(micItem?.data.reviews).toHaveLength(1);
    expect(micItem?.data.reviews[0]?.authorName).toBe("Henry Kim");
    expect(micItem?.data.reviews[0]?.comment).toContain("Clear vocal capture");

    await Promise.all(pendingPayloadReads);
    const chatPayloads = networkPayloads.filter((entry) =>
      entry.url.includes("/api/chat"),
    );
    expect(chatPayloads.length).toBeGreaterThan(0);
    expect(chatPayloads.some((entry) => entry.body.includes("talvy_query"))).toBe(
      true,
    );

    const domText = (await page.locator("body").textContent()) ?? "";
    assertNoPrivateLeak(domText, "DOM");
    for (const captured of networkPayloads) {
      assertNoPrivateLeak(captured.body, captured.url);
    }
  });

  test("selected products survive a reload, reach the agent without a model call, and answer \"add these to cart\"", async ({
    page,
    baseURL,
  }) => {
    const readUiState = async (): Promise<unknown> => {
      const res = await page.request.get(`${baseURL}/api/talvy/state`);
      return stateResponseSchema.parse(await res.json()).ledger.uiState;
    };

    await page.goto("/");
    await expect(page.getByTestId("session-status")).toContainText("Signed in as");
    await page.getByTestId("quick-prompt-browse").click();
    await expect(page.getByTestId("telemetry-llm")).toHaveText("1");

    const grid = page.getByTestId("product-grid-card").last();
    await grid.getByRole("checkbox", { name: "Select Acoustic Desk Mat" }).check();
    await grid.getByRole("checkbox", { name: "Select USB-C Dock Pro" }).check();
    await grid.getByRole("checkbox", { name: "Select USB Condenser Microphone" }).check();
    await grid.getByRole("checkbox", { name: "Select USB-C Dock Pro" }).uncheck();
    await expect(grid.getByTestId("products-selected-count")).toHaveText("2 selected");
    await expect.poll(readUiState).toEqual({ "products.selected": [8, 6] });
    await expect(page.getByTestId("telemetry-llm")).toHaveText("1");
    expect(Number(await page.getByTestId("telemetry-zero").textContent())).toBeGreaterThan(0);

    await page.reload();
    await expect(page.getByTestId("session-status")).toContainText("Signed in as");
    await page.getByTestId("quick-prompt-browse").click();
    const reloaded = page.getByTestId("product-grid-card").last();
    await expect(reloaded.getByTestId("products-selected-count")).toHaveText("2 selected");
    await expect(reloaded.getByRole("checkbox", { name: "Select Acoustic Desk Mat" })).toBeChecked();
    await expect(reloaded.getByRole("checkbox", { name: "Select USB Condenser Microphone" })).toBeChecked();
    await expect(reloaded.getByRole("checkbox", { name: "Select USB-C Dock Pro" })).not.toBeChecked();
    await expect(page.getByTestId("telemetry-llm")).toHaveText("1");

    await page.getByTestId("chat-input").fill("add these to cart");
    await page.getByTestId("chat-send-btn").click();
    await expect(page.getByTestId("chat-message-assistant").last()).toContainText("Added 2 selected product(s)");
    await expect(page.getByTestId("live-cart-count")).toHaveText("2");
    await expect(page.getByTestId("telemetry-llm")).toHaveText("2");

    await page.getByTestId("quick-prompt-cart").click();
    const cartCard = page.getByTestId("cart-card").last();
    await expect(cartCard).toContainText("Acoustic Desk Mat");
    await expect(cartCard).toContainText("USB Condenser Microphone");
    await expect(cartCard).not.toContainText("USB-C Dock Pro");

    await reloaded.getByRole("button", { name: "Clear selection" }).click();
    await expect.poll(readUiState).toEqual({ "products.selected": [] });
    await page.getByTestId("quick-prompt-add-selected").click();
    await expect(page.getByTestId("chat-message-assistant").last()).toContainText("Nothing is selected");
    await expect(page.getByTestId("live-cart-count")).toHaveText("2");
  });

  test("a message sent right after a click already carries that selection", async ({ page }) => {
    await page.goto("/");
    await expect(page.getByTestId("session-status")).toContainText("Signed in as");
    await page.getByTestId("quick-prompt-browse").click();
    const grid = page.getByTestId("product-grid-card").last();
    const checkbox = grid.getByRole("checkbox", { name: "Select Acoustic Desk Mat" });
    await expect(checkbox).toBeEnabled();

    await page.route("**/api/talvy/ui-state", async (route) => {
      await new Promise((resolve) => setTimeout(resolve, 400));
      await route.continue();
    });
    await page.getByTestId("chat-input").fill("add these to cart");
    await checkbox.check();
    await page.getByTestId("chat-send-btn").click();
    await expect(page.getByTestId("chat-message-assistant").last()).toContainText("Added 1 selected product(s)");
    await expect(page.getByTestId("live-cart-count")).toHaveText("1");
  });

  test("typing and new answers leave a card's filter, waiting confirmation and finished approval alone", async ({
    page,
  }) => {
    await page.goto("/");
    await expect(page.getByTestId("session-status")).toContainText("Signed in as");
    const chatInput = page.getByTestId("chat-input");

    await page.getByTestId("quick-prompt-browse").click();
    const grid = page.getByTestId("product-grid-card").first();
    const productRows = grid.getByTestId(/^product-row-/);
    await expect(productRows).toHaveCount(8);
    await grid.getByTestId("products-category-select").selectOption("keyboards");
    const keyboards = [/Low-Profile Tactile Keyboard/, /Split Ergonomic Keyboard/];
    await expect(productRows).toHaveText(keyboards);

    await chatInput.pressSequentially("Hello");
    await expect(productRows).toHaveText(keyboards);

    await grid.getByTestId("add-to-cart-btn-1").click();
    await expect(page.getByTestId("live-cart-count")).toHaveText("1");
    await page.getByTestId("quick-prompt-cart").click();
    const cart = page.getByTestId("cart-card");
    await cart.getByTestId("cart-checkout-btn").click();
    await expect(cart.getByTestId("confirm-order-btn")).toBeVisible();
    await chatInput.pressSequentially(", what");
    await expect(cart.getByTestId("confirm-order-btn")).toBeVisible();

    await cart.getByTestId("confirm-order-btn").click();
    await expect(cart.getByTestId("cart-empty")).toBeVisible();
    await chatInput.pressSequentially(" is new?");
    await expect(cart.getByTestId("cart-empty")).toBeVisible();

    await page.getByTestId("chat-send-btn").click();
    await expect(page.getByTestId("product-grid-card")).toHaveCount(2);
    await expect(productRows).toHaveText(keyboards);
    await expect(cart.getByTestId("cart-empty")).toBeVisible();
  });

  test("an out-of-stock product offers no cart action, and the server refuses it anyway", async ({
    page,
    baseURL,
  }) => {
    await page.goto("/");
    await expect(page.getByTestId("session-status")).toContainText("Signed in as");
    await page.getByTestId("quick-prompt-browse").click();
    const grid = page.getByTestId("product-grid-card").last();

    await expect(grid.getByTestId("add-to-cart-btn-7")).toBeDisabled();
    await expect(grid.getByTestId("add-to-cart-btn-7")).toHaveText("Out of stock");
    await expect(grid.getByTestId("favorite-btn-7")).toBeEnabled();
    await expect(grid.getByTestId("add-to-cart-btn-8")).toBeEnabled();

    const direct = await page.request.post(`${baseURL}/api/talvy/action`, {
      data: { entity: "products", action: "addToCart", ids: [7] },
    });
    expect(await direct.json()).toMatchObject({
      result: { status: "guard_rejected", reason: "Out of stock: Monitor Arm Dual." },
    });

    await grid.getByRole("checkbox", { name: "Select Monitor Arm Dual" }).check();
    await grid.getByRole("checkbox", { name: "Select Acoustic Desk Mat" }).check();
    await page.getByTestId("chat-input").fill("add these to cart");
    await page.getByTestId("chat-send-btn").click();
    await expect(page.getByTestId("chat-message-assistant").last()).toContainText("Out of stock: Monitor Arm Dual.");
    await expect(page.getByTestId("live-cart-count")).toHaveText("0");
  });

  test("serves valid /.well-known/talvy.json discovery manifest with zero private field leakage", async ({
    request,
    baseURL,
  }) => {
    const res = await request.get(`${baseURL}/.well-known/talvy.json`);
    expect(res.status()).toBe(200);
    expect(res.headers()["content-type"]).toContain("application/json");
    expect(res.headers()["cache-control"]).toContain("max-age=60");

    const text = await res.text();
    assertNoPrivateLeak(text, "/.well-known/talvy.json");

    const parsed = talvyDiscoveryManifestSchema.parse(JSON.parse(text));
    expect(parsed.schemaVersion).toBe("1.0");
    expect(parsed.name).toBe("Talvy Store");
    expect(parsed.endpoints.rpc).toBe("/api/talvy");
    expect(parsed.endpoints.mcp).toBe("/api/mcp");
    expect(parsed.capabilities.lazyRelations).toBe(true);
    expect(parsed.capabilities.twoTierConfirmation).toBe(true);

    const products = parsed.entities.find((e) => e.name === "products");
    expect(products).toBeDefined();
    expect(products?.lazyRelations).toContain("reviews");
    expect(products?.exposedFields).not.toContain("wholesaleCostCents");
    expect(products?.exposedFields).not.toContain("internalCostMargin");
    expect(products?.exposedFields).not.toContain("contactEmail");
    expect(products?.exposedFields).not.toContain("reviewerEmail");
  });
});
