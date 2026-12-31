import { readFileSync } from "node:fs";
import http from "node:http";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const EXAMPLE_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(EXAMPLE_DIR, "../..");
const TALVY_SCRIPT_LINE =
  /^\s*<script\s+type="module"\s+src="\/talvy-actions\.js"><\/script>\s*\r?\n?/gm;

async function loadEsbuild() {
  const rootRequire = createRequire(path.join(REPO_ROOT, "package.json"));
  try {
    const esbuildPath = rootRequire.resolve("esbuild");
    return await import(pathToFileURL(esbuildPath).href);
  } catch {
    const tsupPath = rootRequire.resolve("tsup");
    const tsupRequire = createRequire(tsupPath);
    const esbuildPath = tsupRequire.resolve("esbuild");
    return await import(pathToFileURL(esbuildPath).href);
  }
}

async function bundleTalvyActions() {
  const esbuild = await loadEsbuild();
  const clientPkgRequire = createRequire(path.join(REPO_ROOT, "packages/client/package.json"));
  const clientEntry = path.join(REPO_ROOT, "packages/client/dist/index.js");
  const coreClientEntry = path.join(REPO_ROOT, "packages/core/dist/client.js");
  const zodEntry = clientPkgRequire.resolve("zod");

  const result = await esbuild.build({
    entryPoints: [path.join(EXAMPLE_DIR, "talvy-actions.js")],
    bundle: true,
    write: false,
    format: "esm",
    platform: "browser",
    target: "es2022",
    external: ["./calculator.js"],
    alias: {
      "@talvy/client": clientEntry,
      "@talvy/core/client": coreClientEntry,
      zod: zodEntry,
    },
  });

  const output = result.outputFiles?.[0];
  if (!output) {
    throw new Error("Failed to bundle talvy-actions.js");
  }
  return output.text;
}

export async function startCalculatorServer({
  port = 0,
  host = "127.0.0.1",
  enableTalvy = true,
} = {}) {
  const rawHtml = readFileSync(path.join(EXAMPLE_DIR, "index.html"), "utf8");
  const indexHtml = enableTalvy ? rawHtml : rawHtml.replace(TALVY_SCRIPT_LINE, "");
  const stylesCss = readFileSync(path.join(EXAMPLE_DIR, "styles.css"), "utf8");
  const calculatorJs = readFileSync(path.join(EXAMPLE_DIR, "calculator.js"), "utf8");
  const talvyBundle = enableTalvy ? await bundleTalvyActions() : null;

  const server = http.createServer((req, res) => {
    const reqUrl = new URL(req.url ?? "/", `http://${host}`);
    const pathname = reqUrl.pathname;

    if (req.method !== "GET" && req.method !== "HEAD") {
      res.writeHead(405, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("Method Not Allowed");
      return;
    }

    if (pathname === "/" || pathname === "/index.html") {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(req.method === "HEAD" ? undefined : indexHtml);
      return;
    }

    if (pathname === "/styles.css") {
      res.writeHead(200, { "Content-Type": "text/css; charset=utf-8" });
      res.end(req.method === "HEAD" ? undefined : stylesCss);
      return;
    }

    if (pathname === "/calculator.js") {
      res.writeHead(200, { "Content-Type": "text/javascript; charset=utf-8" });
      res.end(req.method === "HEAD" ? undefined : calculatorJs);
      return;
    }

    if (pathname === "/talvy-actions.js") {
      if (!enableTalvy || talvyBundle === null) {
        res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
        res.end("Not Found");
        return;
      }
      res.writeHead(200, { "Content-Type": "text/javascript; charset=utf-8" });
      res.end(req.method === "HEAD" ? undefined : talvyBundle);
      return;
    }

    res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
    res.end("Not Found");
  });

  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => {
      server.off("error", reject);
      resolve();
    });
  });

  const address = server.address();
  const actualPort = typeof address === "object" && address !== null ? address.port : port;
  const url = `http://${host}:${actualPort}`;

  return {
    server,
    host,
    port: actualPort,
    url,
    close() {
      return new Promise((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      });
    },
  };
}

function parseCliArgs(argv) {
  let port = 4173;
  let enableTalvy = true;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--no-talvy") {
      enableTalvy = false;
    } else if (arg === "--port") {
      const next = Number(argv[i + 1]);
      if (!Number.isInteger(next) || next < 0 || next > 65535) {
        throw new Error(`Invalid --port value: ${argv[i + 1]}`);
      }
      port = next;
      i += 1;
    }
  }
  return { port, enableTalvy };
}

const isDirectExecution =
  process.argv[1] !== undefined &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isDirectExecution) {
  const { port, enableTalvy } = parseCliArgs(process.argv.slice(2));
  const instance = await startCalculatorServer({ port, enableTalvy });
  console.log(
    `Home Mortgage & Affordability Calculator listening at ${instance.url} (Talvy client actions: ${enableTalvy ? "enabled" : "disabled"})`,
  );

  const shutdown = async () => {
    await instance.close();
    process.exit(0);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}
