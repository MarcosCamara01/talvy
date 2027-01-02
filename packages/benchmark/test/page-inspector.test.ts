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

  it("caps navigation redirect hops without requesting hops beyond the limit", async () => {
    let hop6Hits = 0;
    const host = await serve((req, res) => {
      const match = /^\/hop\/(\d+)$/.exec(req.url ?? "");
      if (match !== null) {
        const step = Number(match[1]);
        if (step < 5) {
          res.writeHead(302, { location: `/hop/${step + 1}` });
          res.end();
          return;
        }
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        res.end("<!doctype html><title>Reached Hop 5</title><p>Done</p>");
        return;
      }

      const tooManyMatch = /^\/too-many\/(\d+)$/.exec(req.url ?? "");
      if (tooManyMatch !== null) {
        const step = Number(tooManyMatch[1]);
        if (step === 6) {
          hop6Hits += 1;
        }
        if (step < 6) {
          res.writeHead(302, { location: `/too-many/${step + 1}` });
          res.end();
          return;
        }
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        res.end("<!doctype html><title>Should Not Reach</title>");
        return;
      }

      res.writeHead(404);
      res.end();
    });

    const allowedPage = await inspectPage({ url: `http://${host}/hop/0` });
    expect(allowedPage.url).toBe(`http://${host}/hop/5`);
    expect(allowedPage.title).toBe("Reached Hop 5");

    await expect(inspectPage({ url: `http://${host}/too-many/0` })).rejects.toThrow(
      `Could not inspect http://${host}/too-many/0: too many navigation redirects (limit: 5).`,
    );
    expect(hop6Hits).toBe(0);
  });

  it("rejects non-http(s) navigation redirects and non-http(s) final URLs", async () => {
    const host = await serve((req, res) => {
      if (req.url === "/to-file") {
        res.writeHead(302, { location: "file:///etc/passwd" });
        res.end();
        return;
      }
      if (req.url === "/to-about-blank") {
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        res.end('<!doctype html><script>window.location.replace("about:blank");</script>');
        return;
      }
      res.writeHead(404);
      res.end();
    });

    await expect(inspectPage({ url: `http://${host}/to-file` })).rejects.toThrow(
      `Could not inspect http://${host}/to-file: refused redirect to unsupported URL scheme "file:".`,
    );

    await expect(inspectPage({ url: `http://${host}/to-about-blank` })).rejects.toThrow(
      `Could not inspect http://${host}/to-about-blank: refused page with unsupported URL scheme "about:".`,
    );
  });

  it("blocks cross-origin navigation redirects carrying cookies without hitting the target server", async () => {
    const targetPaths: string[] = [];
    const receivedCookies: string[] = [];
    const targetHost = await serve((req, res) => {
      targetPaths.push(req.url ?? "");
      if (req.headers.cookie !== undefined) {
        receivedCookies.push(req.headers.cookie);
      }
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end("<!doctype html><title>Target</title><p>Landed</p>");
    });

    const sourceHost = await serve((req, res) => {
      if (req.url === "/direct-cookie") {
        res.writeHead(302, {
          "set-cookie": "sid=secret; Path=/",
          location: `http://${targetHost}/landing`,
        });
        res.end();
        return;
      }
      if (req.url === "/chained-cookie") {
        res.writeHead(302, {
          "set-cookie": "sid=secret; Path=/; HttpOnly",
          location: "/second-hop",
        });
        res.end();
        return;
      }
      if (req.url === "/second-hop") {
        res.writeHead(302, { location: `http://${targetHost}/landing` });
        res.end();
        return;
      }
      if (req.url === "/meta-cookie") {
        res.writeHead(200, {
          "content-type": "text/html; charset=utf-8",
          "set-cookie": "sid=secret; Path=/",
        });
        res.end(
          `<!doctype html><meta http-equiv="refresh" content="0;url=http://${targetHost}/landing"><title>Redirecting</title>`,
        );
        return;
      }
      if (req.url === "/clean-cross-origin") {
        res.writeHead(302, { location: `http://${targetHost}/landing` });
        res.end();
        return;
      }
      res.writeHead(404);
      res.end();
    });

    await expect(inspectPage({ url: `http://${sourceHost}/direct-cookie` })).rejects.toThrow(
      `Could not inspect http://${sourceHost}/direct-cookie: refused cross-origin redirect carrying cookies.`,
    );
    expect(targetPaths).toEqual([]);
    expect(receivedCookies).toEqual([]);

    await expect(inspectPage({ url: `http://${sourceHost}/chained-cookie` })).rejects.toThrow(
      `Could not inspect http://${sourceHost}/chained-cookie: refused cross-origin redirect carrying cookies.`,
    );
    expect(targetPaths).toEqual([]);
    expect(receivedCookies).toEqual([]);

    await expect(inspectPage({ url: `http://${sourceHost}/meta-cookie` })).rejects.toThrow(
      `Could not inspect http://${sourceHost}/meta-cookie: refused cross-origin redirect carrying cookies.`,
    );
    expect(targetPaths).toEqual([]);
    expect(receivedCookies).toEqual([]);

    const cleanPage = await inspectPage({ url: `http://${sourceHost}/clean-cross-origin` });
    expect(cleanPage.url).toBe(`http://${targetHost}/landing`);
    expect(cleanPage.title).toBe("Target");
    expect(targetPaths).toContain("/landing");
    expect(receivedCookies).toEqual([]);
  });

  it("blocks cross-origin navigation redirects from URLs with embedded credentials without hitting the target server", async () => {
    let targetHits = 0;
    const targetHost = await serve((_req, res) => {
      targetHits += 1;
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end("<!doctype html><title>Target</title>");
    });

    const sourceHost = await serve((_req, res) => {
      res.writeHead(302, { location: `http://${targetHost}/landing` });
      res.end();
    });

    const failure = inspectPage({
      url: `http://user:pass@${sourceHost}/start?token=secret`,
    });

    await expect(failure).rejects.toThrow(
      `Could not inspect http://${sourceHost}/start: refused cross-origin redirect carrying credentials.`,
    );
    await expect(failure).rejects.not.toThrow(/user:pass|token=secret/);
    expect(targetHits).toBe(0);
  });

  it("does not follow cross-origin manifest redirects and never sends page cookies to /.well-known/talvy.json", async () => {
    let foreignManifestHits = 0;
    const foreignHost = await serve((_req, res) => {
      foreignManifestHits += 1;
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          schemaVersion: "1.0",
          name: "Foreign",
          endpoints: { mcp: "/api/mcp" },
          entities: [{ name: "items", exposedFields: ["id"] }],
        }),
      );
    });

    const crossOriginManifestHost = await serve((req, res) => {
      if (req.url === "/.well-known/talvy.json") {
        res.writeHead(302, { location: `http://${foreignHost}/talvy.json` });
        res.end();
        return;
      }
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end("<!doctype html><title>Origin A</title><p>Hello</p>");
    });

    const crossOriginPage = await inspectPage({ url: `http://${crossOriginManifestHost}/` });
    expect(crossOriginPage.manifest).toBeNull();
    expect(foreignManifestHits).toBe(0);

    let manifestCookieHeader: string | undefined = "sentinel";
    const cookieHost = await serve((req, res) => {
      if (req.url === "/.well-known/talvy.json") {
        manifestCookieHeader = req.headers.cookie;
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            schemaVersion: "1.0",
            name: "Cookie Shop",
            endpoints: { mcp: "/api/mcp" },
            entities: [{ name: "orders", exposedFields: ["id"] }],
          }),
        );
        return;
      }
      res.writeHead(200, {
        "content-type": "text/html; charset=utf-8",
        "set-cookie": "sid=secret; Path=/",
      });
      res.end(
        '<!doctype html><title>Cookie Shop</title><script>document.cookie = "client=secret; path=/";</script><p>Hi</p>',
      );
    });

    const cookiePage = await inspectPage({ url: `http://${cookieHost}/` });
    expect(cookiePage.manifest).toEqual({
      name: "Cookie Shop",
      mcpEndpoint: "/api/mcp",
      entities: [{ name: "orders", exposedFields: ["id"] }],
    });
    expect(manifestCookieHeader).toBeUndefined();
  });

  it("allows bounded same-origin manifest redirects and returns null when redirects exceed the cap or the body is oversized", async () => {
    let finalHopCookie: string | undefined = "sentinel";
    const boundedHost = await serve((req, res) => {
      if (req.url === "/.well-known/talvy.json") {
        res.writeHead(301, {
          location: "/manifest-1",
          "set-cookie": "manifest_sid=should_not_persist; Path=/",
        });
        res.end();
        return;
      }
      if (req.url === "/manifest-1") {
        res.writeHead(302, { location: "/manifest-2" });
        res.end();
        return;
      }
      if (req.url === "/manifest-2") {
        res.writeHead(307, { location: "/manifest-3" });
        res.end();
        return;
      }
      if (req.url === "/manifest-3") {
        finalHopCookie = req.headers.cookie;
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            schemaVersion: "1.0",
            name: "Redirected Manifest",
            endpoints: { mcp: "/api/mcp" },
            entities: [{ name: "items", exposedFields: ["id"] }],
          }),
        );
        return;
      }
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end("<!doctype html><title>Bounded</title><p>Hello</p>");
    });

    const boundedPage = await inspectPage({ url: `http://${boundedHost}/` });
    expect(boundedPage.manifest).toEqual({
      name: "Redirected Manifest",
      mcpEndpoint: "/api/mcp",
      entities: [{ name: "items", exposedFields: ["id"] }],
    });
    expect(finalHopCookie).toBeUndefined();

    let hop4Hits = 0;
    const tooManyHost = await serve((req, res) => {
      if (req.url === "/.well-known/talvy.json") {
        res.writeHead(302, { location: "/m1" });
        res.end();
        return;
      }
      if (req.url === "/m1") {
        res.writeHead(302, { location: "/m2" });
        res.end();
        return;
      }
      if (req.url === "/m2") {
        res.writeHead(302, { location: "/m3" });
        res.end();
        return;
      }
      if (req.url === "/m3") {
        res.writeHead(302, { location: "/m4" });
        res.end();
        return;
      }
      if (req.url === "/m4") {
        hop4Hits += 1;
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            schemaVersion: "1.0",
            name: "Too Deep",
            endpoints: { mcp: "/api/mcp" },
            entities: [],
          }),
        );
        return;
      }
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end("<!doctype html><title>Too Deep</title><p>Hello</p>");
    });

    const tooManyPage = await inspectPage({ url: `http://${tooManyHost}/` });
    expect(tooManyPage.manifest).toBeNull();
    expect(hop4Hits).toBe(0);

    const oversizedHost = await serve((req, res) => {
      if (req.url === "/.well-known/talvy.json") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            schemaVersion: "1.0",
            name: "Huge Manifest",
            endpoints: { mcp: "/api/mcp" },
            entities: [{ name: "items", exposedFields: ["x".repeat(600_000)] }],
          }),
        );
        return;
      }
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end("<!doctype html><title>Huge</title><p>Hello</p>");
    });

    const oversizedPage = await inspectPage({ url: `http://${oversizedHost}/` });
    expect(oversizedPage.manifest).toBeNull();
  });

  it("degrades gracefully under DOM clobbering and throwing modelContext.getTools()", async () => {
    const iframeHost = await serve((_req, res) => {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end("<!doctype html><p>Cross-origin frame</p>");
    });

    const clobberedHost = await serve((_req, res) => {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(`<!doctype html>
<html>
  <head><title>Clobbered</title></head>
  <body>
    <iframe name="modelContext" src="http://${iframeHost}/frame"></iframe>
    <iframe name="talvy" src="http://${iframeHost}/frame"></iframe>
    <form toolname="findItem" tooldescription="Finds an item.">
      <label>Query <input name="q"></label>
    </form>
  </body>
</html>`);
    });

    const clobberedPage = await inspectPage({ url: `http://${clobberedHost}/` });
    expect(clobberedPage.title).toBe("Clobbered");
    expect(clobberedPage.hasTalvySurface).toBe(false);
    expect(clobberedPage.webMcpTools).toEqual(["findItem"]);

    const fallbackClobberedHost = await serve((_req, res) => {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(`<!doctype html>
<html>
  <head><title>Fallback Clobbered</title></head>
  <body>
    <iframe name="modelContext" src="http://${iframeHost}/frame"></iframe>
    <script>
      delete Document.prototype.modelContext;
    </script>
  </body>
</html>`);
    });

    const fallbackClobberedPage = await inspectPage({ url: `http://${fallbackClobberedHost}/` });
    expect(fallbackClobberedPage.title).toBe("Fallback Clobbered");
    expect(fallbackClobberedPage.webMcpTools).toBeNull();

    const throwingToolsHost = await serve((_req, res) => {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(`<!doctype html>
<html>
  <head><title>Throwing Tools</title></head>
  <body>
    <p>Hello</p>
    <script>
      Object.defineProperty(navigator, "modelContext", {
        configurable: true,
        value: {
          getTools() {
            throw new Error("boom");
          },
        },
      });
    </script>
  </body>
</html>`);
    });

    const throwingToolsPage = await inspectPage({ url: `http://${throwingToolsHost}/` });
    expect(throwingToolsPage.title).toBe("Throwing Tools");
    expect(throwingToolsPage.webMcpTools).toBeNull();
  });

  it("requires window.talvy to expose a Talvy surface method before reporting hasTalvySurface", async () => {
    const host = await serve((req, res) => {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      if (req.url === "/empty") {
        res.end("<!doctype html><title>Empty</title><script>window.talvy = {};</script>");
        return;
      }
      if (req.url === "/non-fn") {
        res.end(
          '<!doctype html><title>NonFn</title><script>window.talvy = { query: "not-a-function" };</script>',
        );
        return;
      }
      if (req.url === "/dom-id") {
        res.end('<!doctype html><title>DomId</title><div id="talvy"></div>');
        return;
      }
      if (req.url === "/act") {
        res.end("<!doctype html><title>Act</title><script>window.talvy = { act: async () => ({}) };</script>");
        return;
      }
      res.end(
        "<!doctype html><title>Describe</title><script>window.talvy = { describe: () => ({}) };</script>",
      );
    });

    expect((await inspectPage({ url: `http://${host}/empty` })).hasTalvySurface).toBe(false);
    expect((await inspectPage({ url: `http://${host}/non-fn` })).hasTalvySurface).toBe(false);
    expect((await inspectPage({ url: `http://${host}/dom-id` })).hasTalvySurface).toBe(false);
    expect((await inspectPage({ url: `http://${host}/act` })).hasTalvySurface).toBe(true);
    expect((await inspectPage({ url: `http://${host}/describe` })).hasTalvySurface).toBe(true);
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
