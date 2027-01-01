import { createBearerContext, createTalvyMcpHttpHandler } from "@talvy/mcp";
import { runtime, verifyAgentToken } from "./app";

const handler = createTalvyMcpHttpHandler({
  name: "store",
  version: "1.0.0",
  runtime,
  getContext: createBearerContext(verifyAgentToken),
  approvalUrl: (id) => `https://store.example/approvals/${id}`,
});

export { handler as POST };
