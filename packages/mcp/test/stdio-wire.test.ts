import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { ElicitRequestSchema, ErrorCode, type ClientCapabilities, type ElicitResult } from "@modelcontextprotocol/sdk/types.js";
import { expect, it, onTestFinished, vi } from "vitest";
import { z } from "zod";

const send = { name: "talvy_act", arguments: { action: "send" } };
const yes = { action: "accept", content: { approve: true } } satisfies ElicitResult;
const formCapabilities: ClientCapabilities = { elicitation: { form: {} } };

async function open(
  answer: () => Promise<ElicitResult>,
  options: { forms?: boolean; capabilities?: ClientCapabilities } = {},
) {
  const { forms = true, capabilities = formCapabilities } = options;
  const client = new Client({ name: "test", version: "1" }, { capabilities });
  const prompt = vi.fn(answer);
  if (capabilities.elicitation !== undefined) {
    client.setRequestHandler(ElicitRequestSchema, async (request) => {
      expect(request.params).toMatchObject({
        mode: "form",
        message: expect.stringContaining("Send the invoice"),
        requestedSchema: {
          properties: { approve: { type: "boolean", default: false } },
          required: ["approve"],
        },
      });
      return prompt();
    });
  }
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [
      "--experimental-strip-types", "--no-warnings", fileURLToPath(new URL("./helpers/approval-server.ts", import.meta.url)),
      ...(forms ? ["--forms"] : []),
    ],
  });
  onTestFinished(() => client.close());
  await client.connect(transport);

  async function state(op: "inspect" | "confirm" | "cancel" = "inspect") {
    const probe = await client.callTool({ name: "test_state", arguments: { op } });
    const data = z.object({
      confirmationId: z.string().min(1),
      executions: z.number(),
      errorCode: z.string().optional(),
      receiptId: z.string().optional(),
    }).parse(probe.structuredContent);
    const check = await client.callTool({ name: "talvy_check", arguments: { confirmationId: data.confirmationId } });
    expect(check.isError).not.toBe(true);
    return { ...data, report: check.structuredContent };
  }
  return { client, transport, prompt, state };
}

it("executes a valid form once and reports the same receipt on stdio", async () => {
  const { client, prompt, state } = await open(async () => yes);
  const result = await client.callTool(send);
  expect(prompt).toHaveBeenCalledOnce();
  const { receiptId } = z.object({ receiptId: z.string().startsWith("rcpt_") }).parse(result.structuredContent);
  expect(result.structuredContent).toMatchObject({ status: "executed", done: true, data: { sent: 1 } });
  expect(await state("confirm")).toMatchObject({
    executions: 1, errorCode: "CONFIRMATION_CONSUMED", report: { status: "executed", receiptId },
  });
});

it.each([
  { action: "decline" },
  { action: "cancel" },
  { action: "accept", content: { approve: false } },
] satisfies ElicitResult[])("closes a refused form on $action", async (answer) => {
  const { client, state } = await open(async () => answer);
  const result = await client.callTool(send);
  const { confirmationId, executions, errorCode, report } = await state("confirm");
  expect(result.structuredContent).toMatchObject({ status: "refused", confirmationId });
  expect(report).toMatchObject({ status: "refused", confirmationId });
  expect(errorCode).toBe("CONFIRMATION_INVALID");
  expect(executions).toBe(0);
});

it.each([
  { reason: "missing content", answer: { action: "accept" } },
  { reason: "missing required field", answer: { action: "accept", content: {} } },
  { reason: "wrong type", answer: { action: "accept", content: { approve: "true" } } },
  { reason: "extra field", answer: { action: "accept", content: { approve: true, extra: true } } },
  { reason: "malformed content", answer: { action: "accept", content: { approve: ["true"] } } },
  { reason: "client error", answer: undefined },
] satisfies { reason: string; answer: ElicitResult | undefined }[])(
  "leaves the confirmation pending on $reason", async ({ answer }) => {
    const { client, prompt, state } = await open(async () => {
      if (!answer) throw new Error("private client diagnostic");
      return answer;
    });
    const result = await client.callTool(send);
    expect(prompt).toHaveBeenCalledOnce();
    const { confirmationId, executions, report } = await state();
    expect(executions).toBe(0);
    expect(report).toMatchObject({ status: "waiting", confirmationId });
    expect(result.structuredContent).toMatchObject({
      status: "awaiting_human_confirmation", done: false, approvalUrl: `/approvals/${confirmationId}`,
    });
    expect(JSON.stringify(result)).not.toContain("private client diagnostic");
  },
);

it.each([
  { label: "no elicitation capability", capabilities: {} },
  { label: "url-only elicitation capability", capabilities: { elicitation: { url: {} } } },
] satisfies { label: string; capabilities: ClientCapabilities }[])(
  "falls back to approvalUrl with single-use approval on stdio ($label)", async ({ capabilities }) => {
    const { client, prompt, state } = await open(async () => yes, { capabilities });
    const result = await client.callTool(send);
    expect(prompt).not.toHaveBeenCalled();
    const { confirmationId, executions, report } = await state();
    expect(executions).toBe(0);
    expect(report).toMatchObject({ status: "waiting", confirmationId });
    expect(result.structuredContent).toMatchObject({
      status: "awaiting_human_confirmation", done: false, approvalUrl: `/approvals/${confirmationId}`,
    });

    const approved = await state("confirm");
    expect(approved).toMatchObject({
      executions: 1,
      receiptId: expect.stringMatching(/^rcpt_/),
      report: { status: "executed", receiptId: approved.receiptId },
    });
    expect(await state("confirm")).toMatchObject({ executions: 1, errorCode: "CONFIRMATION_CONSUMED" });
  },
);

it("preserves refusal on approvalUrl fallback when stdio client lacks elicitation", async () => {
  const { client, prompt, state } = await open(async () => yes, { capabilities: {} });
  const result = await client.callTool(send);
  expect(prompt).not.toHaveBeenCalled();
  const { confirmationId } = await state();
  expect(result.structuredContent).toMatchObject({
    status: "awaiting_human_confirmation", done: false, approvalUrl: `/approvals/${confirmationId}`,
  });

  expect(await state("cancel")).toMatchObject({ executions: 0, report: { status: "refused", confirmationId } });
  expect(await state("confirm")).toMatchObject({ executions: 0, errorCode: "CONFIRMATION_INVALID" });
});

it("does not ask for a form by default even if the client supports it", async () => {
  const { client, prompt, state } = await open(async () => yes, { forms: false });
  const result = await client.callTool(send);
  expect(prompt).not.toHaveBeenCalled();
  expect(result.structuredContent).toMatchObject({ status: "awaiting_human_confirmation", done: false });
  expect(result.structuredContent).not.toHaveProperty("approvalUrl");
  expect(await state()).toMatchObject({ executions: 0, report: { status: "waiting" } });
});

it("ignores a valid form response delivered after the tool call times out", async () => {
  const { client, transport, state } = await open(async () => yes);
  const write = transport.send.bind(transport);
  const delayed = vi.spyOn(transport, "send").mockImplementation(async (message) => {
    if (!("result" in message)) await write(message);
  });
  await expect(client.callTool(send, undefined, { timeout: 500 })).rejects.toMatchObject({ code: ErrorCode.RequestTimeout });
  const reply = delayed.mock.calls.find(([message]) => "result" in message)?.[0];
  if (!reply) throw new Error("The client never received an approval form");
  expect(reply).toMatchObject({ result: yes });
  await write(reply);
  await client.ping();
  expect(await state()).toMatchObject({ executions: 0, report: { status: "waiting" } });
});
