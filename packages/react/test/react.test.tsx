// @vitest-environment jsdom
import {
  createTalvyClient,
  type TalvyClientTransport,
  type TalvyQueryResponse,
} from "@talvy/client";
import {
  cardDescriptorSchema,
  type CardDescriptor,
  type TalvyTelemetry,
} from "@talvy/core/client";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { Component, useEffect, useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  TalvyCard,
  TalvyProvider,
  defineEntityView,
  useTalvy,
  type EntityViewProps,
} from "../src/index.js";

type WireCard = TalvyQueryResponse["card"];

function makeCard(overrides: Partial<WireCard> = {}): WireCard {
  return {
    kind: "talvy_card",
    entity: "invoices",
    query: { status: "pending" },
    rows: [
      { id: "inv-1", vendor: "Acme", amount: 250 },
      { id: "inv-2", vendor: "Globex", amount: 500 },
    ],
    ids: ["inv-1", "inv-2"],
    total: 750,
    aggregate: { kind: "sum", field: "amount" },
    count: 2,
    ref: "ref-1",
    ...overrides,
  };
}

function makeMockTransport(
  overrides: Partial<TalvyClientTransport> = {},
): TalvyClientTransport {
  return {
    query: vi.fn(async () => ({
      card: makeCard(),
      sqlQueries: 1,
    })),
    act: vi.fn(async () => ({
      result: {
        status: "executed" as const,
        done: true as const,
        receiptId: "rcpt-default",
        entity: "invoices",
        action: "approve",
        ids: ["inv-1"],
        total: 250,
      },
      sqlQueries: 1,
    })),
    confirm: vi.fn(async () => ({
      result: {
        status: "executed" as const,
        done: true as const,
        receiptId: "rcpt-confirmed",
        entity: "invoices",
        action: "approve",
        ids: ["inv-1", "inv-2"],
        total: 750,
      },
      sqlQueries: 1,
    })),
    getState: vi.fn(async () => ({
      state: { pendingCount: 2 },
    })),
    ...overrides,
  };
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("@talvy/react", () => {
  it("reactively updates telemetry via TalvyProvider and useTalvy", async () => {
    const transport = makeMockTransport({
      query: vi.fn(async () => ({
        card: makeCard({ count: 1, rows: [{ id: "inv-1", vendor: "Acme", amount: 250 }], ids: ["inv-1"], total: 250 }),
        sqlQueries: 2,
        state: { openInvoices: 1 },
      })),
    });
    const client = createTalvyClient({ transport });
    const onTelemetry = vi.fn<(telemetry: TalvyTelemetry) => void>();

    function TelemetryProbe() {
      const { telemetry, liveState, queryEntity, recordLlmTurn } = useTalvy();
      return (
        <div>
          <span data-testid="llm-inferences">{telemetry.llmInferences}</span>
          <span data-testid="llm-tokens">{telemetry.llmTokens}</span>
          <span data-testid="zero-inference">{telemetry.zeroInferenceActions}</span>
          <span data-testid="sql-queries">{telemetry.sqlQueries}</span>
          <span data-testid="live-state">{JSON.stringify(liveState)}</span>
          <button
            type="button"
            onClick={() => {
              void queryEntity("invoices", { status: "pending" });
            }}
          >
            Run Query
          </button>
          <button
            type="button"
            onClick={() => {
              recordLlmTurn({ inferences: 1, tokens: 420, sqlQueries: 1 });
            }}
          >
            Record LLM Turn
          </button>
        </div>
      );
    }

    render(
      <TalvyProvider client={client} onTelemetry={onTelemetry}>
        <TelemetryProbe />
      </TalvyProvider>,
    );

    expect(screen.getByTestId("llm-inferences").textContent).toBe("0");
    expect(screen.getByTestId("zero-inference").textContent).toBe("0");

    fireEvent.click(screen.getByRole("button", { name: "Run Query" }));

    await waitFor(() => {
      expect(screen.getByTestId("zero-inference").textContent).toBe("1");
    });

    expect(screen.getByTestId("llm-inferences").textContent).toBe("0");
    expect(screen.getByTestId("sql-queries").textContent).toBe("2");
    expect(screen.getByTestId("live-state").textContent).toBe(
      JSON.stringify({ openInvoices: 1 }),
    );
    expect(onTelemetry).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole("button", { name: "Record LLM Turn" }));

    expect(screen.getByTestId("llm-inferences").textContent).toBe("1");
    expect(screen.getByTestId("llm-tokens").textContent).toBe("420");
    expect(screen.getByTestId("sql-queries").textContent).toBe("3");
    expect(screen.getByTestId("zero-inference").textContent).toBe("1");
    expect(onTelemetry).toHaveBeenCalledTimes(2);
  });

  it("loads a card once from an effect that depends on queryEntity", async () => {
    const query = vi.fn(async () => {
      await new Promise((resolve) => setTimeout(resolve, 5));
      return { card: makeCard(), sqlQueries: 1, state: { openInvoices: 2 } };
    });
    const client = createTalvyClient({ transport: makeMockTransport({ query }) });

    function Invoices() {
      const { queryEntity, telemetry } = useTalvy();
      const [card, setCard] = useState<CardDescriptor>();
      useEffect(() => {
        let current = true;
        void queryEntity("invoices").then((response) => {
          if (current) setCard(response.card);
        });
        return () => {
          current = false;
        };
      }, [queryEntity]);
      return <output>{`${card?.count ?? "no"} rows, ${telemetry.sqlQueries} statements`}</output>;
    }

    render(
      <TalvyProvider client={client}>
        <Invoices />
      </TalvyProvider>,
    );

    await waitFor(() => expect(screen.getByRole("status").textContent).toBe("2 rows, 1 statements"));
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(query).toHaveBeenCalledTimes(1);
  });

  it("keeps the same functions while telemetry and live state change", () => {
    const client = createTalvyClient({ transport: makeMockTransport() });
    const seen: ReturnType<typeof useTalvy>[] = [];

    function Probe() {
      seen.push(useTalvy());
      return null;
    }

    render(
      <TalvyProvider client={client}>
        <Probe />
      </TalvyProvider>,
    );
    act(() => {
      client.recordLlmTurn({ inferences: 1 });
      client.setLiveState({ cartCount: 1 });
    });

    const functionsOf = ({ telemetry: _telemetry, liveState: _liveState, ...functions }: ReturnType<typeof useTalvy>) =>
      Object.values(functions);
    const [first, last] = [seen[0], seen.at(-1)];
    if (first === undefined || last === undefined) throw new Error("The probe never rendered.");
    expect(last.telemetry.llmInferences).toBe(1);
    expect(last.liveState).toEqual({ cartCount: 1 });
    functionsOf(last).forEach((value, index) => expect(value).toBe(functionsOf(first)[index]));
  });

  it("executes patchQuery, runAction, and confirmAction via defineEntityView at 0 LLM inferences", async () => {
    const confirmation: NonNullable<WireCard["pendingConfirmation"]> = {
      confirmationId: "conf-42",
      entity: "invoices",
      action: "approve",
      summary: "Approve 1 invoice totaling 500",
      ids: ["inv-2"],
      total: 500,
      expiresAt: "2026-12-22T03:00:00.000Z",
    };

    const filteredCard = makeCard({
      query: { status: "pending", vendor: "Globex" },
      rows: [{ id: "inv-2", vendor: "Globex", amount: 500 }],
      ids: ["inv-2"],
      total: 500,
      count: 1,
    });

    const approvedCard = makeCard({
      query: { status: "pending", vendor: "Globex" },
      rows: [],
      ids: [],
      total: 0,
      count: 0,
    });

    const queryMock = vi.fn(async () => ({
      card: filteredCard,
      sqlQueries: 1,
    }));
    const actMock = vi.fn(async () => ({
      result: {
        status: "awaiting_human_confirmation" as const,
        done: false as const,
        confirmation,
      },
      sqlQueries: 1,
    }));
    const confirmMock = vi.fn(async () => ({
      result: {
        status: "executed" as const,
        done: true as const,
        receiptId: "rcpt-42",
        entity: "invoices",
        action: "approve",
        ids: ["inv-2"],
        total: 500,
      },
      card: approvedCard,
      sqlQueries: 2,
    }));

    const transport = makeMockTransport({
      query: queryMock,
      act: actMock,
      confirm: confirmMock,
    });
    const client = createTalvyClient({ transport });
    const onCardChange = vi.fn<(next: CardDescriptor) => void>();

    function InvoicesView({
      card,
      busy,
      error,
      patchQuery,
      runAction,
      confirmAction,
    }: EntityViewProps) {
      return (
        <section data-testid="invoices-view">
          <span data-testid="row-count">{card.rows.length}</span>
          <span data-testid="vendors">
            {card.rows.map((row) => String(row["vendor"] ?? "")).join(",")}
          </span>
          {busy ? <span data-testid="busy">Loading</span> : null}
          {error !== null ? <span data-testid="error">{error}</span> : null}
          <button
            type="button"
            onClick={() => {
              void patchQuery({ vendor: "Globex" });
            }}
          >
            Filter Globex
          </button>
          <button
            type="button"
            onClick={() => {
              void runAction("approve", { ids: card.ids });
            }}
          >
            Approve Visible
          </button>
          {card.pendingConfirmation !== undefined ? (
            <div data-testid="pending-confirmation">
              <span>{card.pendingConfirmation.summary}</span>
              <button
                type="button"
                onClick={() => {
                  const id = card.pendingConfirmation?.confirmationId;
                  if (id !== undefined) {
                    void confirmAction(id);
                  }
                }}
              >
                Confirm Approval
              </button>
            </div>
          ) : null}
        </section>
      );
    }

    const invoicesRegistration = defineEntityView("invoices", InvoicesView);

    render(
      <TalvyProvider client={client} views={[invoicesRegistration]}>
        <TalvyCard card={makeCard()} onCardChange={onCardChange} />
      </TalvyProvider>,
    );

    expect(screen.getByTestId("row-count").textContent).toBe("2");
    expect(screen.getByTestId("vendors").textContent).toBe("Acme,Globex");

    fireEvent.click(screen.getByRole("button", { name: "Filter Globex" }));

    await waitFor(() => {
      expect(screen.getByTestId("row-count").textContent).toBe("1");
    });
    expect(screen.getByTestId("vendors").textContent).toBe("Globex");
    expect(queryMock).toHaveBeenCalledWith({
      entity: "invoices",
      params: { status: "pending", vendor: "Globex" },
    });

    fireEvent.click(screen.getByRole("button", { name: "Approve Visible" }));

    await waitFor(() => {
      expect(screen.getByTestId("pending-confirmation")).toBeTruthy();
    });
    expect(screen.getByTestId("pending-confirmation").textContent).toContain(
      "Approve 1 invoice totaling 500",
    );
    expect(actMock).toHaveBeenCalledWith({
      entity: "invoices",
      action: "approve",
      ids: ["inv-2"],
    });

    fireEvent.click(screen.getByRole("button", { name: "Confirm Approval" }));

    await waitFor(() => {
      expect(screen.queryByTestId("pending-confirmation")).toBeNull();
    });
    expect(screen.getByTestId("row-count").textContent).toBe("0");
    expect(confirmMock).toHaveBeenCalledWith({ confirmationId: "conf-42" });

    expect(onCardChange).toHaveBeenCalledTimes(3);

    const { telemetry } = client.getSnapshot();
    expect(telemetry.llmInferences).toBe(0);
    expect(telemetry.zeroInferenceActions).toBe(3);
    expect(telemetry.sqlQueries).toBe(4);
  });

  it("falls back cleanly to <talvy-card> when no React view is registered", async () => {
    const transport = makeMockTransport();
    const client = createTalvyClient({ transport });
    const card = makeCard({ entity: "shipments" });

    const { container } = render(
      <TalvyProvider client={client}>
        <TalvyCard card={card} />
      </TalvyProvider>,
    );

    await waitFor(() => {
      const customElement = container.querySelector("talvy-card");
      expect(customElement).not.toBeNull();
      expect(customElement?.shadowRoot?.textContent).toContain("shipments");
      expect(customElement?.shadowRoot?.textContent).toContain("Acme");
      expect(customElement?.shadowRoot?.textContent).toContain("2 items");
    });
  });

  it("takes views with their own row type without a cast, written as functions or classes", () => {
    interface InvoiceRow {
      readonly vendor: string;
      readonly amount: number;
    }
    type ShipmentRow = { carrier: string | null };

    function InvoicesView({ card }: EntityViewProps<InvoiceRow>) {
      return <p>{card.rows.map((row) => `${row.vendor} ${row.amount.toFixed(2)}`).join(", ")}</p>;
    }
    class ShipmentsView extends Component<EntityViewProps<ShipmentRow>> {
      override render() {
        return <p>{this.props.card.rows.map((row) => row.carrier?.toUpperCase() ?? "none").join(", ")}</p>;
      }
    }
    function NeedsMore(_props: EntityViewProps<InvoiceRow> & { readonly onSelect: () => void }) {
      return null;
    }
    // @ts-expect-error Talvy has no onSelect to pass
    defineEntityView<InvoiceRow>("invoices", NeedsMore);

    render(
      <TalvyProvider
        client={createTalvyClient({ transport: makeMockTransport() })}
        views={[
          defineEntityView<InvoiceRow>("invoices", InvoicesView),
          defineEntityView<ShipmentRow>("shipments", ShipmentsView),
        ]}
      >
        <TalvyCard card={makeCard()} />
        <TalvyCard card={makeCard({ entity: "shipments", rows: [{ carrier: "dhl" }, { carrier: null }] })} />
      </TalvyProvider>,
    );
    expect(screen.getByText("Acme 250.00, Globex 500.00")).toBeTruthy();
    expect(screen.getByText("DHL, none")).toBeTruthy();
  });

  it("syncs incoming card prop changes without firing onCardChange", () => {
    const transport = makeMockTransport();
    const client = createTalvyClient({ transport });
    const onCardChange = vi.fn<(next: CardDescriptor) => void>();

    function SimpleView({ card }: EntityViewProps) {
      return <div data-testid="card-count">{card.count}</div>;
    }

    const views = [defineEntityView("invoices", SimpleView)];
    const firstCard = makeCard({ count: 2 });
    const secondCard = makeCard({
      count: 1,
      rows: [{ id: "inv-1", vendor: "Acme", amount: 250 }],
      ids: ["inv-1"],
      total: 250,
    });

    const { rerender } = render(
      <TalvyProvider client={client} views={views}>
        <TalvyCard card={firstCard} onCardChange={onCardChange} />
      </TalvyProvider>,
    );

    expect(screen.getByTestId("card-count").textContent).toBe("2");

    rerender(
      <TalvyProvider client={client} views={views}>
        <TalvyCard card={secondCard} onCardChange={onCardChange} />
      </TalvyProvider>,
    );

    expect(screen.getByTestId("card-count").textContent).toBe("1");
    expect(onCardChange).not.toHaveBeenCalled();
  });

  describe("when a parent renders again with the same card", () => {
    const confirmation: NonNullable<WireCard["pendingConfirmation"]> = {
      confirmationId: "conf-7",
      entity: "invoices",
      action: "approve",
      summary: "Approve invoice inv-1",
      ids: ["inv-1"],
      total: 250,
      expiresAt: "2026-12-22T03:00:00.000Z",
    };
    const filteredCard = makeCard({
      query: { status: "pending", vendor: "Globex" },
      rows: [{ id: "inv-2", vendor: "Globex", amount: 500 }],
      ids: ["inv-2"],
      total: 500,
      count: 1,
    });
    const approvedCard = makeCard({ rows: [], ids: [], total: 0, count: 0 });

    const transport = () =>
      makeMockTransport({
        query: vi.fn(async () => ({ card: filteredCard, sqlQueries: 1 })),
        act: vi.fn(async () => ({
          result: { status: "awaiting_human_confirmation" as const, done: false as const, confirmation },
          sqlQueries: 1,
        })),
        confirm: vi.fn(async () => ({
          result: {
            status: "executed" as const,
            done: true as const,
            receiptId: "rcpt-7",
            entity: "invoices",
            action: "approve",
            ids: ["inv-1"],
            total: 250,
          },
          card: approvedCard,
          sqlQueries: 1,
        })),
      });

    function InvoicesView({ card, patchQuery, runAction, confirmAction }: EntityViewProps) {
      const pending = card.pendingConfirmation;
      return (
        <section>
          <output>{card.rows.map((row) => String(row["vendor"])).join(",") || "empty"}</output>
          <button onClick={() => void patchQuery({ vendor: "Globex" })}>Filter</button>
          <button onClick={() => void runAction("approve", { ids: ["inv-1"] })}>Approve</button>
          {pending !== undefined && (
            <button onClick={() => void confirmAction(pending.confirmationId)}>Confirm</button>
          )}
        </section>
      );
    }
    const views = [defineEntityView("invoices", InvoicesView)];

    // Chats parse the card again on every render. A history that was loaded from a jsonb column also comes back with
    // its keys in another order.
    const reorderKeys = (value: unknown): unknown => {
      if (Array.isArray(value)) return value.map(reorderKeys);
      if (typeof value !== "object" || value === null) return value;
      return Object.fromEntries(
        Object.entries(value).reverse().map(([key, entry]) => [key, reorderKeys(entry)]),
      );
    };
    const copies: Readonly<Record<string, (card: WireCard) => WireCard>> = {
      "an equal copy": (card) => structuredClone(card),
      "a copy with its keys in another order": (card) => cardDescriptorSchema.parse(reorderKeys(card)),
    };

    const click = (name: string) => fireEvent.click(screen.getByRole("button", { name }));
    const shown = () => screen.getByRole("status").textContent;

    it.each(Object.entries(copies))("keeps the active filter, given %s", async (_name, copy) => {
      const client = createTalvyClient({ transport: transport() });
      const chat = (card: WireCard) => (
        <TalvyProvider client={client} views={views}>
          <TalvyCard card={card} />
        </TalvyProvider>
      );
      const { rerender } = render(chat(makeCard()));
      click("Filter");
      await waitFor(() => expect(shown()).toBe("Globex"));

      rerender(chat(copy(makeCard())));
      expect(shown()).toBe("Globex");
    });

    it("keeps a waiting Confirm button and a finished approval", async () => {
      const client = createTalvyClient({ transport: transport() });
      const chat = () => (
        <TalvyProvider client={client} views={views}>
          <TalvyCard card={makeCard()} />
        </TalvyProvider>
      );
      const { rerender } = render(chat());
      click("Approve");
      await screen.findByRole("button", { name: "Confirm" });

      rerender(chat());
      click("Confirm");
      await waitFor(() => expect(shown()).toBe("empty"));

      rerender(chat());
      expect(shown()).toBe("empty");
      expect(screen.queryByRole("button", { name: "Confirm" })).toBeNull();
    });

    it("keeps an approval that was finished in the built-in table", async () => {
      const client = createTalvyClient({ transport: transport() });
      const chat = () => (
        <TalvyProvider client={client}>
          <TalvyCard card={makeCard({ pendingConfirmation: confirmation })} />
        </TalvyProvider>
      );
      const { container, rerender } = render(chat());
      const table = () => container.querySelector("talvy-card")?.shadowRoot;
      container.querySelector("talvy-card")?.setAttribute("inline-confirm", "");
      table()?.querySelector<HTMLButtonElement>("[data-talvy-confirm]")?.click();
      await waitFor(() => expect(table()?.textContent).toContain("No records found."));

      rerender(chat());
      expect(table()?.textContent).toContain("No records found.");
      expect(table()?.querySelector("[data-talvy-confirm]")).toBeNull();
    });

    it("keeps the active filter when the provider gets a new client", async () => {
      const chat = () => (
        <TalvyProvider client={createTalvyClient({ transport: transport() })} views={views}>
          <TalvyCard card={makeCard()} />
        </TalvyProvider>
      );
      const { rerender } = render(chat());
      click("Filter");
      await waitFor(() => expect(shown()).toBe("Globex"));

      rerender(chat());
      expect(shown()).toBe("Globex");
    });
  });

  it("throws a clear error when useTalvy is called outside TalvyProvider", () => {
    const consoleErrorSpy = vi
      .spyOn(console, "error")
      .mockImplementation(() => {});

    function OrphanConsumer() {
      useTalvy();
      return null;
    }

    expect(() => render(<OrphanConsumer />)).toThrow(
      "useTalvy must be used within a <TalvyProvider>.",
    );

    consoleErrorSpy.mockRestore();
  });
});
