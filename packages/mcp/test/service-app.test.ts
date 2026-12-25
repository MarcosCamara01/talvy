import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import { STANDALONE_ENTITY } from "@talvy/core";
import { afterEach, describe, expect, it } from "vitest";
import { createTalvyMcpHttpHandler } from "../src/index.js";
import { createServiceApp } from "./helpers/service-app.js";

const PACKAGE_DIR = fileURLToPath(new URL("..", import.meta.url));

/** Runs in its own process, on the built package, as an MCP client starts it. */
const STDIO_SERVER = `
  const { createServiceApp } = await import("./test/helpers/service-app.ts");
  const { startTalvyMcpStdio } = await import("@talvy/mcp");
  const { runtime, contextFor } = createServiceApp();
  await startTalvyMcpStdio({
    name: "helpdesk",
    version: "1.0.0",
    runtime,
    resolveContext: () => contextFor(process.env.HELPDESK_USER),
  });
`;

const openClients: Client[] = [];

afterEach(async () => {
  await Promise.all(openClients.splice(0).map((client) => client.close()));
});

async function connect(transport: Transport) {
  const client = new Client({ name: "test", version: "1.0.0" });
  openClients.push(client);
  await client.connect(transport);
  const call = async (name: string, args: Record<string, unknown>) => {
    const { isError, structuredContent, content } = await client.callTool({ name, arguments: args });
    const [block] = content as readonly { readonly text: string }[];
    return { isError: isError === true, output: structuredContent ?? JSON.parse(block?.text ?? "null") };
  };
  return { client, call };
}

function openHttp(userId: string, app = createServiceApp()) {
  const handler = createTalvyMcpHttpHandler({
    name: "helpdesk",
    version: "1.0.0",
    runtime: app.runtime,
    getContext: () => app.contextFor(userId),
  });
  return connect(
    // The SDK declares optional members without `| undefined`, which exactOptionalPropertyTypes rejects.
    new StreamableHTTPClientTransport(new URL("http://helpdesk.test/mcp"), {
      fetch: (url, init) => handler(new Request(url, init)),
    }) as Transport,
  );
}

function openStdio(userId: string) {
  return connect(
    new StdioClientTransport({
      command: process.execPath,
      args: ["--experimental-strip-types", "--no-warnings", "--input-type=module", "-e", STDIO_SERVER],
      cwd: PACKAGE_DIR,
      env: { HELPDESK_USER: userId },
    }),
  );
}

describe.each([
  ["HTTP", openHttp],
  ["stdio", openStdio],
] as const)("an app without a database over MCP %s", (_name, open) => {
  it("reads, acts and stages a confirmation", async () => {
    const { client, call } = await open("ana");

    const { tools } = await client.listTools();
    expect(tools.map(({ name }) => name)).toEqual(["talvy_query", "talvy_act", "talvy_check"]);
    expect(tools[0]?.annotations?.readOnlyHint).toBe(true);
    expect(tools[1]?.annotations?.destructiveHint).toBe(true);

    const open_ = await call("talvy_query", { entity: "tickets", where: { status: "open" }, include: ["messages"] });
    expect(open_.output).toMatchObject({
      count: 1,
      cols: ["id", "subject", "status", "messages"],
      rows: [["t1", "Refund not received", "open", expect.anything()]],
    });
    expect(JSON.stringify(open_.output)).toContain("Where is my money?");
    expect(JSON.stringify(open_.output)).not.toMatch(/a@x\.io|10\.0\.0\.1/);

    expect((await call("talvy_act", { entity: "tickets", action: "close", ids: ["t1"] })).output).toMatchObject({
      status: "executed",
      ids: ["t1"],
    });
    expect((await call("talvy_query", { entity: "tickets", where: { status: "open" } })).output).toMatchObject({ count: 0 });

    expect((await call("talvy_act", { action: "sendDigest", params: { channel: "chat" } })).output).toMatchObject({
      status: "executed",
      entity: STANDALONE_ENTITY,
      data: { sent: true },
    });

    const { output: staged } = await call("talvy_act", { action: "purgeClosed" });
    expect(staged).toMatchObject({
      status: "awaiting_human_confirmation",
      confirmation: { summary: "Delete every closed ticket" },
    });
    const { confirmationId } = staged.confirmation;
    expect((await call("talvy_check", { confirmationId })).output).toMatchObject({ confirmationId, status: "waiting" });
  });

  it("keeps the rows of another queue out of reach", async () => {
    const { call } = await open("ana");

    const denied = await call("talvy_act", { entity: "tickets", action: "close", ids: ["t3"] });

    expect(denied).toMatchObject({ isError: true, output: { error: { code: "NOT_FOUND" } } });
  });

  it("denies a caller that the policy service rejects, without its details", async () => {
    const { call } = await open("mallory");

    const denied = await call("talvy_query", { entity: "tickets" });

    expect(denied).toMatchObject({ isError: true, output: { error: { code: "FORBIDDEN" } } });
    expect(JSON.stringify(denied.output)).not.toContain("policy service does not know");
  });
});

it("runs an irreversible standalone action after a person confirms it, and tells only the agent that asked", async () => {
  const app = createServiceApp();
  const { call } = await openHttp("ana", app);
  const { output } = await call("talvy_act", { action: "purgeClosed" });
  const { confirmationId } = output.confirmation;

  const result = await app.runtime.confirmAction(app.contextFor("ana"), confirmationId);

  expect(result).toMatchObject({ status: "executed", entity: STANDALONE_ENTITY, data: { purged: 1 } });
  expect((await call("talvy_check", { confirmationId })).output).toMatchObject({
    status: "executed",
    action: "purgeClosed",
    receiptId: `rcpt_${confirmationId}`,
  });
  const stranger = await openHttp("leo", app);
  expect(await stranger.call("talvy_check", { confirmationId })).toMatchObject({
    isError: true,
    output: { error: { code: "NOT_FOUND" } },
  });
});

it("offers no interactive card for a standalone action", async () => {
  const { client } = await openHttp("ana");

  const { _meta } = await client.callTool({ name: "talvy_act", arguments: { action: "purgeClosed" } });
  const { tools } = await client.listTools();

  expect(_meta).toBeUndefined();
  expect(tools[1]?._meta).toBeUndefined();
});
