import { createOpsApp } from "./app.ts";
import { openOpsDatabase } from "./db/client.ts";

const port = Number(process.env["PORT"] ?? 3300);
const baseUrl = process.env["APP_URL"] ?? `http://127.0.0.1:${port}`;
const handle = await openOpsDatabase();
const app = createOpsApp({ db: handle.db, baseUrl });

const server = app.listen(port, "127.0.0.1", () => {
  console.log(`Express + Drizzle Talvy example listening on http://127.0.0.1:${port}`);
});

const shutdown = (): void => {
  server.close(() => {
    handle.close();
  });
};

process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
