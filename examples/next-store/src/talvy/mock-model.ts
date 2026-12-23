import type { LanguageModel } from "ai";
import { MockLanguageModelV3 } from "ai/test";

type MockDoStream = NonNullable<
  NonNullable<ConstructorParameters<typeof MockLanguageModelV3>[0]>["doStream"]
>;
type DoStreamFn = Extract<MockDoStream, (...args: never[]) => unknown>;
type CallOptions = Parameters<DoStreamFn>[0];
type StreamResult = Awaited<ReturnType<DoStreamFn>>;
type StreamPart =
  StreamResult["stream"] extends ReadableStream<infer TPart> ? TPart : never;

interface ParsedToolResult {
  readonly toolName: string;
  readonly payload: unknown;
}

interface ParsedUserTurn {
  readonly intentText: string;
  readonly uiEvents: readonly Record<string, unknown>[];
}

const UI_EVENTS_REGEX =
  /<talvy_ui_events[^>]*>\s*([\s\S]*?)\s*<\/talvy_ui_events>/u;
const UI_STATE_REGEX =
  /<talvy_ui_state[^>]*>\s*([\s\S]*?)\s*<\/talvy_ui_state>/u;

function isPlainRecord(
  value: unknown,
): value is Readonly<Record<string, unknown>> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function formatDollars(cents: number): string {
  return `$${(cents / 100).toFixed(2)}`;
}

/** The block appears only in the messages where the selection changed, so the latest one holds. */
function extractSelectedProductIds(prompt: CallOptions["prompt"]): readonly number[] {
  let selected: readonly number[] = [];
  for (const message of prompt) {
    if (message.role !== "user") {
      continue;
    }
    for (const part of message.content) {
      const block = part.type === "text" ? UI_STATE_REGEX.exec(part.text)?.[1] : undefined;
      if (block === undefined) {
        continue;
      }
      const uiState: unknown = JSON.parse(block);
      const ids = isPlainRecord(uiState) ? uiState["products.selected"] : undefined;
      selected = Array.isArray(ids) ? ids.filter((id): id is number => typeof id === "number") : [];
    }
  }
  return selected;
}

function extractUserTurn(textWithState: string): ParsedUserTurn {
  const rawText = textWithState.replace(UI_STATE_REGEX, "");
  const match = UI_EVENTS_REGEX.exec(rawText);
  if (match === null) {
    return {
      intentText: rawText.trim(),
      uiEvents: [],
    };
  }

  let uiEvents: readonly Record<string, unknown>[] = [];
  const jsonBlock = match[1];
  if (jsonBlock !== undefined) {
    try {
      const parsed: unknown = JSON.parse(jsonBlock);
      if (Array.isArray(parsed)) {
        uiEvents = parsed.filter(isPlainRecord);
      }
    } catch {
      uiEvents = [];
    }
  }

  const intentText = rawText.replace(UI_EVENTS_REGEX, "").trim();
  return { intentText, uiEvents };
}

function extractPromptContext(prompt: CallOptions["prompt"]): {
  readonly userTurn: ParsedUserTurn;
  readonly toolResults: readonly ParsedToolResult[];
} {
  let lastUserIndex = -1;
  let lastUserRaw = "";

  for (let i = 0; i < prompt.length; i += 1) {
    const message = prompt[i];
    if (message === undefined || message.role !== "user") {
      continue;
    }
    lastUserIndex = i;
    const textParts: string[] = [];
    for (const part of message.content) {
      if (part.type === "text") {
        textParts.push(part.text);
      }
    }
    lastUserRaw = textParts.join("\n");
  }

  const toolResults: ParsedToolResult[] = [];
  for (let i = lastUserIndex + 1; i < prompt.length; i += 1) {
    const message = prompt[i];
    if (message === undefined || message.role !== "tool") {
      continue;
    }
    for (const part of message.content) {
      if (part.type !== "tool-result") {
        continue;
      }
      let payload: unknown;
      if (part.output.type === "json") {
        payload = part.output.value;
      } else if (part.output.type === "text") {
        try {
          payload = JSON.parse(part.output.value);
        } catch {
          payload = part.output.value;
        }
      } else {
        payload = part.output;
      }
      toolResults.push({
        toolName: part.toolName,
        payload,
      });
    }
  }

  return {
    userTurn: extractUserTurn(lastUserRaw),
    toolResults,
  };
}

