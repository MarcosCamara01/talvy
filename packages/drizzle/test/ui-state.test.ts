import { describe, expect, it } from "vitest";
import { MAX_UI_STATE_KEYS, createLedger, type SessionKey } from "@talvy/core";
import { DIALECTS, useEngine } from "./helpers/engines.js";

let nextSession = 0;
/** Tests share one database per dialect, so each one works in a session of its own. */
const newSession = (): SessionKey => {
  nextSession += 1;
  return { tenantId: "acme", userId: "alice", sessionId: `ui-state-${nextSession}` };
};

describe.each(DIALECTS)("UI state on $dialect", ({ open }) => {
  const engine = useEngine(open, []);

  it("survives a new store on the same database, and stays inside its session", async () => {
    const session = newSession();
    const selection = { ids: [3, 5], label: "Árbol 🌳", nested: { b: 1, a: null } };
    await engine.store.setUiState(session, "products.selected", selection);
    await engine.store.setUiState(session, "size", 43);

    const restarted = engine.openStore();
    const state = await restarted.getUiState(session);
    expect(JSON.stringify(state)).toBe(JSON.stringify({ "products.selected": selection, size: 43 }));

    for (const other of [
      { ...session, tenantId: "globex" },
      { ...session, userId: "bob" },
      { ...session, sessionId: "another" },
    ]) {
      expect(await restarted.getUiState(other)).toEqual({});
      await restarted.setUiState(other, "size", 1);
      await restarted.deleteUiState(other, "products.selected");
    }
    expect(await restarted.getUiState(session)).toEqual({ "products.selected": selection, size: 43 });
  });

  it("replaces and deletes one key without touching the others", async () => {
    const session = newSession();
    await engine.store.setUiState(session, "size", 42);
    await engine.store.setUiState(session, "Size", "separate key");
    expect(await engine.store.setUiState(session, "size", null)).toEqual({ Size: "separate key", size: null });
    expect(await engine.store.deleteUiState(session, "size")).toEqual({ Size: "separate key" });
    expect(await engine.store.deleteUiState(session, "size")).toEqual({ Size: "separate key" });
  });

  it("enforces the key limit, also when requests arrive together", async () => {
    const session = newSession();
    const writes = await Promise.allSettled(
      Array.from({ length: MAX_UI_STATE_KEYS + 4 }, (_, index) =>
        engine.openStore().setUiState(session, `key${index}`, index),
      ),
    );
    const stored = Object.keys(await engine.store.getUiState(session));
    expect(stored.length).toBeLessThanOrEqual(MAX_UI_STATE_KEYS);
    expect(stored).toHaveLength(writes.filter((write) => write.status === "fulfilled").length);

    for (let index = stored.length; index < MAX_UI_STATE_KEYS; index += 1) {
      await engine.store.setUiState(session, `fill${index}`, index);
    }
    await expect(engine.store.setUiState(session, "extra", 1)).rejects.toMatchObject({ code: "INVALID_INPUT" });
    expect(Object.keys(await engine.store.getUiState(session))).toHaveLength(MAX_UI_STATE_KEYS);
  });

  it("reaches the prompt and survives compaction into the stored milestone", async () => {
    const session = newSession();
    const chat = async (userMessage: string) => {
      const ledger = createLedger(engine.openStore(), { compactionTurnInterval: 2 });
      const built = await ledger.buildPrompt({ key: session, systemPrompt: "Static", userMessage });
      await ledger.recordTurn({
        key: session,
        userMessage,
        renderedUserMessage: built.renderedUserMessage,
        assistantText: "ok",
      });
      return built;
    };

    await engine.store.setUiState(session, "products.selected", [3, 5]);
    expect((await chat("Add these to cart")).renderedUserMessage).toContain('{"products.selected":[3,5]}');
    expect((await chat("And now?")).renderedUserMessage).toBe("And now?");

    const compacted = await chat("Third");
    expect(compacted.compacted).toBe(true);
    expect(compacted.messages[1]?.content).toContain('"uiState":{"products.selected":[3,5]}');
    expect(compacted.renderedUserMessage).toBe("Third");
    expect((await engine.openStore().getOrCreateSession(session)).milestone?.uiState).toEqual({
      "products.selected": [3, 5],
    });
  });
});
