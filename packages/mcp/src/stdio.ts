import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import type { TalvyContext } from "@talvy/core";
import {
  createTalvyMcpServer,
  type TalvyMcpServerConfig,
} from "./server.js";

export interface TalvyMcpStdioHandle {
  readonly server: McpServer;
  readonly close: () => Promise<void>;
}

export async function startTalvyMcpStdio<
  TCtx extends TalvyContext = TalvyContext,
>(config: TalvyMcpServerConfig<TCtx>): Promise<TalvyMcpStdioHandle> {
  const server = createTalvyMcpServer(config);
  const transport = new StdioServerTransport();
  await server.connect(transport);

  return {
    server,
    close: async () => {
      await server.close();
    },
  };
}