function extractCardRows(payload: unknown): readonly Readonly<Record<string, unknown>>[] {
  if (!isPlainRecord(payload)) {
    return [];
  }
  const card = payload["_talvyCard"];
  if (isPlainRecord(card) && Array.isArray(card["rows"])) {
    return card["rows"].filter(isPlainRecord);
  }
  if (Array.isArray(payload["preview"])) {
    return payload["preview"].filter(isPlainRecord);
  }
  return [];
}

function extractIds(payload: unknown): readonly (string | number)[] {
  if (!isPlainRecord(payload) || !Array.isArray(payload["ids"])) {
    return [];
  }
  return payload["ids"].filter(
    (id): id is string | number => typeof id === "string" || typeof id === "number",
  );
}

function extractRef(payload: unknown): string | undefined {
  if (!isPlainRecord(payload)) {
    return undefined;
  }
  const ref = payload["ref"];
  return typeof ref === "string" && ref.length > 0 ? ref : undefined;
}

function detectRequestedCategory(
  intent: string,
): "keyboards" | "audio" | "desks" | "accessories" | undefined {
  if (/\bkeyboards?\b/iu.test(intent)) {
    return "keyboards";
  }
  if (/\b(audio|headphones?|microphones?|mics?)\b/iu.test(intent)) {
    return "audio";
  }
  if (/\b(desks?|monitor arms?)\b/iu.test(intent)) {
    return "desks";
  }
  if (/\b(accessories|accessory|docks?|mats?)\b/iu.test(intent)) {
    return "accessories";
  }
  return undefined;
}

function makeStream(parts: readonly StreamPart[]): StreamResult {
  const stream = new ReadableStream<StreamPart>({
    start(controller) {
      for (const part of parts) {
        controller.enqueue(part);
      }
      controller.close();
    },
  });
  return { stream };
}

function makeToolCallStream(
  toolName: string,
  args: Readonly<Record<string, unknown>>,
): StreamResult {
  const toolCallId = `call_${globalThis.crypto.randomUUID().slice(0, 12)}`;
  return makeStream([
    { type: "stream-start", warnings: [] },
    {
      type: "tool-call",
      toolCallId,
      toolName,
      input: JSON.stringify(args),
    },
    {
      type: "finish",
      finishReason: { unified: "tool-calls", raw: "tool_calls" },
      usage: {
        inputTokens: {
          total: 120,
          noCache: 120,
          cacheRead: 0,
          cacheWrite: 0,
        },
        outputTokens: {
          total: 24,
          text: 0,
          reasoning: 0,
        },
      },
    },
  ]);
}

function makeTextStream(text: string): StreamResult {
  const id = `txt_${globalThis.crypto.randomUUID().slice(0, 10)}`;
  const outputTokens = Math.max(12, Math.ceil(text.length / 4));
  return makeStream([
    { type: "stream-start", warnings: [] },
    { type: "text-start", id },
    { type: "text-delta", id, delta: text },
    { type: "text-end", id },
    {
      type: "finish",
      finishReason: { unified: "stop", raw: "stop" },
      usage: {
        inputTokens: {
          total: 160,
          noCache: 40,
          cacheRead: 120,
          cacheWrite: 0,
        },
        outputTokens: {
          total: outputTokens,
          text: outputTokens,
          reasoning: 0,
        },
      },
    },
  ]);
}

function summarizeCart(
  rows: readonly Readonly<Record<string, unknown>>[],
  uiEventsCount: number,
): string {
  const uiNotice =
    uiEventsCount > 0
      ? `I noted your ${uiEventsCount} recent storefront UI update(s). `
      : "";

  if (rows.length === 0) {
    return `${uiNotice}Your shopping cart is currently empty. Browse the catalog to add items.`;
  }

  let totalCents = 0;
  let totalItems = 0;
  const lineDescriptions: string[] = [];

  for (const row of rows) {
    const name = typeof row["productName"] === "string" ? row["productName"] : "Item";
    const unitPriceCents =
      typeof row["unitPriceCents"] === "number" ? row["unitPriceCents"] : 0;
    const quantity = typeof row["quantity"] === "number" ? row["quantity"] : 1;
    const lineCents = unitPriceCents * quantity;
    totalCents += lineCents;
    totalItems += quantity;
    lineDescriptions.push(`${quantity}x ${name} (${formatDollars(lineCents)})`);
  }

  return `${uiNotice}Your cart has ${totalItems} item(s): ${lineDescriptions.join(", ")}. Current total: ${formatDollars(totalCents)}. You can adjust quantities, remove items, or check out directly on the cart card.`;
}

