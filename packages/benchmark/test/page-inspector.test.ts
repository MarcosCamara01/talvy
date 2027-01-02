import { execFileSync } from "node:child_process";
import { createServer, type RequestListener, type Server } from "node:http";
import { afterEach, describe, expect, it, vi } from "vitest";
import { inspectPage, parsePageUrl } from "../src/index.js";

const openServers: Server[] = [];

afterEach(async () => {
  await Promise.all(
    openServers.splice(0).map(
      (server) =>
        new Promise<void>((resolveClose) => {
          server.close(() => resolveClose());
          server.closeAllConnections();
        }),
    ),
  );
});

async function serve(listener: RequestListener): Promise<string> {
  const server = createServer(listener);
  await new Promise<void>((resolveListen) => {
    server.listen(0, "127.0.0.1", () => resolveListen());
  });
  openServers.push(server);
  const address = server.address();
  if (address === null || typeof address === "string") {
    throw new Error("Expected a numeric server port");
  }
  return `127.0.0.1:${address.port}`;
}

function listBrowserChildren(): readonly string[] {
  return execFileSync("ps", ["-axo", "ppid=,command="], { encoding: "utf8" })
    .split("\n")
    .filter((line) => line.trim().startsWith(`${process.pid} `) && /chrom/i.test(line));
}

const SHOP_HTML = `<!doctype html>
<html>
  <head><title>Corner shop</title></head>
  <body>
    <h1>Products</h1>
    <a href="/cart">Cart</a>
    <button>Add to cart</button>
    <button style="display: none">Hidden button</button>
    <form toolname="findProduct" tooldescription="Finds a product by its name.">
      <label>Search <input name="query"></label>
      <select name="sort" aria-label="Sort"><option>Price</option><option>Name</option></select>
    </form>
    <form toolname="half-described"></form>
    <script>
      document.modelContext?.registerTool({
        name: "products_select",
        description: "Reads products.",
        inputSchema: { type: "object", properties: {} },
        execute: async () => "ok",
      });
    </script>
  </body>
</html>`;

