// @vitest-environment jsdom
import { useChat } from "@ai-sdk/react";
import type { CardDescriptor } from "@talvy/core/client";
import {
  TalvyProvider,
  defineEntityView,
  useTalvy,
  type EntityViewProps,
} from "@talvy/react";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { ChatTransport, UIMessage, UIMessageChunk } from "ai";
import { useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { TalvyMessageCards, extractTalvyCards } from "../src/client.js";

function makeCard(overrides: Partial<CardDescriptor> = {}): CardDescriptor {
  return {
    kind: "talvy_card",
    entity: "products",
    query: { category: "kitchen" },
    rows: [
      { id: 1, name: "Thermal Flask", stock: 5 },
      { id: 2, name: "Ceramic Mug", stock: 12 },
    ],
    ids: [1, 2],
    total: 2,
    aggregate: { kind: "count" },
    count: 2,
    ref: "ref_products_1",
    ...overrides,
  };
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("@talvy/ai-sdk/client", () => {
  it("ignores tool cards in user messages, errors and unfinished legacy calls", () => {
    const output = { _talvyCard: makeCard() };
    const part = { type: "dynamic-tool", state: "output-available", output };
    const user = { role: "user", parts: [part] };
    expect(extractTalvyCards(user)).toEqual([]);
    expect(extractTalvyCards({ parts: [
      { ...part, output: { ...output, isError: true } },
      { type: "tool-invocation", toolInvocation: { state: "call", result: output } },
    ] })).toEqual([]);
  });

  it("extracts valid CardDescriptors in order across v6/v7 static tool parts, dynamic-tool parts, and legacy tool-invocation parts", () => {
    const cardOne = makeCard({ ref: "ref_1" });
    const cardTwo = makeCard({
      entity: "suppliers",
      rows: [{ id: 10, name: "Nordic Goods" }],
      ids: [10],
      count: 1,
      total: 1,
      ref: "ref_2",
    });
    const cardThree = makeCard({
      entity: "products",
      rows: [{ id: 1, name: "Thermal Flask", stock: 5 }],
      ids: [1],
      count: 1,
      total: null,
      pendingConfirmation: {
        confirmationId: "conf_1",
        entity: "products",
        action: "archive",
        summary: "Archive 1 product",
        ids: [1],
        total: null,
        expiresAt: "2026-12-22T01:00:00.000Z",
      },
    });

    const message: UIMessage = {
      id: "msg_1",
      role: "assistant",
      parts: [
        { type: "text", text: "Here are your results." },
        {
          type: "tool-products_select",
          toolCallId: "tc_1",
          state: "output-available",
          input: { category: "kitchen" },
          output: {
            entity: "products",
            count: 2,
            _talvyCard: cardOne,
          },
        },
        {
          type: "tool-products_select",
          toolCallId: "tc_streaming",
          state: "input-available",
          input: {},
        },
        {
          type: "dynamic-tool",
          toolName: "suppliers_select",
          toolCallId: "tc_2",
          state: "output-available",
          input: {},
          output: {
            card: cardTwo,
          },
        },
        {
          type: "dynamic-tool",
          toolName: "broken_tool",
          toolCallId: "tc_invalid",
          state: "output-available",
          input: {},
          output: {
            _talvyCard: { kind: "not_a_card" },
          },
        },
      ],
    };

    const cards = extractTalvyCards(message);
    expect(cards).toEqual([cardOne, cardTwo]);

    const legacyMessage = {
      id: "msg_legacy",
      role: "assistant" as const,
      parts: [
        {
          type: "tool-invocation",
          toolInvocation: {
            toolCallId: "tc_legacy",
            toolName: "products_commit",
            state: "result",
            result: {
              status: "awaiting_human_confirmation",
              done: false,
              _talvyCard: cardThree,
            },
          },
        },
      ],
    };
    expect(extractTalvyCards(legacyMessage)).toEqual([cardThree]);
  });

  it("renders interactive TalvyCard components inside TalvyProvider at 0 LLM inferences", async () => {
    const initialCard = makeCard();
    const filteredCard = makeCard({
      query: { category: "kitchen", name_contains: "Mug" },
      rows: [{ id: 2, name: "Ceramic Mug", stock: 12 }],
      ids: [2],
      count: 1,
      total: 1,
      ref: "ref_products_2",
    });

    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(
        JSON.stringify({
          card: filteredCard,
          sqlQueries: 1,
        }),
        {
          status: 200,
          headers: { "content-type": "application/json" },
        },
      ),
    );

    const onCardChange = vi.fn<(index: number, next: CardDescriptor) => void>();

    function ProductsView({ card, patchQuery }: EntityViewProps) {
      return (
        <div>
          <span data-testid="card-count">{card.count}</span>
          <button
            type="button"
            onClick={() => {
              void patchQuery({ name_contains: "Mug" });
            }}
          >
            Filter Mug
          </button>
        </div>
      );
    }

    function TelemetryReadout() {
      const { telemetry } = useTalvy();
      return (
        <div>
          <span data-testid="llm-inferences">{telemetry.llmInferences}</span>
          <span data-testid="zero-inference-actions">
            {telemetry.zeroInferenceActions}
          </span>
        </div>
      );
    }

    const message: UIMessage = {
      id: "msg_cards",
      role: "assistant",
      parts: [
        {
          type: "tool-products_select",
          toolCallId: "tc_render",
          state: "output-available",
          input: { category: "kitchen" },
          output: {
            entity: "products",
            _talvyCard: initialCard,
          },
        },
      ],
    };

    const views = [defineEntityView("products", ProductsView)];

    render(
      <TalvyProvider endpoint="/api/talvy" views={views}>
        <TelemetryReadout />
        <TalvyMessageCards
          message={message}
          className="talvy-cards"
          onCardChange={onCardChange}
        />
      </TalvyProvider>,
    );

    expect(screen.getByTestId("card-count").textContent).toBe("2");
    expect(screen.getByTestId("llm-inferences").textContent).toBe("0");

    fireEvent.click(screen.getByRole("button", { name: "Filter Mug" }));

    await waitFor(() => {
      expect(screen.getByTestId("card-count").textContent).toBe("1");
    });

    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId("llm-inferences").textContent).toBe("0");
    expect(screen.getByTestId("zero-inference-actions").textContent).toBe("1");
    expect(onCardChange).toHaveBeenCalledWith(0, filteredCard);
  });

  it("keeps what people did on a card while other tools finish, the answer streams in and someone types", async () => {
    const mugs = makeCard({
      query: { name_contains: "Mug" },
      rows: [{ id: 2, name: "Ceramic Mug", stock: 12 }],
      ids: [2],
      count: 1,
      total: 1,
    });
    vi.spyOn(globalThis, "fetch").mockImplementation(async () => Response.json({ card: mugs, sqlQueries: 1 }));

    const { readable, writable } = new TransformStream<UIMessageChunk, UIMessageChunk>();
    const answer = writable.getWriter();
    const transport: ChatTransport<UIMessage> = {
      sendMessages: async () => readable,
      reconnectToStream: async () => null,
    };

    function NamesView({ card, patchQuery }: EntityViewProps) {
      return (
        <p data-testid={card.entity}>
          {card.rows.map((row) => String(row["name"])).join(",")}
          <button onClick={() => void patchQuery({ name_contains: "Mug" })}>Filter {card.entity}</button>
        </p>
      );
    }
    const views = [defineEntityView("products", NamesView), defineEntityView("suppliers", NamesView)];

    function Chat() {
      const { messages, sendMessage } = useChat({ transport });
      const [input, setInput] = useState("");
      return (
        <TalvyProvider views={views}>
          {messages.map((message) => (
            <article key={message.id}>
              <TalvyMessageCards message={message} />
              {message.parts.map((part) => (part.type === "text" ? part.text : ""))}
            </article>
          ))}
          <input value={input} onChange={(event) => setInput(event.target.value)} />
          <button onClick={() => void sendMessage({ text: "What do we sell?" })}>Send</button>
        </TalvyProvider>
      );
    }
    render(<Chat />);
    const names = (entity: string) => screen.getByTestId(entity).firstChild?.textContent;

    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    await answer.write({ type: "start" });
    // The model calls both tools at once, and the second one answers first.
    await answer.write({ type: "tool-input-available", toolCallId: "tc_1", toolName: "suppliers_select", input: {} });
    await answer.write({ type: "tool-input-available", toolCallId: "tc_2", toolName: "products_select", input: {} });
    await answer.write({ type: "tool-output-available", toolCallId: "tc_2", output: { _talvyCard: makeCard() } });
    fireEvent.click(await screen.findByRole("button", { name: "Filter products" }));
    await waitFor(() => expect(names("products")).toBe("Ceramic Mug"));

    const suppliers = makeCard({ entity: "suppliers", rows: [{ id: 10, name: "Nordic Goods" }], ids: [10], count: 1 });
    await answer.write({ type: "tool-output-available", toolCallId: "tc_1", output: { _talvyCard: suppliers } });
    await waitFor(() => expect(names("suppliers")).toBe("Nordic Goods"));
    expect(names("products")).toBe("Ceramic Mug");

    await answer.write({ type: "text-start", id: "text_1" });
    await answer.write({ type: "text-delta", id: "text_1", delta: "We sell mugs." });
    await screen.findByText(/We sell mugs/);
    expect(names("products")).toBe("Ceramic Mug");

    fireEvent.change(screen.getByRole("textbox"), { target: { value: "T" } });
    expect(names("products")).toBe("Ceramic Mug");
  });

  it("returns null when a message contains no Talvy cards", () => {
    const emptyMessage: UIMessage = {
      id: "msg_empty",
      role: "assistant",
      parts: [{ type: "text", text: "Just a text answer." }],
    };

    const { container } = render(
      <TalvyProvider endpoint="/api/talvy">
        <TalvyMessageCards message={emptyMessage} />
      </TalvyProvider>,
    );

    expect(container.firstChild).toBeNull();
  });
});
