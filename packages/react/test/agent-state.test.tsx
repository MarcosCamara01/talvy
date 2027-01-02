// @vitest-environment jsdom
import {
  createTalvyClient,
  type TalvyClient,
  type TalvyClientTransport,
  type TalvyUiStateRequest,
} from "@talvy/client";
import { TalvyError, type UiState } from "@talvy/core/client";
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor } from "@testing-library/react";
import { useEffect, type ReactNode } from "react";
import { renderToString } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { TalvyProvider, useAgentState, type AgentStateOptions } from "../src/index.js";

const unused = async (): Promise<never> => {
  throw new Error("Not used by these tests");
};

/** An answer that arrives when the test says so. */
function hold<T>() {
  let answer: (value: T) => void = () => undefined;
  let fail: (error: Error) => void = () => undefined;
  const promise = new Promise<T>((resolve, reject) => {
    answer = resolve;
    fail = reject;
  });
  return { promise, answer, fail };
}

/** A client on a server that keeps the UI state in memory. A test can replace either request to hold or fail it. */
function createClient(initial: UiState = {}) {
  const stored: Record<string, unknown> = { ...initial };
  const getUiState = vi.fn(async (): Promise<{ uiState: UiState }> => ({ uiState: { ...stored } }));
  const setUiState = vi.fn(async ({ key, value }: TalvyUiStateRequest): Promise<{ uiState: UiState }> => {
    if (value === undefined) {
      delete stored[key];
    } else {
      stored[key] = value;
    }
    return { uiState: { ...stored } };
  });
  const transport: TalvyClientTransport = {
    query: unused,
    act: unused,
    confirm: unused,
    getState: unused,
    getUiState,
    setUiState,
  };
  return { client: createTalvyClient({ transport }), stored, getUiState, setUiState };
}

function renderAgentState<T>(client: TalvyClient, key: string, initialValue: T, options?: AgentStateOptions<T>) {
  return renderHook((props: { key: string }) => useAgentState(props.key, initialValue, options), {
    initialProps: { key },
    wrapper: ({ children }: { children: ReactNode }) => <TalvyProvider client={client}>{children}</TalvyProvider>,
  });
}

