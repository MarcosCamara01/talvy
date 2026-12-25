import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
export const createFreightMcpServer = () => { const s = new McpServer({ name: "stub", version: "0" }); s.registerTool("noop", {}, async () => ({ content: [] })); return s; };