function summarizeOrders(rows: readonly Readonly<Record<string, unknown>>[]): string {
  if (rows.length === 0) {
    return "You have not placed any orders yet.";
  }

  const summaries = rows.map((row) => {
    const id = typeof row["id"] === "string" ? row["id"] : "order";
    const itemCount = typeof row["itemCount"] === "number" ? row["itemCount"] : 0;
    const totalCents = typeof row["totalCents"] === "number" ? row["totalCents"] : 0;
    const status = typeof row["status"] === "string" ? row["status"] : "confirmed";
    return `${id} (${itemCount} item(s), ${formatDollars(totalCents)}, ${status})`;
  });

  return `You have ${rows.length} placed order(s): ${summaries.join("; ")}.`;
}

function summarizeProductReviews(
  productRows: readonly Readonly<Record<string, unknown>>[],
  expandPayload: unknown,
): string {
  const productNamesById = new Map<string, string>();
  for (const row of productRows) {
    const id = row["id"];
    const name = row["name"];
    if (
      (typeof id === "number" || typeof id === "string") &&
      typeof name === "string" &&
      name.length > 0
    ) {
      productNamesById.set(String(id), name);
    }
  }

  if (!isPlainRecord(expandPayload) || !Array.isArray(expandPayload["items"])) {
    return "No customer reviews were found for the matching products.";
  }

  const sections: string[] = [];
  for (const rawItem of expandPayload["items"]) {
    if (!isPlainRecord(rawItem)) {
      continue;
    }
    const id = rawItem["id"];
    if (typeof id !== "number" && typeof id !== "string") {
      continue;
    }
    const data = rawItem["data"];
    if (!isPlainRecord(data) || !Array.isArray(data["reviews"])) {
      continue;
    }

    const formattedReviews: string[] = [];
    for (const rawReview of data["reviews"]) {
      if (!isPlainRecord(rawReview)) {
        continue;
      }
      const authorName =
        typeof rawReview["authorName"] === "string"
          ? rawReview["authorName"]
          : "Customer";
      const rating =
        typeof rawReview["rating"] === "number" ? rawReview["rating"] : 0;
      const comment =
        typeof rawReview["comment"] === "string" ? rawReview["comment"] : "";
      formattedReviews.push(`${authorName} (${rating}/5): "${comment}"`);
    }

    if (formattedReviews.length > 0) {
      const label = productNamesById.get(String(id)) ?? `Product #${String(id)}`;
      sections.push(`${label}: ${formattedReviews.join(" | ")}`);
    }
  }

  if (sections.length === 0) {
    return "No customer reviews were found for the matching products.";
  }

  return `Customer reviews for ${sections.length} product(s): ${sections.join(" — ")}.`;
}