function toggle(ids: readonly number[], id: number): number[] {
  return ids.includes(id) ? ids.filter((other) => other !== id) : [...ids, id];
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("useAgentState", () => {
  it("starts with the initial value, then shows what the session stored, and writes nothing", async () => {
    const { client, getUiState, setUiState } = createClient({ selected: [3] });
    const { result } = renderAgentState(client, "selected", [0]);
    expect(result.current[0]).toEqual([0]);
    expect(result.current[2]).toEqual({ isLoading: true, error: null });

    await waitFor(() => expect(result.current[2]).toEqual({ isLoading: false, error: null }));
    expect(result.current[0]).toEqual([3]);
    expect(getUiState).toHaveBeenCalledTimes(1);
    expect(setUiState).not.toHaveBeenCalled();
  });

  it("keeps the initial value when the session stored nothing", async () => {
    const { client, setUiState } = createClient();
    const { result } = renderAgentState(client, "selected", [0]);
    await waitFor(() => expect(result.current[2].isLoading).toBe(false));
    expect(result.current[0]).toEqual([0]);
    expect(setUiState).not.toHaveBeenCalled();
  });

  it("shows a change at once and stores it without a model call", async () => {
    const { client, stored } = createClient();
    const { result } = renderAgentState<number | null>(client, "size", null);
    await waitFor(() => expect(result.current[2].isLoading).toBe(false));

    act(() => result.current[1](43));
    expect(result.current[0]).toBe(43);
    await waitFor(() => expect(stored).toEqual({ size: 43 }));
    await waitFor(() =>
      expect(client.getSnapshot().telemetry).toMatchObject({ zeroInferenceActions: 1, llmInferences: 0 }),
    );
  });

  it("applies updater functions to the newest value, also within one event", async () => {
    const { client, stored } = createClient({ selected: [1] });
    const { result } = renderAgentState<number[]>(client, "selected", []);
    await waitFor(() => expect(result.current[0]).toEqual([1]));

    act(() => {
      const [, setSelected] = result.current;
      setSelected((ids) => toggle(ids, 2));
      setSelected((ids) => toggle(ids, 3));
      setSelected((ids) => toggle(ids, 1));
    });
    expect(result.current[0]).toEqual([2, 3]);
    await act(() => client.flushUiState());
    expect(stored).toEqual({ selected: [2, 3] });
  });

  it("goes back to the stored value when a write fails, and clears the error on the next change", async () => {
    const { client, setUiState } = createClient({ size: 42 });
    const { result } = renderAgentState(client, "size", 0);
    await waitFor(() => expect(result.current[0]).toBe(42));

    setUiState.mockRejectedValueOnce(new Error("offline"));
    act(() => result.current[1](43));
    expect(result.current[0]).toBe(43);
    await waitFor(() => expect(result.current[2].error).toBe("offline"));
    expect(result.current[0]).toBe(42);

    act(() => result.current[1](44));
    expect(result.current[2].error).toBeNull();
    await act(() => client.flushUiState());
    expect(result.current).toMatchObject([44, expect.any(Function), { isLoading: false, error: null }]);
  });

  it("reports a value that cannot be stored instead of throwing in the event handler", async () => {
    const { client, setUiState } = createClient();
    const { result } = renderAgentState(client, "note", "");
    await waitFor(() => expect(result.current[2].isLoading).toBe(false));
    act(() => result.current[1]("a".repeat(5000)));
    await waitFor(() => expect(result.current[2].error).toMatch(/4096/));
    expect(result.current[0]).toBe("");
    expect(setUiState).not.toHaveBeenCalled();
  });

  it("stops loading when the load fails, and forgets that error once the state arrives", async () => {
    const { client, getUiState } = createClient({ size: 42 });
    getUiState.mockRejectedValueOnce(new Error("offline"));
    const { result } = renderAgentState(client, "size", 0);
    await waitFor(() => expect(result.current[2]).toEqual({ isLoading: false, error: "offline" }));
    expect(result.current[0]).toBe(0);

    await act(() => client.getUiState());
    expect(result.current[0]).toBe(42);
    expect(result.current[2]).toEqual({ isLoading: false, error: null });
  });

  it("stays loading while only a change to another key is known", async () => {
    const { client, getUiState, setUiState } = createClient();
    const load = hold<{ uiState: UiState }>();
    getUiState.mockReturnValueOnce(load.promise);
    setUiState.mockReturnValueOnce(hold<never>().promise);
    const { result } = renderAgentState<number[]>(client, "selected", []);

    act(() => void client.setUiState("size", 43));
    expect(client.getSnapshot().uiState).toEqual({ size: 43 });
    expect(result.current[2].isLoading).toBe(true);

    load.answer({ uiState: { selected: [3] } });
    await waitFor(() => expect(result.current[2].isLoading).toBe(false));
    expect(result.current[0]).toEqual([3]);
  });

  it("stays loading when a change fails before the load ends", async () => {
    const { client, getUiState, setUiState } = createClient();
    const load = hold<{ uiState: UiState }>();
    getUiState.mockReturnValueOnce(load.promise);
    setUiState.mockRejectedValueOnce(new Error("offline"));
    const { result } = renderAgentState<number[]>(client, "selected", []);

    act(() => result.current[1]([4]));
    await waitFor(() => expect(result.current[2]).toEqual({ isLoading: true, error: "offline" }));
    load.answer({ uiState: { selected: [3] } });
    await waitFor(() => expect(result.current[2].isLoading).toBe(false));
    expect(result.current[0]).toEqual([3]);
  });

  it("does not start loading again when the first change follows a failed load", async () => {
    const { client, getUiState, setUiState } = createClient();
    getUiState.mockRejectedValueOnce(new Error("offline"));
    const write = hold<{ uiState: UiState }>();
    setUiState.mockReturnValueOnce(write.promise);
    const { result } = renderAgentState(client, "size", 0);
    await waitFor(() => expect(result.current[2]).toEqual({ isLoading: false, error: "offline" }));

    act(() => result.current[1](43));
    expect(result.current[0]).toBe(43);
    expect(result.current[2].isLoading).toBe(false);
    write.answer({ uiState: { size: 43 } });
    await waitFor(() => expect(result.current[2]).toEqual({ isLoading: false, error: null }));
  });

  it("shares one value and one load between components", async () => {
    const { client, getUiState } = createClient({ selected: [1] });
    function Picker() {
      const [selected, setSelected] = useAgentState<number[]>("selected", []);
      return <button onClick={() => setSelected((ids) => toggle(ids, 2))}>Pick {selected.join()}</button>;
    }
    function Count() {
      const [selected] = useAgentState<number[]>("selected", []);
      return <output>{selected.length}</output>;
    }
    render(
      <TalvyProvider client={client}>
        <Picker />
        <Count />
      </TalvyProvider>,
    );
    await waitFor(() => expect(screen.getByRole("status").textContent).toBe("1"));
    fireEvent.click(screen.getByRole("button", { name: "Pick 1" }));
    expect(screen.getByRole("status").textContent).toBe("2");
    expect(getUiState).toHaveBeenCalledTimes(1);
  });

  it("keeps the identity of the value while it does not change", async () => {
    const { client } = createClient({ selected: [1] });
    const onEffect = vi.fn();
    function Probe() {
      const [selected, setSelected] = useAgentState<number[]>("selected", [], { parse: (value) => [...asIds(value)] });
      const [filters] = useAgentState<Record<string, string>>("filters", {});
      useEffect(() => onEffect("selected", selected), [selected]);
      useEffect(() => onEffect("filters", filters), [filters]);
      useEffect(() => onEffect("setter"), [setSelected]);
      return null;
    }
    render(
      <TalvyProvider client={client}>
        <Probe />
      </TalvyProvider>,
    );
    await waitFor(() => expect(client.getSnapshot().uiStateLoaded).toBe(true));
    await act(() => client.setUiState("size", 43));
    await act(() => client.setUiState("size", 44));
    expect(onEffect.mock.calls.filter(([name]) => name === "selected")).toEqual([
      ["selected", []],
      ["selected", [1]],
    ]);
    expect(onEffect.mock.calls.filter(([name]) => name === "filters")).toHaveLength(1);
    expect(onEffect.mock.calls.filter(([name]) => name === "setter")).toHaveLength(1);
  });

  it("follows the key it is given, and leaves the error of the old key behind", async () => {
    const { client, setUiState } = createClient({ a: 1, b: 2 });
    const { result, rerender } = renderAgentState(client, "a", 0);
    await waitFor(() => expect(result.current[0]).toBe(1));
    setUiState.mockRejectedValueOnce(new Error("offline"));
    act(() => result.current[1](5));
    await waitFor(() => expect(result.current[2].error).toBe("offline"));

    rerender({ key: "b" });
    expect(result.current[0]).toBe(2);
    expect(result.current[2].error).toBeNull();
    rerender({ key: "missing" });
    expect(result.current[0]).toBe(0);
  });

  it("reads only keys that were stored, whatever their name", async () => {
    const { client } = createClient({ a: 1 });
    const { result } = renderAgentState<unknown>(client, "constructor", null);
    await waitFor(() => expect(result.current[2].isLoading).toBe(false));
    expect(result.current[0]).toBeNull();
  });

  it("does not load again for a component that appears later", async () => {
    const { client, getUiState } = createClient({ size: 43 });
    const first = renderAgentState(client, "size", 0);
    await waitFor(() => expect(first.result.current[0]).toBe(43));
    const second = renderAgentState(client, "size", 0);
    expect(second.result.current[0]).toBe(43);
    expect(second.result.current[2].isLoading).toBe(false);
    expect(getUiState).toHaveBeenCalledTimes(1);
  });

  it("renders the initial value on the server, where nothing is known yet", () => {
    const { client, getUiState } = createClient({ selected: [3] });
    function Probe() {
      const [selected, , { isLoading }] = useAgentState<number[]>("selected", []);
      return <button disabled={isLoading}>{selected.length} selected</button>;
    }
    const html = renderToString(
      <TalvyProvider client={client}>
        <Probe />
      </TalvyProvider>,
    );
    expect(html).toContain("disabled");
    expect(html).toMatch(/0.*selected/);
    expect(getUiState).not.toHaveBeenCalled();
  });

  it("hydrates the server's HTML even when the client already knows the state", async () => {
    const { client } = createClient({ selected: [3] });
    function Probe() {
      const [selected] = useAgentState<number[]>("selected", []);
      return <output>{selected.length}</output>;
    }
    const app = (
      <TalvyProvider client={client}>
        <Probe />
      </TalvyProvider>
    );
    const container = document.createElement("div");
    document.body.append(container);
    container.innerHTML = renderToString(app);
    expect(container.textContent).toBe("0");

    await client.getUiState();
    const onRecoverableError = vi.fn();
    render(app, { container, hydrate: true, onRecoverableError });
    await waitFor(() => expect(container.textContent).toBe("1"));
    expect(onRecoverableError).not.toHaveBeenCalled();
  });
});

function asIds(value: unknown): number[] {
  if (!Array.isArray(value) || !value.every((id) => typeof id === "number")) {
    throw new Error("Expected a list of ids");
  }
  return value;
}

describe("useAgentState with a stored value from an older version of the page", () => {
  const cases: readonly { readonly name: string; readonly stored: unknown; readonly initial: unknown }[] = [
    { name: "text instead of a list", stored: "3", initial: [] },
    { name: "an object instead of a list", stored: { 0: 3 }, initial: [] },
    { name: "a list instead of an object", stored: [3], initial: {} },
    { name: "null instead of an object", stored: null, initial: {} },
    { name: "text instead of a number", stored: "3", initial: 0 },
  ];
  it.each(cases)("uses the initial value for $name", async ({ stored, initial }) => {
    const { client } = createClient({ choice: stored });
    const { result } = renderAgentState(client, "choice", initial);
    await waitFor(() => expect(result.current[2].isLoading).toBe(false));
    expect(result.current[0]).toBe(initial);
  });

  it("accepts any stored value when the initial value is null", async () => {
    const { client } = createClient({ size: 43 });
    const { result } = renderAgentState<number | null>(client, "size", null);
    await waitFor(() => expect(result.current[0]).toBe(43));
  });

  it("uses the initial value for anything that parse rejects, also in updater functions", async () => {
    const { client, stored } = createClient({ selected: ["3"] });
    const { result } = renderAgentState<number[]>(client, "selected", [], { parse: asIds });
    await waitFor(() => expect(result.current[2].isLoading).toBe(false));
    expect(result.current[0]).toEqual([]);

    act(() => result.current[1]((ids) => toggle(ids, 4)));
    expect(result.current[0]).toEqual([4]);
    await act(() => client.flushUiState());
    expect(stored).toEqual({ selected: [4] });
  });

  it("degrades gracefully to local state when ui-state returns UNAUTHORIZED on public pages", async () => {
    const getUiState = vi.fn(async () => {
      throw new TalvyError("UNAUTHORIZED", "Authentication required");
    });
    const setUiState = vi.fn(async () => {
      throw new TalvyError("UNAUTHORIZED", "Authentication required");
    });
    const client = createTalvyClient({
      transport: {
        query: unused,
        act: unused,
        confirm: unused,
        getState: unused,
        getUiState,
        setUiState,
      },
    });
    const { result } = renderAgentState(client, "filters", 0);
    await waitFor(() => expect(result.current[2]).toEqual({ isLoading: false, error: null }));
    expect(result.current[0]).toBe(0);

    act(() => {
      result.current[1]((n) => n + 1);
      result.current[1]((n) => n + 2);
    });
    expect(result.current[0]).toBe(3);
    expect(result.current[2]).toEqual({ isLoading: false, error: null });
    expect(setUiState).not.toHaveBeenCalled();
  });
});
