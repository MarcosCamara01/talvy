import { describe, expect, it, vi } from "vitest";
import { MAX_UI_STATE_VALUE_BYTES, TalvyError, type UiState } from "@talvy/core/client";
import type { TalvyUiStateRequest } from "../src/protocol.js";
import { createTalvyClient, type TalvyClientTransport } from "../src/rpc.js";

interface HeldRequest {
  readonly request: TalvyUiStateRequest | "load";
  readonly answer: (uiState: UiState) => void;
  readonly fail: (error: Error) => void;
}

const unused = async (): Promise<never> => {
  throw new Error("Not used by these tests");
};

/** A client whose requests wait until the test answers them, in the order the test chooses. */
function createHeldClient() {
  const sent: HeldRequest[] = [];
  const hold = (request: HeldRequest["request"]) =>
    new Promise<{ uiState: UiState }>((resolve, reject) => {
      sent.push({ request, answer: (uiState) => resolve({ uiState }), fail: reject });
    });
  const transport: TalvyClientTransport = {
    query: unused,
    act: unused,
    confirm: unused,
    getState: unused,
    getUiState: () => hold("load"),
    setUiState: (request) => hold(request),
  };
  const client = createTalvyClient({ transport });
  return {
    client,
    sent,
    requests: () => sent.map(({ request }) => request),
    uiState: () => client.getSnapshot().uiState,
    isLoaded: () => client.getSnapshot().uiStateLoaded,
    telemetry: () => client.getSnapshot().telemetry,
  };
}

const settle = async () => {
  await new Promise((resolve) => setTimeout(resolve, 0));
};

describe("client.setUiState", () => {
  it.each(["__proto__", "constructor", "prototype"])("rejects reserved state key %s before publishing", async (key) => {
    const { client, sent, uiState } = createHeldClient();
    const write = client.setUiState(key, { bad: true });
    sent[0]?.answer({});
    await expect(write).rejects.toMatchObject({ code: "INVALID_INPUT" });
    expect(sent).toHaveLength(0);
    expect(uiState()).toEqual({});
  });

  it("skips reserved keys in a stored snapshot", async () => {
    const { client, sent } = createHeldClient();
    const loading = client.getUiState();
    sent[0]?.answer(JSON.parse('{"__proto__":{"bad":1},"constructor":1,"prototype":2,"size":42}'));
    expect(await loading).toEqual({ size: 42 });
  });

  it("shows the value at once and resolves when the server stored it", async () => {
    const { client, sent, requests, uiState, telemetry } = createHeldClient();
    expect(uiState()).toEqual({});
    const onStored = vi.fn();
    const write = client.setUiState("selected", [3]).then(onStored);

    expect(uiState()).toEqual({ selected: [3] });
    expect(requests()).toEqual([{ key: "selected", value: [3] }]);
    await settle();
    expect(onStored).not.toHaveBeenCalled();
    expect(telemetry().zeroInferenceActions).toBe(0);

    sent[0]?.answer({ selected: [3], size: 43 });
    await write;
    expect(uiState()).toEqual({ selected: [3], size: 43 });
    expect(telemetry()).toMatchObject({ zeroInferenceActions: 1, llmInferences: 0 });
  });

  it("sends one request at a time per key, and only the newest value after it", async () => {
    const { client, sent, requests, uiState } = createHeldClient();
    const writes = [[1], [1, 2], [1, 2, 3], [1, 2, 3, 4]].map((ids) => client.setUiState("selected", ids));
    expect(uiState()).toEqual({ selected: [1, 2, 3, 4] });
    expect(sent).toHaveLength(1);

    sent[0]?.answer({ selected: [1] });
    await settle();
    expect(uiState()).toEqual({ selected: [1, 2, 3, 4] });
    expect(requests()).toEqual([
      { key: "selected", value: [1] },
      { key: "selected", value: [1, 2, 3, 4] },
    ]);

    sent[1]?.answer({ selected: [1, 2, 3, 4] });
    await Promise.all(writes);
    expect(sent).toHaveLength(2);
  });

  it("returns to the last stored value and rejects when the write fails", async () => {
    const { client, sent, uiState, telemetry } = createHeldClient();
    const first = client.setUiState("size", 42);
    sent[0]?.answer({ size: 42, other: 1 });
    await first;

    const second = client.setUiState("size", 43);
    expect(uiState()).toEqual({ size: 43, other: 1 });
    sent[1]?.fail(new TalvyError("FORBIDDEN", "Not allowed"));
    await expect(second).rejects.toMatchObject({ code: "FORBIDDEN" });
    expect(uiState()).toEqual({ size: 42, other: 1 });
    expect(telemetry().zeroInferenceActions).toBe(1);

    const third = client.setUiState("fresh", 1);
    sent[2]?.fail(new Error("offline"));
    await expect(third).rejects.toThrow("offline");
    expect(uiState()).toEqual({ size: 42, other: 1 });
  });

  it("lets a newer value decide when an older request fails", async () => {
    const { client, sent, uiState } = createHeldClient();
    const seen: unknown[] = [];
    const writes = [client.setUiState("size", 42), client.setUiState("size", 43)];
    client.subscribe(() => seen.push(uiState()["size"]));
    sent[0]?.fail(new Error("offline"));
    await settle();
    sent[1]?.answer({ size: 43 });
    await Promise.all(writes);
    expect(uiState()).toEqual({ size: 43 });
    expect(new Set(seen)).toEqual(new Set([43]));
  });

  it("deletes a key when the value is undefined", async () => {
    const { client, sent, requests, uiState } = createHeldClient();
    const write = client.setUiState("size", 42);
    sent[0]?.answer({ size: 42 });
    await write;
    const removal = client.setUiState("size", undefined);
    expect(uiState()).toEqual({});
    expect(requests()[1]).toStrictEqual({ key: "size" });
    sent[1]?.answer({});
    await removal;
    expect(uiState()).toEqual({});
  });

  it("rejects values that cannot be stored without sending them", async () => {
    const { client, sent, uiState } = createHeldClient();
    for (const value of [() => 1, 10n, "a".repeat(MAX_UI_STATE_VALUE_BYTES)]) {
      await expect(client.setUiState("size", value)).rejects.toMatchObject({ code: "INVALID_INPUT" });
    }
    expect(sent).toHaveLength(0);
    expect(uiState()).toEqual({});
  });

  it("keeps its own copy of the value, as JSON", async () => {
    const { client, uiState } = createHeldClient();
    const ids = [1];
    void client.setUiState("selected", { ids, skipped: undefined, at: new Date(0) });
    ids.push(2);
    expect(uiState()).toStrictEqual({ selected: { ids: [1], at: "1970-01-01T00:00:00.000Z" } });
  });
});