describe("inspectPage", () => {
  it("measures a page, finds its manifest and lists the tools the browser offers to agents", async () => {
    const host = await serve((req, res) => {
      if (req.url === "/.well-known/talvy.json") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            schemaVersion: "1.0",
            name: "Corner shop",
            endpoints: { rpc: "/api/talvy", mcp: "/api/mcp" },
            entities: [{ name: "products", key: "id", exposedFields: ["id", "name"] }],
          }),
        );
        return;
      }
      if (req.url === "/start?session=abc") {
        res.writeHead(302, { location: "/shop?token=abc" });
        res.end();
        return;
      }
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(SHOP_HTML);
    });

    const page = await inspectPage({ url: `http://user:pass@${host}/start?session=abc` });

    expect(page.url).toBe(`http://${host}/shop`);
    expect(page.title).toBe("Corner shop");
    expect(page.htmlBytes).toBeGreaterThan(500);
    expect(page.snapshotChars).toBeGreaterThan(60);
    expect(page.snapshotChars).toBeLessThan(page.htmlBytes);
    // The link, the visible button, the search box and the select. Their options do not count.
    expect(page.interactiveControls).toBe(4);
    expect(page.webMcpTools).toEqual(["findProduct", "products_select"]);
    expect(page.manifest).toEqual({
      name: "Corner shop",
      mcpEndpoint: "/api/mcp",
      entities: [{ name: "products", exposedFields: ["id", "name"] }],
    });
  });

  it("reports no manifest when the site answers every path with the same HTML", async () => {
    const host = await serve((_req, res) => {
      res.writeHead(200, { "content-type": "text/html" });
      res.end("<!doctype html><title>App</title><p>Hello</p>");
    });

    const page = await inspectPage({ url: `http://${host}/` });

    expect(page.manifest).toBeNull();
    expect(page.webMcpTools).toEqual([]);
    expect(page.interactiveControls).toBe(0);
  });

  it("fails on an error page instead of measuring it", async () => {
    const host = await serve((_req, res) => {
      res.writeHead(503, { "content-type": "text/html" });
      res.end("<!doctype html><title>Down</title>");
    });

    await expect(inspectPage({ url: `http://${host}/shop?key=abc` })).rejects.toThrow(
      `Could not inspect http://${host}/shop: the server answered with HTTP 503.`,
    );
  });

  it("stops a page that never finishes and closes its browser", async () => {
    const host = await serve(() => undefined);
    const startedAt = performance.now();

    await expect(inspectPage({ url: `http://${host}/`, timeoutMs: 1_500 })).rejects.toThrow(
      `Could not inspect http://${host}/: it took longer than 1.5 s.`,
    );

    expect(performance.now() - startedAt).toBeLessThan(6_000);
    // The system lists a closed process until its parent collects it.
    await vi.waitFor(() => expect(listBrowserChildren()).toEqual([]), 3_000);
  });

  it("does not repeat the address with its query when the connection fails", async () => {
    const host = await serve(() => undefined);
    await new Promise<void>((resolveClose) => {
      openServers.pop()?.close(() => resolveClose());
    });

    const failure = inspectPage({ url: `http://user:pass@${host}/shop?key=abc` });

    await expect(failure).rejects.toThrow(/^Could not inspect http:\/\/127\.0\.0\.1:\d+\/shop: .*ERR_CONNECTION_REFUSED/);
    await expect(failure).rejects.not.toThrow(/key=abc|user:pass/);
  });

  it("reads navigator.modelContext tools, detects window.talvy, and parses static and client manifests", async () => {
    const staticHost = await serve((req, res) => {
      if (req.url === "/.well-known/talvy.json") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            schemaVersion: "1.0",
            transport: "static",
            name: "Field Notes",
            endpoints: {
              index: "/talvy/index.json",
              llms: "/llms.txt",
              manifest: "/.well-known/talvy.json",
            },
            entities: [{ name: "pages", key: "id", exposedFields: ["id", "title"] }],
          }),
        );
        return;
      }
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(`<!doctype html>
<html>
  <head><title>Field Notes</title></head>
  <body>
    <main><h1>Field Notes</h1></main>
    <script>
      window.talvy = { query: async () => ({}) };
      Object.defineProperty(navigator, "modelContext", {
        configurable: true,
        value: {
          getTools: async () => [{ name: "talvy_query" }],
        },
      });
    </script>
  </body>
</html>`);
    });

    const staticPage = await inspectPage({ url: `http://${staticHost}/` });
    expect(staticPage.hasTalvySurface).toBe(true);
    expect(staticPage.webMcpTools).toEqual(["talvy_query"]);
    expect(staticPage.manifest).toEqual({
      name: "Field Notes",
      transport: "static",
      mcpEndpoint: null,
      endpoints: { index: "/talvy/index.json", llms: "/llms.txt" },
      entities: [{ name: "pages", exposedFields: ["id", "title"] }],
    });

    const clientHost = await serve((req, res) => {
      if (req.url === "/.well-known/talvy.json") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            schemaVersion: "1.0",
            transport: "client",
            name: "Mortgage Calculator",
            endpoints: { rpc: "/__talvy_client__" },
            entities: [],
            actions: [{ name: "calculate_mortgage", description: "Calculate payment" }],
          }),
        );
        return;
      }
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end("<!doctype html><title>Mortgage Calculator</title><h1>Calculator</h1>");
    });

    const clientPage = await inspectPage({ url: `http://${clientHost}/` });
    expect(clientPage.hasTalvySurface).toBe(false);
    expect(clientPage.manifest).toEqual({
      name: "Mortgage Calculator",
      transport: "client",
      mcpEndpoint: null,
      entities: [],
      actions: [{ name: "calculate_mortgage", description: "Calculate payment" }],
    });
  });
});

describe("parsePageUrl", () => {
  it.each(["http://localhost:3000/shop", "HTTPS://example.com"])("accepts %s", (raw) => {
    expect(parsePageUrl(raw).protocol).toMatch(/^https?:$/);
  });

  it.each([
    "file:///etc/passwd",
    "javascript:alert(1)",
    "data:text/html,hi",
    "ftp://example.com",
    "about:blank",
    "example.com",
    "",
  ])("rejects %j", (raw) => {
    expect(() => parsePageUrl(raw)).toThrow(
      `Invalid page address "${raw}": it must start with http:// or https://.`,
    );
  });
});
