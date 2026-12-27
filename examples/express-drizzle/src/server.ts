import { createOpsApp } from "./app.ts";
import { openOpsDatabase } from "./db/client.ts";

const port = Number(process.env["PORT"] ?? 3300);
let boundPort = port;
const handle = await openOpsDatabase();
const app = createOpsApp({ db: handle.db, get baseUrl() { return process.env["APP_URL"] ?? `http://127.0.0.1:${boundPort}`; } });

const server = app.listen(port, "127.0.0.1", () => {
  const address = server.address();
  if (address && typeof address !== "string") boundPort = address.port;
  console.log(`Express + Drizzle Talvy example listening on http://127.0.0.1:${boundPort}`);
});

const shutdown = (): void => {
  server.close(() => {
    handle.close();
  });
};

process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