describe("answers that arrive out of order", () => {
  it("does not let a slow load undo a write that finished meanwhile", async () => {
    const { client, sent, uiState } = createHeldClient();
    const load = client.getUiState();
    const write = client.setUiState("size", 43);
    sent[1]?.answer({ size: 43, color: "red" });
    await write;
    sent[0]?.answer({ size: 42, color: "red" });
    expect(await load).toEqual({ size: 43, color: "red" });
    expect(uiState()).toEqual({ size: 43, color: "red" });
  });

  it("does not let a slow load bring back a deleted key", async () => {
    const { client, sent, uiState } = createHeldClient();
    const load = client.getUiState();
    const removal = client.setUiState("size", undefined);
    sent[1]?.answer({});
    await removal;
    sent[0]?.answer({ size: 42 });
    await load;
    expect(uiState()).toEqual({});
  });

  it("keeps an unsent value over a load, and falls back to the loaded value if the write fails", async () => {
    const { client, sent, uiState } = createHeldClient();
    const load = client.getUiState();
    const write = client.setUiState("size", 43);
    sent[0]?.answer({ size: 41 });
    await load;
    expect(uiState()).toEqual({ size: 43 });
    sent[1]?.fail(new Error("offline"));
    await expect(write).rejects.toThrow("offline");
    expect(uiState()).toEqual({ size: 41 });
  });

  it("keeps both keys when two writes answer in the other order", async () => {
    const { client, sent, uiState } = createHeldClient();
    const writes = [client.setUiState("a", 1), client.setUiState("b", 2)];
    expect(sent).toHaveLength(2);
    sent[1]?.answer({ a: 1, b: 2 });
    await writes[1];
    sent[0]?.answer({ a: 1 });
    await Promise.all(writes);
    expect(uiState()).toEqual({ a: 1, b: 2 });
  });

  it("takes keys that another tab changed", async () => {
    const { client, sent, uiState } = createHeldClient();
    const load = client.getUiState();
    sent[0]?.answer({ size: 41, color: "red" });
    await load;
    const write = client.setUiState("size", 43);
    sent[1]?.answer({ size: 43, color: "blue" });
    await write;
    expect(uiState()).toEqual({ size: 43, color: "blue" });
  });
});

