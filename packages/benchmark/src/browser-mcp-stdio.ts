import { appendFile } from "node:fs/promises";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { createBrowserToolkit } from "./browser-runner.js";

const appUrl = process.env["TALVY_BENCHMARK_APP_URL"];
if (appUrl === undefined || appUrl.trim().length === 0) {
  process.stderr.write("TALVY_BENCHMARK_APP_URL is required for browser-mcp-stdio.\n");
  process.exit(1);
}

const cookieHeader = process.env["TALVY_BENCHMARK_COOKIE"];
const toolLogPath = process.env["TALVY_BENCHMARK_TOOL_LOG"];

const toolkit = await createBrowserToolkit({
  appUrl,
  ...(cookieHeader !== undefined && cookieHeader.trim().length > 0
    ? { cookieHeader }
    : {}),
});

let closing = false;
async function shutdown(): Promise<void> {
  if (closing) {
    return;
  }
  closing = true;
  await toolkit.close().catch(() => undefined);
}

async function runTrackedTool(
  name: string,
  args: Record<string, unknown>,
): Promise<{ content: Array<{ type: "text"; text: string }>; isError?: boolean }> {
  const startedAt = performance.now();
  try {
    const result = await toolkit.callTool(name, args);
    const durationMs = performance.now() - startedAt;
    const isToolError =
      typeof result === "object" &&
      result !== null &&
      "error" in result &&
      typeof result.error === "string";
    const text = JSON.stringify(result);
    if (toolLogPath !== undefined && toolLogPath.length > 0) {
      await appendFile(
        toolLogPath,
        `${JSON.stringify({
          name,
          args,
          durationMs,
          isError: isToolError,
          resultPreview: text.slice(0, 300),
        })}\n`,
        "utf8",
      ).catch(() => undefined);
    }
    return {
      content: [{ type: "text", text }],
      ...(isToolError ? { isError: true } : {}),
    };
  } catch (error) {
    const durationMs = performance.now() - startedAt;
    const message = error instanceof Error ? error.message : String(error);
    if (toolLogPath !== undefined && toolLogPath.length > 0) {
      await appendFile(
        toolLogPath,
        `${JSON.stringify({
          name,
          args,
          durationMs,
          isError: true,
          resultPreview: message.slice(0, 300),
        })}\n`,
        "utf8",
      ).catch(() => undefined);
    }
    return {
      content: [{ type: "text", text: JSON.stringify({ error: message }) }],
      isError: true,
    };
  }
}

const server = new McpServer({
  name: "talvy-benchmark-browser",
  version: "0.3.0",
});

server.registerTool(
  "browser_snapshot",
  {
    description:
      "Capture the current page text, headings, and interactive controls with fresh e1..eN references.",
    inputSchema: {},
  },
  async () => runTrackedTool("browser_snapshot", {}),
);

server.registerTool(
  "browser_fill",
  {
    description:
      "Fill a text input or textarea identified by its snapshot ref and return an updated page snapshot.",
    inputSchema: {
      ref: z.string().describe("Control reference from the latest snapshot (e.g. e1)."),
      value: z.string().describe("Text value to enter into the input or textarea."),
    },
  },
  async ({ ref, value }) => runTrackedTool("browser_fill", { ref, value }),
);

server.registerTool(
  "browser_select",
  {
    description:
      "Select an option in a select element identified by its snapshot ref and return an updated page snapshot.",
    inputSchema: {
      ref: z.string().describe("Select control reference from the latest snapshot (e.g. e2)."),
      value: z.string().describe("Option value to select."),
    },
  },
  async ({ ref, value }) => runTrackedTool("browser_select", { ref, value }),
);

server.registerTool(
  "browser_check",
  {
    description:
      "Check or uncheck a checkbox or radio control identified by its snapshot ref and return an updated page snapshot.",
    inputSchema: {
      ref: z.string().describe("Checkbox or radio reference from the latest snapshot (e.g. e3)."),
      checked: z.boolean().optional().describe("Desired checked state. Defaults to true."),
    },
  },
  async ({ ref, checked }) =>
    runTrackedTool(
      "browser_check",
      checked !== undefined ? { ref, checked } : { ref },
    ),
);

server.registerTool(
  "browser_click",
  {
    description:
      "Click a button or link identified by its snapshot ref and return an updated page snapshot.",
    inputSchema: {
      ref: z.string().describe("Button or link reference from the latest snapshot (e.g. e4)."),
    },
  },
  async ({ ref }) => runTrackedTool("browser_click", { ref }),
);

const transport = new StdioServerTransport();

process.on("SIGINT", () => {
  void shutdown().finally(() => process.exit(0));
});
process.on("SIGTERM", () => {
  void shutdown().finally(() => process.exit(0));
});
process.stdin.on("end", () => {
  void shutdown();
});
process.stdin.on("close", () => {
  void shutdown();
});

await server.connect(transport);
