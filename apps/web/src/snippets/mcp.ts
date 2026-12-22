import { createTalvyMcpHttpHandler } from "@talvy/mcp";
import { getSession, runtime } from "./app";

const handler = createTalvyMcpHttpHandler({
  name: "store",
  version: "1.0.0",
  runtime,
  getContext: getSession,
});

export { handler as GET, handler as POST, handler as DELETE };