describe("client.getUiState and flushUiState", () => {
  it("counts as loaded once the server answered, not when a local change shows", async () => {
    const { client, sent, uiState, isLoaded } = createHeldClient();
    expect(isLoaded()).toBe(false);
    const failing = client.setUiState("size", 43);
    expect(uiState()).toEqual({ size: 43 });
    expect(isLoaded()).toBe(false);
    sent[0]?.fail(new Error("offline"));
    await expect(failing).rejects.toThrow("offline");
    expect(isLoaded()).toBe(false);

    const load = client.getUiState();
    sent[1]?.answer({});
    await load;
    expect(isLoaded()).toBe(true);
  });

  it("learns the whole state from the answer to a write", async () => {
    const { client, sent, uiState, isLoaded } = createHeldClient();
    const write = client.setUiState("size", 43);
    sent[0]?.answer({ size: 43, color: "red" });
    await write;
    expect(uiState()).toEqual({ size: 43, color: "red" });
    expect(isLoaded()).toBe(true);
  });

  it("shares one request between callers, and can retry after a failure", async () => {
    const { client, sent } = createHeldClient();
    const loads = [client.getUiState(), client.getUiState()];
    expect(sent).toHaveLength(1);
    sent[0]?.fail(new Error("offline"));
    for (const load of loads) {
      await expect(load).rejects.toThrow("offline");
    }
    const retry = client.getUiState();
    sent[1]?.answer({ size: 43 });
    expect(await retry).toEqual({ size: 43 });
  });

  it("keeps the reference of values that did not change", async () => {
    const { client, sent, uiState } = createHeldClient();
    const load = client.getUiState();
    sent[0]?.answer({ selected: [1, 2], size: 41 });
    await load;
    const before = uiState();
    const write = client.setUiState("size", 43);
    sent[1]?.answer({ selected: [1, 2], size: 43 });
    await write;
    expect(uiState()["selected"]).toBe(before["selected"]);

    const again = client.getUiState();
    sent[2]?.answer({ size: 43, selected: [1, 2] });
    const after = uiState();
    await again;
    expect(uiState()["selected"]).toBe(after["selected"]);
  });

  it("flush waits for every pending write, including newer ones, and never rejects", async () => {
    const { client, sent } = createHeldClient();
    await client.flushUiState();

    const failing = client.setUiState("a", 1);
    const settled = expect(failing).rejects.toThrow("offline");
    void client.setUiState("b", 1);
    void client.setUiState("b", 2);
    const onFlushed = vi.fn();
    const flushed = client.flushUiState().then(onFlushed);

    sent[0]?.fail(new Error("offline"));
    sent[1]?.answer({ b: 1 });
    await settle();
    void client.setUiState("c", 1);
    sent[2]?.answer({ b: 2 });
    await settle();
    expect(onFlushed).not.toHaveBeenCalled();
    sent[3]?.answer({ b: 2, c: 1 });
    await flushed;
    await settled;
    expect(sent).toHaveLength(4);
  });

  it("says so when the transport has no UI state", async () => {
    const client = createTalvyClient({
      transport: { query: unused, act: unused, confirm: unused, getState: unused },
    });
    await expect(client.getUiState()).rejects.toThrow(/does not implement getUiState/);
    await expect(client.setUiState("size", 43)).rejects.toThrow(/does not implement setUiState/);
    expect(client.getSnapshot()).toMatchObject({ uiState: {}, uiStateLoaded: false });
  });
});

describe("UI state over HTTP", () => {
  it("uses the ui-state route, and lets a write outlive the page", async () => {
    const fetchMock = vi.fn<typeof globalThis.fetch>(async () => Response.json({ uiState: { size: 43 } }));
    const client = createTalvyClient({ fetch: fetchMock, headers: { "X-Tenant": "acme" } });
    await client.getUiState();
    await client.setUiState("size", 43);

    const [load, write] = fetchMock.mock.calls;
    expect(load?.[0]).toBe("/api/talvy/ui-state");
    expect(load?.[1]).toMatchObject({ method: "GET", headers: { "X-Tenant": "acme" } });
    expect(write?.[0]).toBe("/api/talvy/ui-state");
    expect(write?.[1]).toMatchObject({ method: "POST", keepalive: true });
    expect(JSON.parse(String(write?.[1]?.body))).toEqual({ key: "size", value: 43 });
  });

  it("surfaces the server's error and rejects malformed answers", async () => {
    const fetchMock = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(
        Response.json({ error: { code: "INVALID_INPUT", message: "Too many keys", hint: "Delete one" } }, { status: 400 }),
      )
      .mockResolvedValueOnce(Response.json({ state: {} }));
    const client = createTalvyClient({ fetch: fetchMock });
    await expect(client.setUiState("size", 43)).rejects.toMatchObject({ code: "INVALID_INPUT", hint: "Delete one" });
    await expect(client.getUiState()).rejects.toMatchObject({ code: "INTERNAL_ERROR" });
  });
});
