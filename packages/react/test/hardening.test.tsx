// @vitest-environment jsdom
import {
  createTalvyClient,
  type TalvyClient,
  type TalvyClientSnapshot,
  type TalvyClientTransport,
  type TalvyQueryResponse,
} from "@talvy/client";
import type { CardDescriptor, UiState } from "@talvy/core/client";
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor } from "@testing-library/react";
import { StrictMode, type ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  TalvyCard,
  TalvyProvider,
  defineEntityView,
  useAgentState,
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
    ],
    ids: ["inv-1"],
    total: 250,
    aggregate: { kind: "sum", field: "amount" },
    count: 1,
    ref: "ref-1",
    ...overrides,
  };
}

function makeMockTransport(
  overrides: Partial<TalvyClientTransport> = {},
): TalvyClientTransport {
  return {
    query: vi.fn(async () => ({ card: makeCard(), sqlQueries: 1 })),
    act: vi.fn(async () => ({
      result: {
        status: "executed" as const,
        done: true as const,
        receiptId: "rcpt-1",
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
        receiptId: "rcpt-confirm",
        entity: "invoices",
        action: "approve",
        ids: ["inv-1"],
        total: 250,
      },
      sqlQueries: 1,
    })),
    getState: vi.fn(async () => ({ state: {} })),
    ...overrides,
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("@talvy/react untrusted payload hardening", () => {
  it("neutralizes javascript:, vbscript:, and data: URLs in card rows while preserving safe URLs and prose", () => {
    const client = createTalvyClient({ transport: makeMockTransport() });
    let capturedCard: CardDescriptor | null = null;

    function CaptureView({ card }: EntityViewProps) {
      capturedCard = card;
      return <div data-testid="captured">{card.rows.length}</div>;
    }

    const untrustedCard = makeCard({
      rows: [
        {
          id: "inv-1",
          jsUrl: "  JaVa\tScRiPt:alert(1)",
          vbUrl: "vbscript:msgbox(1)",
          dataHtml: "data:text/html,<script>alert(1)</script>",
          dataSvg: "data:image/svg+xml;base64,PHN2Zz4=",
          safeUrl: "https://example.com/invoices/1",
          relativeUrl: "/invoices/1",
          prose: "Data: revenue grew, costs fell",
        },
      ],
    });

    render(
      <TalvyProvider client={client} views={[defineEntityView("invoices", CaptureView)]}>
        <TalvyCard card={untrustedCard} />
      </TalvyProvider>,
    );

    expect(capturedCard).not.toBeNull();
    const row = capturedCard!.rows[0] as Record<string, unknown>;
    expect(row["jsUrl"]).toBe("");
    expect(row["vbUrl"]).toBe("");
    expect(row["dataHtml"]).toBe("");
    expect(row["dataSvg"]).toBe("");
    expect(row["safeUrl"]).toBe("https://example.com/invoices/1");
    expect(row["relativeUrl"]).toBe("/invoices/1");
    expect(row["prose"]).toBe("Data: revenue grew, costs fell");
  });

  it("strips __proto__, constructor, and prototype keys recursively from untrusted card payloads", () => {
    const client = createTalvyClient({ transport: makeMockTransport() });
    let capturedCard: CardDescriptor | null = null;

    function CaptureView({ card }: EntityViewProps) {
      capturedCard = card;
      return <div data-testid="proto-safe">{card.rows.length}</div>;
    }

    const untrustedRow = JSON.parse(
      '{"id":"inv-1","__proto__":{"polluted":true},"constructor":{"bad":1},"prototype":{"bad":2},"nested":{"__proto__":{"deep":true},"ok":"yes"}}',
    ) as Record<string, unknown>;

    render(
      <TalvyProvider client={client} views={[defineEntityView("invoices", CaptureView)]}>
        <TalvyCard card={makeCard({ rows: [untrustedRow] })} />
      </TalvyProvider>,
    );

    expect(({} as Record<string, unknown>)["polluted"]).toBeUndefined();
    expect(capturedCard).not.toBeNull();
    const row = capturedCard!.rows[0] as Record<string, unknown>;
    expect(Object.prototype.hasOwnProperty.call(row, "__proto__")).toBe(false);
    expect(Object.prototype.hasOwnProperty.call(row, "constructor")).toBe(false);
    expect(Object.prototype.hasOwnProperty.call(row, "prototype")).toBe(false);
    const nested = row["nested"] as Record<string, unknown>;
    expect(Object.prototype.hasOwnProperty.call(nested, "__proto__")).toBe(false);
    expect(nested["ok"]).toBe("yes");
  });

  it("handles deeply nested objects, circular references, and huge strings without crashing", () => {
    const client = createTalvyClient({ transport: makeMockTransport() });
    let capturedCard: CardDescriptor | null = null;

    function CaptureView({ card }: EntityViewProps) {
      capturedCard = card;
      return <div data-testid="deep-safe">{card.rows.length}</div>;
    }

    let deep: Record<string, unknown> = { leaf: "ok" };
    for (let i = 0; i < 4000; i += 1) {
      deep = { child: deep };
    }
    const cyclic: Record<string, unknown> = { label: "cycle" };
    cyclic["self"] = cyclic;

    const hugeString = "x".repeat(200_000);
    const untrustedCard = makeCard({
      rows: [{ id: "inv-1", deep, cyclic, hugeString }],
    });

    expect(() =>
      render(
        <TalvyProvider client={client} views={[defineEntityView("invoices", CaptureView)]}>
          <TalvyCard card={untrustedCard} />
        </TalvyProvider>,
      ),
    ).not.toThrow();

    expect(capturedCard).not.toBeNull();
    const row = capturedCard!.rows[0] as Record<string, unknown>;
    expect(typeof row["hugeString"]).toBe("string");
    expect((row["hugeString"] as string).length).toBeLessThanOrEqual(65_536);
  });

  it("strips Unicode bidi override and unmatched isolate control characters from confirmation prompts and labels", () => {
    const client = createTalvyClient({ transport: makeMockTransport() });
    let capturedCard: CardDescriptor | null = null;

    function CaptureView({ card }: EntityViewProps) {
      capturedCard = card;
      return (
        <div data-testid="summary">{card.pendingConfirmation?.summary ?? ""}</div>
      );
    }

    const bidiCard = makeCard({
      entity: "invoices\u202E",
      rows: [{ id: "inv-1", vendor: "Acme \u202E100\u202C \u2067open" }],
      pendingConfirmation: {
        confirmationId: "conf-bidi",
        entity: "invoices\u202E",
        action: "wire\u202E",
        summary: "Transfer \u202E001$\u202C to \u2066Alice\u2069 and \u2067unmatched",
        ids: ["inv-1"],
        total: 100,
        expiresAt: "2099-01-01T00:00:00.000Z",
      },
    });

    render(
      <TalvyProvider client={client} views={[defineEntityView("invoices", CaptureView)]}>
        <TalvyCard card={bidiCard} />
      </TalvyProvider>,
    );

    expect(capturedCard).not.toBeNull();
    expect(capturedCard!.entity).toBe("invoices");
    expect(capturedCard!.pendingConfirmation?.action).toBe("wire");
    expect(capturedCard!.pendingConfirmation?.summary).toBe(
      "Transfer 001$ to \u2066Alice\u2069 and unmatched",
    );
    expect((capturedCard!.rows[0] as Record<string, unknown>)["vendor"]).toBe(
      "Acme 100 open",
    );
  });
});

describe("@talvy/react concurrency and race condition hardening", () => {
  it("deduplicates rapid double-clicks on Approve and Confirm in TalvyCard", async () => {
    const actGate = deferred<Awaited<ReturnType<TalvyClientTransport["act"]>>>();
    const confirmGate = deferred<Awaited<ReturnType<TalvyClientTransport["confirm"]>>>();
    const actMock = vi.fn(() => actGate.promise);
    const confirmMock = vi.fn(() => confirmGate.promise);
    const client = createTalvyClient({
      transport: makeMockTransport({ act: actMock, confirm: confirmMock }),
    });

    const cardWithConfirmation = makeCard({
      pendingConfirmation: {
        confirmationId: "conf-dup",
        entity: "invoices",
        action: "approve",
        summary: "Approve invoice",
        ids: ["inv-1"],
        total: 250,
        expiresAt: "2099-01-01T00:00:00.000Z",
      },
    });

    function ActionsView({ runAction, confirmAction }: EntityViewProps) {
      return (
        <div>
          <button
            type="button"
            onClick={() => {
              void runAction("approve", { ids: ["inv-1"] });
            }}
          >
            Approve
          </button>
          <button
            type="button"
            onClick={() => {
              void confirmAction("conf-dup");
            }}
          >
            Confirm
          </button>
        </div>
      );
    }

    render(
      <TalvyProvider client={client} views={[defineEntityView("invoices", ActionsView)]}>
        <TalvyCard card={cardWithConfirmation} />
      </TalvyProvider>,
    );

    const approveBtn = screen.getByRole("button", { name: "Approve" });
    fireEvent.click(approveBtn);
    fireEvent.click(approveBtn);
    expect(actMock).toHaveBeenCalledTimes(1);

    const confirmBtn = screen.getByRole("button", { name: "Confirm" });
    fireEvent.click(confirmBtn);
    fireEvent.click(confirmBtn);
    expect(confirmMock).toHaveBeenCalledTimes(1);

    actGate.resolve({
      result: {
        status: "executed",
        done: true,
        receiptId: "rcpt-act",
        entity: "invoices",
        action: "approve",
        ids: ["inv-1"],
      },
      sqlQueries: 1,
    });
    confirmGate.resolve({
      result: {
        status: "executed",
        done: true,
        receiptId: "rcpt-conf",
        entity: "invoices",
        action: "approve",
        ids: ["inv-1"],
      },
      sqlQueries: 1,
    });

    await waitFor(() => {
      expect(client.getSnapshot().telemetry.zeroInferenceActions).toBe(2);
    });
  });

  it("deduplicates concurrent confirmPendingAction calls in TalvyProvider", async () => {
    const gate = deferred<Awaited<ReturnType<TalvyClientTransport["confirm"]>>>();
    const confirmMock = vi.fn(() => gate.promise);
    const client = createTalvyClient({
      transport: makeMockTransport({ confirm: confirmMock }),
    });

    const { result } = renderHook(() => useTalvy(), {
      wrapper: ({ children }: { children: ReactNode }) => (
        <TalvyProvider client={client}>{children}</TalvyProvider>
      ),
    });

    const p1 = result.current.confirmPendingAction("conf-ctx");
    const p2 = result.current.confirmPendingAction("conf-ctx");
    expect(confirmMock).toHaveBeenCalledTimes(1);

    gate.resolve({
      result: {
        status: "executed",
        done: true,
        receiptId: "rcpt-ctx",
        entity: "invoices",
        action: "approve",
        ids: ["inv-1"],
      },
      sqlQueries: 1,
    });

    await Promise.all([p1, p2]);
    expect(confirmMock).toHaveBeenCalledTimes(1);
  });

  it("prevents stale in-flight responses from overwriting active state after rapid card prop switching", async () => {
    const queryGate = deferred<TalvyQueryResponse>();
    const queryMock = vi.fn(() => queryGate.promise);
    const client = createTalvyClient({
      transport: makeMockTransport({ query: queryMock }),
    });
    const onCardChange = vi.fn<(next: CardDescriptor) => void>();

    function CardView({ card, busy, error, patchQuery }: EntityViewProps) {
      return (
        <div>
          <span data-testid="entity">{card.entity}</span>
          <span data-testid="ref">{card.ref ?? ""}</span>
          <span data-testid="busy">{String(busy)}</span>
          <span data-testid="error">{error ?? ""}</span>
          <button
            type="button"
            onClick={() => {
              void patchQuery({ status: "paid" }).catch(() => undefined);
            }}
          >
            Query
          </button>
        </div>
      );
    }

    const views = [
      defineEntityView("invoices", CardView),
      defineEntityView("orders", CardView),
    ];

    const cardA = makeCard({ entity: "invoices", ref: "ref-A" });
    const cardB = makeCard({
      entity: "orders",
      ref: "ref-B",
      rows: [{ id: "ord-1", vendor: "Initech", amount: 999 }],
      ids: ["ord-1"],
      total: 999,
    });

    const { rerender } = render(
      <TalvyProvider client={client} views={views}>
        <TalvyCard card={cardA} onCardChange={onCardChange} />
      </TalvyProvider>,
    );

    fireEvent.click(screen.getByRole("button", { name: "Query" }));
    expect(screen.getByTestId("busy").textContent).toBe("true");

    rerender(
      <TalvyProvider client={client} views={views}>
        <TalvyCard card={cardB} onCardChange={onCardChange} />
      </TalvyProvider>,
    );

    expect(screen.getByTestId("entity").textContent).toBe("orders");
    expect(screen.getByTestId("ref").textContent).toBe("ref-B");
    expect(screen.getByTestId("busy").textContent).toBe("false");

    await act(async () => {
      queryGate.resolve({
        card: makeCard({ entity: "invoices", ref: "ref-A-stale", rows: [] }),
        sqlQueries: 1,
      });
      await Promise.resolve();
    });

    expect(screen.getByTestId("entity").textContent).toBe("orders");
    expect(screen.getByTestId("ref").textContent).toBe("ref-B");
    expect(screen.getByTestId("busy").textContent).toBe("false");
    expect(onCardChange).not.toHaveBeenCalled();
  });

  it("suppresses onCardChange and cleans up cleanly on unmount and under StrictMode", async () => {
    const queryGate = deferred<TalvyQueryResponse>();
    const client = createTalvyClient({
      transport: makeMockTransport({ query: vi.fn(() => queryGate.promise) }),
    });
    const onCardChange = vi.fn<(next: CardDescriptor) => void>();
    const onTelemetry = vi.fn();

    function CardView({ patchQuery }: EntityViewProps) {
      return (
        <button
          type="button"
          onClick={() => {
            void patchQuery({ status: "paid" }).catch(() => undefined);
          }}
        >
          Filter
        </button>
      );
    }

    const { unmount } = render(
      <StrictMode>
        <TalvyProvider
          client={client}
          views={[defineEntityView("invoices", CardView)]}
          onTelemetry={onTelemetry}
        >
          <TalvyCard card={makeCard()} onCardChange={onCardChange} />
        </TalvyProvider>
      </StrictMode>,
    );

    fireEvent.click(screen.getByRole("button", { name: "Filter" }));
    unmount();

    await act(async () => {
      queryGate.resolve({
        card: makeCard({ ref: "ref-after-unmount" }),
        sqlQueries: 1,
      });
      await Promise.resolve();
    });

    expect(onCardChange).not.toHaveBeenCalled();
    expect(onTelemetry).not.toHaveBeenCalled();
  });

  it("uses updated initialState when TalvyProvider switches endpoint across tenants", () => {
    function StateProbe() {
      const { liveState } = useTalvy();
      return <span data-testid="state">{JSON.stringify(liveState)}</span>;
    }

    const { rerender } = render(
      <TalvyProvider endpoint="/api/tenant-a/talvy" initialState={{ tenant: "a" }}>
        <StateProbe />
      </TalvyProvider>,
    );
    expect(screen.getByTestId("state").textContent).toBe('{"tenant":"a"}');

    rerender(
      <TalvyProvider endpoint="/api/tenant-b/talvy" initialState={{ tenant: "b" }}>
        <StateProbe />
      </TalvyProvider>,
    );
    expect(screen.getByTestId("state").textContent).toBe('{"tenant":"b"}');
  });
});

describe("@talvy/react useAgentState hardening", () => {
  function createMockUiStateClient(initial: UiState = {}) {
    const stored: Record<string, unknown> = { ...initial };
    const getUiState = vi.fn(async () => ({ uiState: { ...stored } }));
    const setUiState = vi.fn(async ({ key, value }: { key: string; value?: unknown }) => {
      if (value === undefined) {
        delete stored[key];
      } else {
        stored[key] = value;
      }
      return { uiState: { ...stored } };
    });
    const client = createTalvyClient({
      transport: makeMockTransport({ getUiState, setUiState }),
    });
    return { client, getUiState, setUiState };
  }

  it("handles malformed server snapshots without crashing and rejects non-JSON values when initialValue is null", () => {
    const badSnapshots: unknown[] = [
      null,
      undefined,
      "corrupt",
      [1, 2, 3],
      { badNum: Number.NaN, badFn: () => "x" },
    ];

    for (const uiState of badSnapshots) {
      const cachedSnapshot: TalvyClientSnapshot = {
        telemetry: {
          llmInferences: 0,
          llmTokens: 0,
          zeroInferenceActions: 0,
          sqlQueries: 0,
          lastEventAt: null,
        },
        liveState: null,
        uiState: uiState as UiState,
        uiStateLoaded: true,
      };
      const malformedClient: TalvyClient = {
        ...createTalvyClient({ transport: makeMockTransport() }),
        getSnapshot: () => cachedSnapshot,
      };

      const { result, unmount } = renderHook(() => useAgentState<unknown>("badFn", null), {
        wrapper: ({ children }: { children: ReactNode }) => (
          <TalvyProvider client={malformedClient}>{children}</TalvyProvider>
        ),
      });
      expect(result.current[0]).toBeNull();
      unmount();

      const numHook = renderHook(() => useAgentState<number>("badNum", 7), {
        wrapper: ({ children }: { children: ReactNode }) => (
          <TalvyProvider client={malformedClient}>{children}</TalvyProvider>
        ),
      });
      expect(numHook.result.current[0]).toBe(7);
      numHook.unmount();
    }
  });

  it("prevents a stale rejected write from overwriting a newer successful write", async () => {
    const firstWrite = deferred<{ uiState: UiState }>();
    const secondWrite = deferred<{ uiState: UiState }>();
    const setUiState = vi
      .fn()
      .mockReturnValueOnce(firstWrite.promise)
      .mockReturnValueOnce(secondWrite.promise);

    const cachedSnapshot: TalvyClientSnapshot = {
      telemetry: {
        llmInferences: 0,
        llmTokens: 0,
        zeroInferenceActions: 0,
        sqlQueries: 0,
        lastEventAt: null,
      },
      liveState: null,
      uiState: { size: 1 },
      uiStateLoaded: true,
    };
    const client: TalvyClient = {
      ...createTalvyClient({ transport: makeMockTransport() }),
      getSnapshot: () => cachedSnapshot,
      setUiState: vi.fn((_k: string, _v: unknown) =>
        setUiState().then(() => undefined),
      ),
    };

    const { result } = renderHook(() => useAgentState("size", 0), {
      wrapper: ({ children }: { children: ReactNode }) => (
        <TalvyProvider client={client}>{children}</TalvyProvider>
      ),
    });

    act(() => {
      result.current[1](10);
      result.current[1](20);
    });

    await act(async () => {
      secondWrite.resolve({ uiState: { size: 20 } });
      await Promise.resolve();
    });
    expect(result.current[2].error).toBeNull();

    await act(async () => {
      firstWrite.reject(new Error("stale failure"));
      await Promise.resolve();
    });
    expect(result.current[2].error).toBeNull();
  });

  it("isolates state cleanly when switching client across tenants and remains resilient under StrictMode", async () => {
    const loadA = deferred<{ uiState: UiState }>();
    const tenantA = createMockUiStateClient();
    tenantA.getUiState.mockReturnValueOnce(loadA.promise);

    const tenantB = createMockUiStateClient({ selected: ["b-1"] });

    let activeClient: TalvyClient = tenantA.client;
    const { result, rerender } = renderHook(
      () => useAgentState<string[]>("selected", []),
      {
        wrapper: ({ children }: { children: ReactNode }) => (
          <StrictMode>
            <TalvyProvider client={activeClient}>{children}</TalvyProvider>
          </StrictMode>
        ),
      },
    );

    expect(tenantA.getUiState).toHaveBeenCalledTimes(1);

    activeClient = tenantB.client;
    rerender();

    await waitFor(() => {
      expect(result.current[0]).toEqual(["b-1"]);
      expect(result.current[2]).toEqual({ isLoading: false, error: null });
    });

    await act(async () => {
      loadA.reject(new Error("tenant A expired"));
      await Promise.resolve();
    });

    expect(result.current[0]).toEqual(["b-1"]);
    expect(result.current[2]).toEqual({ isLoading: false, error: null });
  });
});