export function createStoreMockModel(): LanguageModel {
  return new MockLanguageModelV3({
    provider: "talvy-mock",
    modelId: "talvy-deterministic-v1",
    doStream: async (options) => {
      const { userTurn, toolResults } = extractPromptContext(options.prompt);
      const intent = userTurn.intentText;
      const isCheckoutIntent = /\b(checkout|check out|buy|place order|purchase)\b/iu.test(
        intent,
      );
      const isCartIntent = /\bcart\b/iu.test(intent);
      const isOrderIntent = /\borders?\b/iu.test(intent);
      const isReviewIntent = /\breviews?\b/iu.test(intent);

      if (/\badd\b.*\b(these|those|them|selected)\b/iu.test(intent)) {
        const selectedIds = extractSelectedProductIds(options.prompt);
        if (selectedIds.length === 0) {
          return makeTextStream(
            "Nothing is selected. Check one or more products on the catalog card first.",
          );
        }
        const commitResult = toolResults.find((entry) => entry.toolName === "products_commit");
        if (commitResult === undefined) {
          return makeToolCallStream("products_commit", { ids: selectedIds, action: "addToCart" });
        }
        const payload = isPlainRecord(commitResult.payload) ? commitResult.payload : {};
        return makeTextStream(
          payload["status"] === "executed"
            ? `Added ${selectedIds.length} selected product(s) to your cart.`
            : `I could not add the selected products. ${String(payload["reason"] ?? "")}`,
        );
      }

      if (isCheckoutIntent) {
        const cartSelectResult = toolResults.find(
          (entry) => entry.toolName === "cartItems_select",
        );
        const cartCommitResult = toolResults.find(
          (entry) => entry.toolName === "cartItems_commit",
        );

        if (cartSelectResult === undefined) {
          return makeToolCallStream("cartItems_select", {});
        }

        if (cartCommitResult === undefined) {
          const ids = extractIds(cartSelectResult.payload);
          if (ids.length === 0) {
            return makeTextStream(
              "Your shopping cart is empty, so there is nothing to check out yet. Add items from the catalog first.",
            );
          }
          return makeToolCallStream("cartItems_commit", {
            ids,
            action: "checkout",
          });
        }

        if (isPlainRecord(cartCommitResult.payload)) {
          const confirmation = cartCommitResult.payload["confirmation"];
          if (
            isPlainRecord(confirmation) &&
            typeof confirmation["summary"] === "string"
          ) {
            return makeTextStream(
              `Checkout is staged and awaiting your explicit approval: ${confirmation["summary"]}. Click "Confirm order" on the cart card below to complete your purchase.`,
            );
          }
          if (typeof cartCommitResult.payload["reason"] === "string") {
            return makeTextStream(
              `Checkout could not be staged: ${cartCommitResult.payload["reason"]}`,
            );
          }
        }

        return makeTextStream(
          'Checkout is ready for confirmation. Please click "Confirm order" on the cart card below.',
        );
      }

      if (isCartIntent) {
        const cartSelectResult = toolResults.find(
          (entry) => entry.toolName === "cartItems_select",
        );
        if (cartSelectResult === undefined) {
          return makeToolCallStream("cartItems_select", {});
        }
        const rows = extractCardRows(cartSelectResult.payload);
        return makeTextStream(summarizeCart(rows, userTurn.uiEvents.length));
      }

      if (isOrderIntent) {
        const orderSelectResult = toolResults.find(
          (entry) => entry.toolName === "orders_select",
        );
        if (orderSelectResult === undefined) {
          return makeToolCallStream("orders_select", {});
        }
        const rows = extractCardRows(orderSelectResult.payload);
        return makeTextStream(summarizeOrders(rows));
      }

      if (isReviewIntent) {
        const productSelectResult = toolResults.find(
          (entry) => entry.toolName === "products_select",
        );
        if (productSelectResult === undefined) {
          const category = detectRequestedCategory(intent);
          return makeToolCallStream(
            "products_select",
            category !== undefined ? { category, limit: 8 } : { limit: 8 },
          );
        }

        const productExpandResult = toolResults.find(
          (entry) => entry.toolName === "products_expand",
        );
        if (productExpandResult === undefined) {
          const ref = extractRef(productSelectResult.payload);
          if (ref !== undefined) {
            return makeToolCallStream("products_expand", {
              ref,
              relations: ["reviews"],
              limitPerParent: 3,
            });
          }
          const ids = extractIds(productSelectResult.payload);
          if (ids.length === 0) {
            return makeTextStream(
              "No matching products were found to load reviews for.",
            );
          }
          return makeToolCallStream("products_expand", {
            ids,
            relations: ["reviews"],
            limitPerParent: 3,
          });
        }

        const productRows = extractCardRows(productSelectResult.payload);
        return makeTextStream(
          summarizeProductReviews(productRows, productExpandResult.payload),
        );
      }

      const productSelectResult = toolResults.find(
        (entry) => entry.toolName === "products_select",
      );
      if (productSelectResult === undefined) {
        const category = detectRequestedCategory(intent);
        return makeToolCallStream(
          "products_select",
          category !== undefined ? { category, limit: 8 } : { limit: 8 },
        );
      }

      const count = isPlainRecord(productSelectResult.payload) ? productSelectResult.payload["count"] : 0;
      return makeTextStream(
        `Showing ${String(count)} product(s) from the store catalog. You can filter by category, sort by price or supplier rating, toggle favorites, or add items to your cart directly on the interactive card at zero extra LLM inferences.`,
      );
    },
  });
}
