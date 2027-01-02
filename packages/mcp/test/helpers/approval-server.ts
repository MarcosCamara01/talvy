import { createMemorySessionStore, createTalvyRuntime, defineStandaloneAction, TalvyError } from "@talvy/core";
import { startTalvyMcpStdio } from "@talvy/mcp";
import { z } from "zod";

const ctx = { tenantId: "a", userId: "alice", sessionId: "s", roles: [] };
const store = createMemorySessionStore();
let confirmationId: string | undefined;
let executions = 0;
const runtime = createTalvyRuntime({
  entities: [],
  store: {
    ...store,
    async createConfirmation(key, input) {
      const record = await store.createConfirmation(key, input);
      confirmationId = record.confirmationId;
      return record;
    },
  },
  actions: {
    send: defineStandaloneAction({
      risk: "irreversible",
      params: {},
      authorize: () => true,
      summarize: () => "Send the invoice",
      execute: async () => ({ sent: ++executions }),
    }),
  },
});

const { server } = await startTalvyMcpStdio({
  name: "billing", version: "1", runtime, resolveContext: () => ctx,
  ...(process.argv.includes("--forms")
    ? { approvalUrl: (id) => `/approvals/${encodeURIComponent(id)}` }
    : {}),
});

// The client needs to observe the child process's store even when the tool call timed out.
server.registerTool("test_state", {
  inputSchema: { op: z.enum(["inspect", "confirm", "cancel"]).default("inspect") },
}, async ({ op }) => {
  if (!confirmationId) throw new Error("No confirmation staged");
  let errorCode: string | undefined;
  let receiptId: string | undefined;
  if (op === "confirm") {
    try {
      const outcome = await runtime.confirmAction(ctx, confirmationId);
      if (outcome.status === "executed") receiptId = outcome.receiptId;
    } catch (error) {
      if (!(error instanceof TalvyError)) throw error;
      errorCode = error.code;
    }
  } else if (op === "cancel") {
    await runtime.cancelConfirmation(ctx, confirmationId);
  }
  return { content: [], structuredContent: { confirmationId, executions, errorCode, receiptId } };
});
