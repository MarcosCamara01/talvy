import { existsSync } from "node:fs";
import { cp, mkdir, mkdtemp, readFile, rm, unlink, writeFile } from "node:fs/promises";
import {
  createServer,
  request as httpRequest,
  type IncomingHttpHeaders,
  type Server,
} from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, extname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { TalvyError, prefersMarkdown } from "@talvy/core";
import { afterEach, describe, expect, it } from "vitest";
import { formatHelpText, parseCliArgs, runCli } from "../src/cli.js";
import {
  buildStaticEdgeRouteTable,
  renderCloudflareEdgeMiddleware,
  renderNetlifyEdgeMiddleware,
  renderVercelEdgeMiddleware,
  runBuildStaticCommand,
} from "../src/index.js";

const testDir = dirname(fileURLToPath(import.meta.url));
const cliPackageDir = resolve(testDir, "..");
const repoRoot = resolve(cliPackageDir, "..", "..");
const staticBlogDir = join(repoRoot, "examples", "static-blog");

const tempDirs: string[] = [];
const openServers: Server[] = [];

afterEach(async () => {
  while (openServers.length > 0) {
    const server = openServers.pop();
    if (server !== undefined) {
      await new Promise<void>((resolveClose) => {
        server.close(() => resolveClose());
      });
    }
  }

  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) {
      await rm(dir, { recursive: true, force: true });
    }
  }
});

async function createTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

interface RequestLike {
  readonly method: string;
  readonly url: string;
  readonly headers: Headers;
}

interface CloudflareContextLike {
  readonly request: RequestLike;
  readonly env?: {
    readonly ASSETS?: {
      fetch(request: Request): Promise<Response>;
    };
  };
  next(input?: Request): Promise<Response>;
}

interface CloudflareMiddlewareModule {
  readonly onRequest: (context: CloudflareContextLike) => Promise<Response>;
}

interface VercelMiddlewareModule {
  readonly config: { readonly matcher: readonly string[] };
  readonly default: (
    request: RequestLike,
    upstream?: Response | Headers | { readonly headers?: HeadersInit },
  ) => Response;
}

interface NetlifyContextLike {
  next(input?: Request): Promise<Response>;
}

interface NetlifyMiddlewareModule {
  readonly config: {
    readonly path: string | readonly string[];
    readonly excludedPath?: string | readonly string[];
    readonly method?: unknown;
  };
  readonly default: (request: RequestLike, context: NetlifyContextLike) => Promise<Response>;
}

async function importCloudflareMiddleware(
  outDir: string,
): Promise<CloudflareMiddlewareModule> {
  const modulePath = join(outDir, "functions", "_middleware.js");
  return (await import(pathToFileURL(modulePath).href)) as CloudflareMiddlewareModule;
}

async function importVercelMiddleware(
  outDir: string,
): Promise<VercelMiddlewareModule> {
  const modulePath = join(outDir, "middleware.js");
  return (await import(pathToFileURL(modulePath).href)) as VercelMiddlewareModule;
}

async function importNetlifyMiddleware(
  outDir: string,
): Promise<NetlifyMiddlewareModule> {
  const modulePath = join(outDir, "netlify", "edge-functions", "talvy-markdown.js");
  return (await import(pathToFileURL(modulePath).href)) as NetlifyMiddlewareModule;
}

function contentTypeForPath(filePath: string): string {
  const ext = extname(filePath).toLowerCase();
  if (ext === ".html" || ext === ".htm") return "text/html; charset=utf-8";
  if (ext === ".md" || ext === ".txt") return "text/markdown; charset=utf-8";
  if (ext === ".json") return "application/json; charset=utf-8";
  if (ext === ".css") return "text/css; charset=utf-8";
  if (ext === ".js" || ext === ".mjs") return "application/javascript; charset=utf-8";
  return "application/octet-stream";
}

function createDiskStaticHost(
  outDir: string,
  options: {
    readonly basePath?: string;
    readonly defaultVary?: string;
  } = {},
) {
  const rootDir = resolve(outDir);
  const basePath = options.basePath ?? "";
  const assetFetches: string[] = [];
  const nextCalls: string[] = [];

  async function servePath(
    pathname: string,
    method: string,
    extraHeaders?: Record<string, string>,
  ): Promise<Response> {
    let relativePath = pathname;
    if (basePath !== "") {
      if (relativePath === basePath) {
        relativePath = "/";
      } else if (relativePath.startsWith(`${basePath}/`)) {
        relativePath = relativePath.slice(basePath.length);
      } else {
        return new Response(method === "HEAD" ? null : "Not Found", {
          status: 404,
          headers: { "content-type": "text/plain; charset=utf-8" },
        });
      }
    }

    const stripped = relativePath.replace(/^\/+/, "");
    const candidates =
      stripped === ""
        ? ["index.html"]
        : stripped.endsWith("/")
          ? [`${stripped}index.html`, `${stripped.replace(/\/+$/, "")}.html`]
          : [stripped, `${stripped}.html`, `${stripped}/index.html`];

    for (const candidate of candidates) {
      const resolvedPath = resolve(rootDir, candidate);
      if (resolvedPath !== rootDir && !resolvedPath.startsWith(`${rootDir}/`)) {
        continue;
      }
      if (!existsSync(resolvedPath)) {
        continue;
      }
      try {
        const body = await readFile(resolvedPath);
        const headers = new Headers({
          "content-type": contentTypeForPath(resolvedPath),
          ...extraHeaders,
        });
        if (options.defaultVary !== undefined && !headers.has("vary")) {
          headers.set("vary", options.defaultVary);
        }
        return new Response(method === "HEAD" ? null : body, {
          status: 200,
          headers,
        });
      } catch {
        continue;
      }
    }

    return new Response(method === "HEAD" ? null : "Not Found", {
      status: 404,
      headers: { "content-type": "text/plain; charset=utf-8" },
    });
  }

  function createContext(request: RequestLike): CloudflareContextLike {
    return {
      request,
      env: {
        ASSETS: {
          async fetch(assetRequest: Request): Promise<Response> {
            const url = new URL(assetRequest.url);
            assetFetches.push(url.pathname);
            return servePath(url.pathname, assetRequest.method);
          },
        },
      },
      async next(nextRequest?: Request): Promise<Response> {
        const effective = nextRequest ?? request;
        const url = new URL(effective.url);
        nextCalls.push(url.pathname);
        return servePath(url.pathname, effective.method);
      },
    };
  }

  return {
    assetFetches,
    nextCalls,
    createContext,
    servePath,
  };
}

function createRawRequest(
  url: string,
  options: {
    readonly method?: string;
    readonly headers?: Readonly<Record<string, string>>;
  } = {},
): RequestLike {
  return {
    method: options.method ?? "GET",
    url,
    headers: new Headers(options.headers),
  };
}

function nodeHeadersToFetchHeaders(headers: IncomingHttpHeaders): Headers {
  const result = new Headers();
  for (const [key, value] of Object.entries(headers)) {
    if (value === undefined) continue;
    if (Array.isArray(value)) {
      for (const entry of value) {
        result.append(key, entry);
      }
    } else {
      result.set(key, value);
    }
  }
  return result;
}

const QUALITY_NEGOTIATION_CASES: readonly {
  readonly label: string;
  readonly accept?: string;
  readonly userAgent?: string;
  readonly expectMarkdown: boolean;
}[] = [
  {
    label: "prefers HTML when text/html has higher q than text/markdown",
    accept: "text/html;q=0.9, text/markdown;q=0.5",
    expectMarkdown: false,
  },
  {
    label: "prefers Markdown when text/markdown has higher q than text/html",
    accept: "text/markdown;q=0.9, text/html;q=0.8",
    expectMarkdown: true,
  },
  {
    label: "prefers Markdown when text/markdown has implicit q=1 over text/html;q=0.8",
    accept: "text/markdown, text/html;q=0.8",
    expectMarkdown: true,
  },
  {
    label: "serves HTML for wildcard */*",
    accept: "*/*",
    expectMarkdown: false,
  },
  {
    label: "serves HTML when text/markdown has q=0",
    accept: "text/markdown;q=0",
    expectMarkdown: false,
  },
  {
    label: "prefers Markdown on equal q=0.8 tie between text/markdown and text/html",
    accept: "text/markdown;q=0.8, text/html;q=0.8",
    expectMarkdown: true,
  },
  {
    label: "serves HTML when */* outranks text/markdown",
    accept: "text/markdown;q=0.5, */*;q=0.8",
    expectMarkdown: false,
  },
  {
    label: "serves HTML when Accept header is absent",
    expectMarkdown: false,
  },
  {
    label: "serves HTML for ClaudeBot User-Agent when Accept is text/html (no UA cloaking)",
    accept: "text/html",
    userAgent: "ClaudeBot/1.0",
    expectMarkdown: false,
  },
];

const MALICIOUS_RAW_URLS: readonly { readonly label: string; readonly url: string }[] = [
  { label: "dot-dot segment", url: "https://blog.example.com/posts/../secret" },
  { label: "percent-encoded root dot-dot", url: "https://blog.example.com/%2e%2e/secret" },
  { label: "percent-encoded nested dot-dot", url: "https://blog.example.com/posts/%2e%2e/etc/passwd" },
  { label: "percent-encoded single dot", url: "https://blog.example.com/posts/%2e/foo" },
  { label: "raw backslash", url: "https://blog.example.com/posts\\secret" },
  { label: "percent-encoded backslash", url: "https://blog.example.com/posts/%5csecret" },
  { label: "percent-encoded slash", url: "https://blog.example.com/posts/foo%2fbar" },
  { label: "percent-encoded null byte", url: "https://blog.example.com/posts/%00bar" },
  { label: "double-slash path", url: "https://blog.example.com//evil.com/" },
  { label: "invalid percent encoding", url: "https://blog.example.com/posts/%ZZ" },
  { label: "non-HTTP file protocol", url: "file:///index.html" },
];

describe("CLI --edge argument parsing and help output", () => {
  it("parses build --static with --edge cloudflare|vercel|netlify|both|all and --headers", () => {
    for (const target of ["cloudflare", "vercel", "netlify", "both", "all"] as const) {
      expect(
        parseCliArgs(["build", "--static", "./site", "--edge", target]),
      ).toEqual({
        kind: "build_static",
        dir: "./site",
        edge: target,
      });

      expect(
        parseCliArgs(["build", "--static=./site", `--edge=${target}`, `--headers=${target}`]),
      ).toEqual({
        kind: "build_static",
        dir: "./site",
        edge: target,
        headers: target,
      });
    }
  });

  it("plans functions/_middleware.js, middleware.js, and netlify edge on init --static --edge all --dry-run without writing", async () => {
    const workDir = await createTempDir("talvy-edge-dry-run-");
    await cp(staticBlogDir, workDir, { recursive: true });

    const stdout: string[] = [];
    const stderr: string[] = [];
    const exitCode = await runCli(
      ["init", "--static", "--dir", workDir, "--edge", "all", "--headers", "all", "--dry-run"],
      {
        stdout: (line) => stdout.push(line),
        stderr: (line) => stderr.push(line),
      },
    );

    expect(exitCode).toBe(0);
    expect(stderr).toEqual([]);
    const combinedOutput = stdout.join("\n");
    expect(combinedOutput).toContain("nothing written");
    expect(combinedOutput).toContain("  - _headers");
    expect(combinedOutput).toContain("  - vercel.json");
    expect(combinedOutput).toContain("  - functions/_middleware.js");
    expect(combinedOutput).toContain("  - middleware.js");
    expect(combinedOutput).toContain("  - netlify/edge-functions/talvy-markdown.js");
    expect(combinedOutput).toContain("  - netlify.toml");
    expect(existsSync(join(workDir, "functions", "_middleware.js"))).toBe(false);
    expect(existsSync(join(workDir, "middleware.js"))).toBe(false);
    expect(existsSync(join(workDir, "netlify", "edge-functions", "talvy-markdown.js"))).toBe(false);
    expect(existsSync(join(workDir, "netlify.toml"))).toBe(false);
    expect(existsSync(join(workDir, "llms.txt"))).toBe(false);
  });

  it("rejects invalid --edge values with a clear error", async () => {
    expect(() =>
      parseCliArgs(["build", "--static", "./site", "--edge", "fastly"]),
    ).toThrow(/--edge must be "cloudflare", "vercel", "netlify", "both", or "all"/);

    expect(() =>
      parseCliArgs(["init", "--static", "--edge=fastly"]),
    ).toThrow(/--edge must be "cloudflare", "vercel", "netlify", "both", or "all"/);

    const stderr: string[] = [];
    const exitCode = await runCli(
      ["build", "--static", staticBlogDir, "--edge", "fastly"],
      { stderr: (line) => stderr.push(line) },
    );
    expect(exitCode).toBe(1);
    expect(stderr.join("\n")).toContain(
      '--edge must be "cloudflare", "vercel", "netlify", "both", or "all"',
    );
  });

  it("rejects init --edge cloudflare without --static", async () => {
    expect(() =>
      parseCliArgs(["init", "--edge", "cloudflare"]),
    ).toThrow(/--edge require --static/);

    const stderr: string[] = [];
    const exitCode = await runCli(
      ["init", "--edge", "cloudflare"],
      { stderr: (line) => stderr.push(line) },
    );
    expect(exitCode).toBe(1);
    expect(stderr.join("\n")).toContain("--edge require --static");
  });

  it("documents --edge and --headers cloudflare|vercel|netlify|both|all in formatHelpText()", () => {
    const help = formatHelpText();
    expect(help).toContain("init --static");
    expect(help).toContain("build --static");
    expect(help).toContain("--headers cloudflare|vercel|netlify|both|all");
    expect(help).toContain("--edge cloudflare|vercel|netlify|both|all");
  });
});

describe("static build edge output against examples/static-blog", () => {
  it("emits zero-dependency functions/_middleware.js and middleware.js for edge: both", async () => {
    const outDir = await createTempDir("talvy-edge-both-");
    const result = await runBuildStaticCommand({
      dir: staticBlogDir,
      outDir,
      edge: "both",
    });

    expect(result.written).toBe(true);
    expect(result.files).toContain("functions/_middleware.js");
    expect(result.files).toContain("middleware.js");

    const cfSource = await readFile(join(outDir, "functions", "_middleware.js"), "utf8");
    const vercelSource = await readFile(join(outDir, "middleware.js"), "utf8");

    for (const source of [cfSource, vercelSource]) {
      expect(source).not.toMatch(/^\s*import\s/m);
      expect(source).not.toMatch(/\bimport\s*\(/);
      expect(source).not.toMatch(/\brequire\s*\(/);
    }
  });

  it("emits only functions/_middleware.js for cloudflare and only middleware.js for vercel", async () => {
    const cfOutDir = await createTempDir("talvy-edge-cf-only-");
    const cfResult = await runBuildStaticCommand({
      dir: staticBlogDir,
      outDir: cfOutDir,
      edge: "cloudflare",
    });
    expect(cfResult.files).toContain("functions/_middleware.js");
    expect(cfResult.files).not.toContain("middleware.js");
    expect(existsSync(join(cfOutDir, "functions", "_middleware.js"))).toBe(true);
    expect(existsSync(join(cfOutDir, "middleware.js"))).toBe(false);

    const vercelOutDir = await createTempDir("talvy-edge-vercel-only-");
    const vercelResult = await runBuildStaticCommand({
      dir: staticBlogDir,
      outDir: vercelOutDir,
      edge: "vercel",
    });
    expect(vercelResult.files).toContain("middleware.js");
    expect(vercelResult.files).not.toContain("functions/_middleware.js");
    expect(existsSync(join(vercelOutDir, "middleware.js"))).toBe(true);
    expect(existsSync(join(vercelOutDir, "functions", "_middleware.js"))).toBe(false);
  });

  it("is byte-idempotent across repeated in-place and --out rebuilds with no duplicate file entries", async () => {
    const inPlaceDir = await createTempDir("talvy-edge-inplace-");
    await cp(staticBlogDir, inPlaceDir, { recursive: true });

    const firstInPlace = await runBuildStaticCommand({
      dir: inPlaceDir,
      edge: "both",
    });
    const cfFirstInPlace = await readFile(join(inPlaceDir, "functions", "_middleware.js"), "utf8");
    const vercelFirstInPlace = await readFile(join(inPlaceDir, "middleware.js"), "utf8");
    const indexFirstInPlace = await readFile(join(inPlaceDir, "index.html"), "utf8");
    const postFirstInPlace = await readFile(
      join(inPlaceDir, "posts", "postgres-autovacuum-tuning.html"),
      "utf8",
    );

    const secondInPlace = await runBuildStaticCommand({
      dir: inPlaceDir,
      edge: "both",
    });
    const cfSecondInPlace = await readFile(join(inPlaceDir, "functions", "_middleware.js"), "utf8");
    const vercelSecondInPlace = await readFile(join(inPlaceDir, "middleware.js"), "utf8");
    const indexSecondInPlace = await readFile(join(inPlaceDir, "index.html"), "utf8");
    const postSecondInPlace = await readFile(
      join(inPlaceDir, "posts", "postgres-autovacuum-tuning.html"),
      "utf8",
    );

    expect(cfSecondInPlace).toBe(cfFirstInPlace);
    expect(vercelSecondInPlace).toBe(vercelFirstInPlace);
    expect(indexSecondInPlace).toBe(indexFirstInPlace);
    expect(postSecondInPlace).toBe(postFirstInPlace);
    expect(new Set(firstInPlace.files).size).toBe(firstInPlace.files.length);
    expect(new Set(secondInPlace.files).size).toBe(secondInPlace.files.length);
    expect(secondInPlace.files).toEqual(firstInPlace.files);

    const outDir = await createTempDir("talvy-edge-out-idempotent-");
    const firstOut = await runBuildStaticCommand({
      dir: staticBlogDir,
      outDir,
      edge: "both",
    });
    const cfFirstOut = await readFile(join(outDir, "functions", "_middleware.js"), "utf8");
    const vercelFirstOut = await readFile(join(outDir, "middleware.js"), "utf8");
    const indexFirstOut = await readFile(join(outDir, "index.html"), "utf8");

    const secondOut = await runBuildStaticCommand({
      dir: staticBlogDir,
      outDir,
      edge: "both",
    });
    const cfSecondOut = await readFile(join(outDir, "functions", "_middleware.js"), "utf8");
    const vercelSecondOut = await readFile(join(outDir, "middleware.js"), "utf8");
    const indexSecondOut = await readFile(join(outDir, "index.html"), "utf8");

    expect(cfSecondOut).toBe(cfFirstOut);
    expect(vercelSecondOut).toBe(vercelFirstOut);
    expect(indexSecondOut).toBe(indexFirstOut);
    expect(new Set(firstOut.files).size).toBe(firstOut.files.length);
    expect(new Set(secondOut.files).size).toBe(secondOut.files.length);
    expect(secondOut.files).toEqual(firstOut.files);

    const reBuiltOutDir = await createTempDir("talvy-edge-rebuilt-out-");
    const reBuiltFromInPlace = await runBuildStaticCommand({
      dir: inPlaceDir,
      outDir: reBuiltOutDir,
      edge: "both",
    });
    expect(new Set(reBuiltFromInPlace.files).size).toBe(reBuiltFromInPlace.files.length);
    expect(
      reBuiltFromInPlace.files.filter((f) => f === "functions/_middleware.js"),
    ).toHaveLength(1);
    expect(
      reBuiltFromInPlace.files.filter((f) => f === "middleware.js"),
    ).toHaveLength(1);
  });
});

describe("Cloudflare Pages onRequest runtime integration", () => {
  it("negotiates HTML, llms.txt, article Markdown, clean URLs, and HEAD requests against built static-blog", async () => {
    const outDir = await createTempDir("talvy-cf-runtime-");
    await runBuildStaticCommand({
      dir: staticBlogDir,
      outDir,
      edge: "cloudflare",
    });

    const { onRequest } = await importCloudflareMiddleware(outDir);
    const host = createDiskStaticHost(outDir);

    const expectedIndexHtml = await readFile(join(outDir, "index.html"), "utf8");
    const expectedLlmsTxt = await readFile(join(outDir, "llms.txt"), "utf8");
    const expectedArticleMd = await readFile(
      join(outDir, "posts", "postgres-autovacuum-tuning.md"),
      "utf8",
    );
    const expectedAboutMd = await readFile(join(outDir, "about.md"), "utf8");

    const htmlRes = await onRequest(
      host.createContext(
        new Request("https://blog.example.com/", {
          headers: { accept: "text/html" },
        }),
      ),
    );
    expect(htmlRes.status).toBe(200);
    expect(htmlRes.headers.get("content-type")).toContain("text/html");
    expect(htmlRes.headers.get("vary")).toBe("Accept");
    const linkHeader = htmlRes.headers.get("link") ?? "";
    expect(linkHeader).toContain('</.well-known/talvy.json>; rel="describedby"; type="application/json"');
    expect(linkHeader).toContain('</llms.txt>; rel="alternate"; type="text/markdown"');
    expect(await htmlRes.text()).toBe(expectedIndexHtml);
    expect(host.assetFetches).toHaveLength(0);

    for (const rootPath of ["/", "/index.html"]) {
      const mdRootRes = await onRequest(
        host.createContext(
          new Request(`https://blog.example.com${rootPath}`, {
            headers: { accept: "text/markdown" },
          }),
        ),
      );
      expect(mdRootRes.status).toBe(200);
      expect(mdRootRes.headers.get("content-type")).toBe("text/markdown; charset=utf-8");
      expect(mdRootRes.headers.get("vary")).toBe("Accept");
      expect(mdRootRes.headers.get("link")).toBe(linkHeader);
      expect(mdRootRes.headers.get("x-content-type-options")).toBe("nosniff");
      expect(await mdRootRes.text()).toBe(expectedLlmsTxt);
    }

    for (const articlePath of [
      "/posts/postgres-autovacuum-tuning",
      "/posts/postgres-autovacuum-tuning/",
      "/posts/postgres-autovacuum-tuning.html",
    ]) {
      const articleRes = await onRequest(
        host.createContext(
          new Request(`https://blog.example.com${articlePath}`, {
            headers: { accept: "text/markdown" },
          }),
        ),
      );
      expect(articleRes.status).toBe(200);
      expect(articleRes.headers.get("content-type")).toBe("text/markdown; charset=utf-8");
      expect(articleRes.headers.get("vary")).toBe("Accept");
      expect(articleRes.headers.get("link")).toBe(linkHeader);
      expect(articleRes.headers.get("x-content-type-options")).toBe("nosniff");

      const markdownBody = await articleRes.text();
      expect(markdownBody).toBe(expectedArticleMd);
      expect(markdownBody).toContain("Tuning PostgreSQL Autovacuum on High-Churn Tables");
      expect(markdownBody).not.toContain("Biweekly Dispatch");
      expect(markdownBody).not.toContain("primary-nav");
      expect(markdownBody).not.toContain("site-footer");
      expect(markdownBody).not.toContain("CC BY 4.0");
    }

    for (const aboutPath of ["/about", "/about/", "/about.html"]) {
      const aboutRes = await onRequest(
        host.createContext(
          new Request(`https://blog.example.com${aboutPath}`, {
            headers: { accept: "text/markdown" },
          }),
        ),
      );
      expect(aboutRes.status).toBe(200);
      expect(aboutRes.headers.get("content-type")).toBe("text/markdown; charset=utf-8");
      expect(await aboutRes.text()).toBe(expectedAboutMd);
    }

    for (const headPath of ["/", "/posts/postgres-autovacuum-tuning"]) {
      const headMd = await onRequest(
        host.createContext(
          new Request(`https://blog.example.com${headPath}`, {
            method: "HEAD",
            headers: { accept: "text/markdown" },
          }),
        ),
      );
      expect(headMd.status).toBe(200);
      expect(headMd.headers.get("content-type")).toBe("text/markdown; charset=utf-8");
      expect(headMd.headers.get("vary")).toBe("Accept");
      expect(headMd.headers.get("link")).toBe(linkHeader);
      expect(await headMd.text()).toBe("");

      const headHtml = await onRequest(
        host.createContext(
          new Request(`https://blog.example.com${headPath}`, {
            method: "HEAD",
            headers: { accept: "text/html" },
          }),
        ),
      );
      expect(headHtml.status).toBe(200);
      expect(headHtml.headers.get("content-type")).toContain("text/html");
      expect(headHtml.headers.get("vary")).toBe("Accept");
      expect(headHtml.headers.get("link")).toBe(linkHeader);
      expect(await headHtml.text()).toBe("");
    }
  });

  it("merges upstream Vary headers without duplicating Accept and handles 304 Not Modified", async () => {
    const outDir = await createTempDir("talvy-cf-vary-304-");
    await runBuildStaticCommand({
      dir: staticBlogDir,
      outDir,
      edge: "cloudflare",
    });

    const { onRequest } = await importCloudflareMiddleware(outDir);

    const mergedHost = createDiskStaticHost(outDir, {
      defaultVary: "Accept-Encoding",
    });
    const mergedRes = await onRequest(
      mergedHost.createContext(
        new Request("https://blog.example.com/", {
          headers: { accept: "text/html" },
        }),
      ),
    );
    expect(mergedRes.status).toBe(200);
    expect(mergedRes.headers.get("vary")).toBe("Accept-Encoding, Accept");

    const alreadyAcceptHost = createDiskStaticHost(outDir, {
      defaultVary: "Accept-Encoding, accept",
    });
    const dedupedRes = await onRequest(
      alreadyAcceptHost.createContext(
        new Request("https://blog.example.com/", {
          headers: { accept: "text/html" },
        }),
      ),
    );
    expect(dedupedRes.headers.get("vary")).toBe("Accept-Encoding, accept");

    const notModifiedRes = await onRequest({
      request: new Request("https://blog.example.com/", {
        headers: { accept: "text/html" },
      }),
      async next() {
        return new Response(null, {
          status: 304,
          headers: { etag: '"abc123"', vary: "Accept-Encoding" },
        });
      },
    });
    expect(notModifiedRes.status).toBe(304);
    expect(notModifiedRes.headers.get("vary")).toBe("Accept-Encoding, Accept");
    expect(notModifiedRes.headers.get("link")).toContain("/.well-known/talvy.json");
    expect(await notModifiedRes.text()).toBe("");
  });

  it("matches @talvy/core prefersMarkdown across the quality-weight matrix without UA cloaking", async () => {
    const outDir = await createTempDir("talvy-cf-qmatrix-");
    await runBuildStaticCommand({
      dir: staticBlogDir,
      outDir,
      edge: "cloudflare",
    });

    const { onRequest } = await importCloudflareMiddleware(outDir);
    const host = createDiskStaticHost(outDir);

    for (const testCase of QUALITY_NEGOTIATION_CASES) {
      expect(
        prefersMarkdown(testCase.accept ?? null),
        `core prefersMarkdown parity: ${testCase.label}`,
      ).toBe(testCase.expectMarkdown);

      const headers = new Headers();
      if (testCase.accept !== undefined) {
        headers.set("accept", testCase.accept);
      }
      if (testCase.userAgent !== undefined) {
        headers.set("user-agent", testCase.userAgent);
      }

      const response = await onRequest(
        host.createContext(
          new Request("https://blog.example.com/posts/postgres-autovacuum-tuning", {
            headers,
          }),
        ),
      );

      expect(response.status, testCase.label).toBe(200);
      if (testCase.expectMarkdown) {
        expect(response.headers.get("content-type"), testCase.label).toBe(
          "text/markdown; charset=utf-8",
        );
      } else {
        expect(response.headers.get("content-type"), testCase.label).toContain("text/html");
      }
    }
  });

  it("falls back safely without leaking internal paths or stack traces when a .md asset is missing or ASSETS.fetch throws", async () => {
    const outDir = await createTempDir("talvy-cf-missing-md-");
    await runBuildStaticCommand({
      dir: staticBlogDir,
      outDir,
      edge: "cloudflare",
    });
    await unlink(join(outDir, "about.md"));

    const { onRequest } = await importCloudflareMiddleware(outDir);
    const host = createDiskStaticHost(outDir);

    const missingAssetRes = await onRequest(
      host.createContext(
        new Request("https://blog.example.com/about", {
          headers: { accept: "text/markdown" },
        }),
      ),
    );
    expect(missingAssetRes.status).toBe(200);
    expect(missingAssetRes.headers.get("content-type")).toContain("text/html");
    expect(missingAssetRes.headers.get("vary")).toBe("Accept");
    expect(missingAssetRes.headers.get("link")).toContain("/.well-known/talvy.json");

    const throwingAssetRes = await onRequest({
      request: new Request("https://blog.example.com/about", {
        headers: { accept: "text/markdown" },
      }),
      env: {
        ASSETS: {
          async fetch() {
            throw new Error("ENOENT: /internal/secret/store/about.md");
          },
        },
      },
      async next() {
        return host.servePath("/about.html", "GET");
      },
    });
    expect(throwingAssetRes.status).toBe(200);
    const fallbackBody = await throwingAssetRes.text();
    expect(fallbackBody).not.toContain("/internal/secret/store");
    expect(fallbackBody).not.toContain("ENOENT");

    const doubleFailureRes = await onRequest({
      request: new Request("https://blog.example.com/about", {
        headers: { accept: "text/markdown" },
      }),
      env: {
        ASSETS: {
          async fetch() {
            throw new Error("ENOENT: /internal/secret/store/about.md");
          },
        },
      },
      async next() {
        throw new Error("Origin failure at /srv/private/handler.js:42");
      },
    });
    expect(doubleFailureRes.status).toBe(404);
    expect(doubleFailureRes.headers.get("x-content-type-options")).toBe("nosniff");
    const errorBody = await doubleFailureRes.text();
    expect(errorBody).toBe("Not Found");
    expect(errorBody).not.toContain("/internal/secret/store");
    expect(errorBody).not.toContain("/srv/private/handler.js");
  });
});

describe("Vercel Routing Middleware runtime integration", () => {
  it("exports config.matcher, passes HTML through, and rewrites Markdown routes while stripping query params", async () => {
    const outDir = await createTempDir("talvy-vercel-runtime-");
    await runBuildStaticCommand({
      dir: staticBlogDir,
      outDir,
      edge: "vercel",
    });

    const { config, default: middleware } = await importVercelMiddleware(outDir);
    expect(Array.isArray(config.matcher)).toBe(true);
    expect(config.matcher.length).toBeGreaterThan(0);

    const htmlRes = middleware(
      new Request("https://blog.example.com/", {
        headers: { accept: "text/html" },
      }),
    );
    expect(htmlRes.headers.get("x-middleware-next")).toBe("1");
    expect(htmlRes.headers.get("x-middleware-rewrite")).toBeNull();
    expect(htmlRes.headers.get("vary")).toBe("Accept-Encoding, Accept");
    const linkHeader = htmlRes.headers.get("link") ?? "";
    expect(linkHeader).toContain('</.well-known/talvy.json>; rel="describedby"; type="application/json"');
    expect(linkHeader).toContain('</llms.txt>; rel="alternate"; type="text/markdown"');

    for (const rootPath of ["/", "/index.html"]) {
      const rootMdRes = middleware(
        new Request(`https://blog.example.com${rootPath}`, {
          headers: { accept: "text/markdown" },
        }),
      );
      expect(rootMdRes.headers.get("x-middleware-rewrite")).toBe(
        "https://blog.example.com/llms.txt",
      );
      expect(rootMdRes.headers.get("x-middleware-next")).toBeNull();
      expect(rootMdRes.headers.get("content-type")).toBe("text/markdown; charset=utf-8");
      expect(rootMdRes.headers.get("vary")).toBe("Accept-Encoding, Accept");
      expect(rootMdRes.headers.get("link")).toBe(linkHeader);
      expect(rootMdRes.headers.get("x-content-type-options")).toBe("nosniff");
    }

    for (const articleUrl of [
      "https://blog.example.com/posts/postgres-autovacuum-tuning",
      "https://blog.example.com/posts/postgres-autovacuum-tuning/",
      "https://blog.example.com/posts/postgres-autovacuum-tuning.html",
      "https://blog.example.com/posts/postgres-autovacuum-tuning?foo=bar&token=untrusted",
    ]) {
      const articleRes = middleware(
        new Request(articleUrl, {
          headers: { accept: "text/markdown" },
        }),
      );
      expect(articleRes.headers.get("x-middleware-rewrite")).toBe(
        "https://blog.example.com/posts/postgres-autovacuum-tuning.md",
      );
      expect(articleRes.headers.get("content-type")).toBe("text/markdown; charset=utf-8");
      expect(articleRes.headers.get("vary")).toBe("Accept-Encoding, Accept");
      expect(articleRes.headers.get("link")).toBe(linkHeader);
      expect(articleRes.headers.get("x-content-type-options")).toBe("nosniff");
    }

    for (const aboutPath of ["/about", "/about/", "/about.html"]) {
      const aboutRes = middleware(
        new Request(`https://blog.example.com${aboutPath}`, {
          headers: { accept: "text/markdown" },
        }),
      );
      expect(aboutRes.headers.get("x-middleware-rewrite")).toBe(
        "https://blog.example.com/about.md",
      );
    }
  });

  it("matches the quality-weight matrix without User-Agent cloaking", async () => {
    const outDir = await createTempDir("talvy-vercel-qmatrix-");
    await runBuildStaticCommand({
      dir: staticBlogDir,
      outDir,
      edge: "vercel",
    });

    const { default: middleware } = await importVercelMiddleware(outDir);

    for (const testCase of QUALITY_NEGOTIATION_CASES) {
      const headers = new Headers();
      if (testCase.accept !== undefined) {
        headers.set("accept", testCase.accept);
      }
      if (testCase.userAgent !== undefined) {
        headers.set("user-agent", testCase.userAgent);
      }

      const response = middleware(
        new Request("https://blog.example.com/posts/postgres-autovacuum-tuning", {
          headers,
        }),
      );

      if (testCase.expectMarkdown) {
        expect(response.headers.get("x-middleware-rewrite"), testCase.label).toBe(
          "https://blog.example.com/posts/postgres-autovacuum-tuning.md",
        );
        expect(response.headers.get("x-middleware-next"), testCase.label).toBeNull();
      } else {
        expect(response.headers.get("x-middleware-next"), testCase.label).toBe("1");
        expect(response.headers.get("x-middleware-rewrite"), testCase.label).toBeNull();
      }
    }
  });
});

describe("static edge security boundaries and basePath support", () => {
  it("fails closed with 400 Bad Request on path traversal, invalid encoding, and non-HTTP URLs", async () => {
    const outDir = await createTempDir("talvy-edge-security-");
    await runBuildStaticCommand({
      dir: staticBlogDir,
      outDir,
      edge: "both",
    });

    const { onRequest } = await importCloudflareMiddleware(outDir);
    const { default: vercelMiddleware } = await importVercelMiddleware(outDir);

    for (const vector of MALICIOUS_RAW_URLS) {
      const host = createDiskStaticHost(outDir);
      const cfRes = await onRequest(
        host.createContext(
          createRawRequest(vector.url, {
            headers: { accept: "text/markdown" },
          }),
        ),
      );
      expect(cfRes.status, `Cloudflare ${vector.label}`).toBe(400);
      expect(cfRes.headers.get("x-content-type-options"), `Cloudflare ${vector.label}`).toBe(
        "nosniff",
      );
      expect(host.assetFetches, `Cloudflare ASSETS.fetch ${vector.label}`).toHaveLength(0);
      expect(host.nextCalls, `Cloudflare next() ${vector.label}`).toHaveLength(0);

      const vercelRes = vercelMiddleware(
        createRawRequest(vector.url, {
          headers: { accept: "text/markdown" },
        }),
      );
      expect(vercelRes.status, `Vercel ${vector.label}`).toBe(400);
      expect(vercelRes.headers.get("x-middleware-rewrite"), `Vercel ${vector.label}`).toBeNull();
      expect(vercelRes.headers.get("x-middleware-next"), `Vercel ${vector.label}`).toBeNull();
      expect(vercelRes.headers.get("x-content-type-options"), `Vercel ${vector.label}`).toBe(
        "nosniff",
      );
    }
  });

  it("passes non-GET/HEAD methods through without rewriting", async () => {
    const outDir = await createTempDir("talvy-edge-methods-");
    await runBuildStaticCommand({
      dir: staticBlogDir,
      outDir,
      edge: "both",
    });

    const { onRequest } = await importCloudflareMiddleware(outDir);
    const { default: vercelMiddleware } = await importVercelMiddleware(outDir);

    for (const method of ["POST", "PUT", "DELETE"] as const) {
      const host = createDiskStaticHost(outDir);
      const cfRes = await onRequest(
        host.createContext(
          new Request("https://blog.example.com/posts/postgres-autovacuum-tuning", {
            method,
            headers: { accept: "text/markdown" },
          }),
        ),
      );
      expect(host.assetFetches).toHaveLength(0);
      expect(host.nextCalls).toEqual(["/posts/postgres-autovacuum-tuning"]);
      expect(cfRes.headers.get("content-type")).toContain("text/html");

      const vercelRes = vercelMiddleware(
        new Request("https://blog.example.com/posts/postgres-autovacuum-tuning", {
          method,
          headers: { accept: "text/markdown" },
        }),
      );
      expect(vercelRes.headers.get("x-middleware-next")).toBe("1");
      expect(vercelRes.headers.get("x-middleware-rewrite")).toBeNull();
    }
  });

  it("passes unknown routes and Object.prototype property names through without rewriting", async () => {
    const outDir = await createTempDir("talvy-edge-allowlist-");
    await runBuildStaticCommand({
      dir: staticBlogDir,
      outDir,
      edge: "both",
    });

    const { onRequest } = await importCloudflareMiddleware(outDir);
    const { default: vercelMiddleware } = await importVercelMiddleware(outDir);

    for (const unknownPath of [
      "/nonexistent",
      "/styles.css",
      "/constructor",
      "/__proto__",
      "/toString",
    ]) {
      const host = createDiskStaticHost(outDir);
      const cfRes = await onRequest(
        host.createContext(
          new Request(`https://blog.example.com${unknownPath}`, {
            headers: { accept: "text/markdown" },
          }),
        ),
      );
      expect(host.assetFetches, `Cloudflare ${unknownPath}`).toHaveLength(0);
      expect(host.nextCalls, `Cloudflare ${unknownPath}`).toEqual([unknownPath]);
      if (unknownPath === "/styles.css") {
        expect(cfRes.status).toBe(200);
        expect(cfRes.headers.get("content-type")).toContain("text/css");
      } else {
        expect(cfRes.status).toBe(404);
      }

      const vercelRes = vercelMiddleware(
        new Request(`https://blog.example.com${unknownPath}`, {
          headers: { accept: "text/markdown" },
        }),
      );
      expect(vercelRes.headers.get("x-middleware-next"), `Vercel ${unknownPath}`).toBe("1");
      expect(vercelRes.headers.get("x-middleware-rewrite"), `Vercel ${unknownPath}`).toBeNull();
    }
  });

  it("rejects CRLF characters in linkHeader at build time with TalvyError", () => {
    for (const badLinkHeader of [
      "</llms.txt>; rel=\"alternate\"\r\nX-Injected: evil",
      "</llms.txt>; rel=\"alternate\"\nX-Injected: evil",
      "</llms.txt>; rel=\"alternate\"\rX-Injected: evil",
    ]) {
      expect(() =>
        renderCloudflareEdgeMiddleware({
          pages: [],
          linkHeader: badLinkHeader,
        }),
      ).toThrow(TalvyError);

      expect(() =>
        renderVercelEdgeMiddleware({
          pages: [],
          linkHeader: badLinkHeader,
        }),
      ).toThrow(TalvyError);
    }
  });

  it("scopes routes, rewrites, and Link headers to basePath and leaves paths outside basePath untouched", async () => {
    const outDir = await createTempDir("talvy-edge-basepath-");
    await runBuildStaticCommand({
      dir: staticBlogDir,
      outDir,
      origin: "https://blog.example.com",
      basePath: "/blog",
      edge: "both",
    });

    const { onRequest } = await importCloudflareMiddleware(outDir);
    const { config, default: vercelMiddleware } = await importVercelMiddleware(outDir);
    const host = createDiskStaticHost(outDir, { basePath: "/blog" });

    expect(config.matcher.some((entry) => entry.startsWith("/blog"))).toBe(true);

    const expectedLlms = await readFile(join(outDir, "llms.txt"), "utf8");
    const expectedArticle = await readFile(
      join(outDir, "posts", "postgres-autovacuum-tuning.md"),
      "utf8",
    );

    for (const baseRoot of ["/blog", "/blog/", "/blog/index.html"]) {
      const cfRoot = await onRequest(
        host.createContext(
          new Request(`https://blog.example.com${baseRoot}`, {
            headers: { accept: "text/markdown" },
          }),
        ),
      );
      expect(cfRoot.status, `Cloudflare ${baseRoot}`).toBe(200);
      expect(cfRoot.headers.get("content-type")).toBe("text/markdown; charset=utf-8");
      expect(cfRoot.headers.get("link")).toContain(
        "<https://blog.example.com/blog/.well-known/talvy.json>",
      );
      expect(cfRoot.headers.get("link")).toContain("<https://blog.example.com/blog/llms.txt>");
      expect(await cfRoot.text()).toBe(expectedLlms);

      const vercelRoot = vercelMiddleware(
        new Request(`https://blog.example.com${baseRoot}`, {
          headers: { accept: "text/markdown" },
        }),
      );
      expect(vercelRoot.headers.get("x-middleware-rewrite"), `Vercel ${baseRoot}`).toBe(
        "https://blog.example.com/blog/llms.txt",
      );
    }

    for (const articlePath of [
      "/blog/posts/postgres-autovacuum-tuning",
      "/blog/posts/postgres-autovacuum-tuning/",
      "/blog/posts/postgres-autovacuum-tuning.html",
    ]) {
      const cfArticle = await onRequest(
        host.createContext(
          new Request(`https://blog.example.com${articlePath}`, {
            headers: { accept: "text/markdown" },
          }),
        ),
      );
      expect(cfArticle.status, `Cloudflare ${articlePath}`).toBe(200);
      expect(await cfArticle.text()).toBe(expectedArticle);

      const vercelArticle = vercelMiddleware(
        new Request(`https://blog.example.com${articlePath}`, {
          headers: { accept: "text/markdown" },
        }),
      );
      expect(vercelArticle.headers.get("x-middleware-rewrite"), `Vercel ${articlePath}`).toBe(
        "https://blog.example.com/blog/posts/postgres-autovacuum-tuning.md",
      );
    }

    const outsideHost = createDiskStaticHost(outDir, { basePath: "/blog" });
    const cfOutside = await onRequest(
      outsideHost.createContext(
        new Request("https://blog.example.com/", {
          headers: { accept: "text/markdown" },
        }),
      ),
    );
    expect(outsideHost.assetFetches).toHaveLength(0);
    expect(outsideHost.nextCalls).toEqual(["/"]);
    expect(cfOutside.status).toBe(404);

    const vercelOutside = vercelMiddleware(
      new Request("https://blog.example.com/", {
        headers: { accept: "text/markdown" },
      }),
    );
    expect(vercelOutside.headers.get("x-middleware-next")).toBe("1");
    expect(vercelOutside.headers.get("x-middleware-rewrite")).toBeNull();
  });

  it("excludes reserved discovery routes (llms.txt, .well-known, talvy) from clean-URL shadowing in buildStaticEdgeRouteTable", () => {
    const baseRecord = {
      kind: "page" as const,
      title: "Page",
      date: null,
      author: null,
      category: null,
      tags: [] as string[],
      wordCount: 10,
      readingTimeMin: 1,
      headings: [] as string[],
      excerpt: "Excerpt",
    };

    const routes = buildStaticEdgeRouteTable({
      pages: [
        { ...baseRecord, id: "index", url: "/", markdownUrl: "/index.md" },
        { ...baseRecord, id: "llms.txt", url: "/llms.txt.html", markdownUrl: "/llms.txt.md" },
        { ...baseRecord, id: "talvy", url: "/talvy.html", markdownUrl: "/talvy.md" },
        {
          ...baseRecord,
          id: "talvy/index",
          url: "/talvy/index.html",
          markdownUrl: "/talvy/index.md",
        },
        {
          ...baseRecord,
          id: ".well-known/talvy.json",
          url: "/.well-known/talvy.json.html",
          markdownUrl: "/.well-known/talvy.json.md",
        },
        { ...baseRecord, id: "about", url: "/about.html", markdownUrl: "/about.md" },
      ],
    });

    expect(routes["/llms.txt"]).toBeUndefined();
    expect(routes["/llms.txt/"]).toBeUndefined();
    expect(routes["/talvy"]).toBeUndefined();
    expect(routes["/talvy/"]).toBeUndefined();
    expect(routes["/talvy/index.html"]).toBeUndefined();
    expect(routes["/.well-known"]).toBeUndefined();
    expect(routes["/.well-known/talvy.json"]).toBeUndefined();
    expect(routes["/"]).toBe("/llms.txt");
    expect(routes["/about"]).toBe("/about.md");

    const scopedRoutes = buildStaticEdgeRouteTable({
      basePath: "/blog",
      pages: [
        { ...baseRecord, id: "index", url: "/blog/", markdownUrl: "/blog/index.md" },
        {
          ...baseRecord,
          id: "llms.txt",
          url: "/blog/llms.txt.html",
          markdownUrl: "/blog/llms.txt.md",
        },
      ],
    });
    expect(scopedRoutes["/blog/llms.txt"]).toBeUndefined();
    expect(scopedRoutes["/blog/llms.txt/"]).toBeUndefined();
    expect(scopedRoutes["/blog/"]).toBe("/blog/llms.txt");
  });

  it("excludes api/ in Vercel matcher, preserves Vary/Link headers across middleware composition, and handles adversarial Accept headers linearly", async () => {
    const outDir = await createTempDir("talvy-edge-p16e-");
    await runBuildStaticCommand({
      dir: staticBlogDir,
      outDir,
      edge: "both",
    });

    const { onRequest } = await importCloudflareMiddleware(outDir);
    const { config, default: vercelMiddleware } = await importVercelMiddleware(outDir);

    // Matcher excludes /api/* while matching normal pages
    const matcherRegex = new RegExp(`^${config.matcher[0]}$`);
    expect(matcherRegex.test("/api/health")).toBe(false);
    expect(matcherRegex.test("/api/v1/users")).toBe(false);
    expect(matcherRegex.test("/_vercel/insights/script.js")).toBe(false);
    expect(matcherRegex.test("/talvy/index.json")).toBe(false);
    expect(matcherRegex.test("/.well-known/talvy.json")).toBe(false);
    expect(matcherRegex.test("/posts/postgres-autovacuum-tuning")).toBe(true);
    expect(matcherRegex.test("/about")).toBe(true);

    // Vercel middleware merges upstream Vary and Link without clobbering or duplicating
    const upstreamResponse = new Response(null, {
      headers: {
        vary: "Origin, Accept-Encoding",
        link: '</feed.xml>; rel="alternate"; type="application/rss+xml"',
        "x-upstream": "preserved",
      },
    });
    const mergedHtmlRes = vercelMiddleware(
      new Request("https://blog.example.com/", { headers: { accept: "text/html" } }),
      upstreamResponse,
    );
    expect(mergedHtmlRes.headers.get("vary")).toBe("Origin, Accept-Encoding, Accept");
    expect(mergedHtmlRes.headers.get("link")).toContain('</feed.xml>; rel="alternate"');
    expect(mergedHtmlRes.headers.get("link")).toContain("/.well-known/talvy.json");
    expect(mergedHtmlRes.headers.get("x-upstream")).toBe("preserved");

    // Passing wildcard Vary: * stays *
    const wildcardRes = vercelMiddleware(
      new Request("https://blog.example.com/about", { headers: { accept: "text/markdown" } }),
      { headers: { vary: "*" } },
    );
    expect(wildcardRes.headers.get("vary")).toBe("*");
    expect(wildcardRes.headers.get("x-middleware-rewrite")).toBe(
      "https://blog.example.com/about.md",
    );

    // Re-applying LINK_HEADER does not duplicate it
    const existingLink = mergedHtmlRes.headers.get("link") ?? "";
    const dedupedLinkRes = vercelMiddleware(
      new Request("https://blog.example.com/", { headers: { accept: "text/html" } }),
      new Headers({ link: existingLink }),
    );
    expect(dedupedLinkRes.headers.get("link")).toBe(existingLink);

    // Adversarial Accept header with thousands of escaped quotes finishes linearly (< 50ms)
    const hostileAccept = `"${'\\"'.repeat(1900)}, text/markdown`;
    const host = createDiskStaticHost(outDir);
    const start = performance.now();
    const cfRes = await onRequest(
      host.createContext(
        new Request("https://blog.example.com/about", {
          headers: { accept: hostileAccept },
        }),
      ),
    );
    const vercelRes = vercelMiddleware(
      new Request("https://blog.example.com/about", {
        headers: { accept: hostileAccept },
      }),
    );
    const elapsedMs = performance.now() - start;
    expect(elapsedMs).toBeLessThan(50);
    expect(cfRes.status).toBe(200);
    expect(vercelRes.headers.get("x-middleware-next")).toBe("1");
  });
});

describe("local HTTP server integration with generated Cloudflare middleware", () => {
  it("serves real loopback HTTP responses for HTML, Markdown, HEAD, pass-through assets, and 400 traversal rejection", async () => {
    const outDir = await createTempDir("talvy-cf-http-");
    await runBuildStaticCommand({
      dir: staticBlogDir,
      outDir,
      edge: "cloudflare",
    });

    const { onRequest } = await importCloudflareMiddleware(outDir);
    const host = createDiskStaticHost(outDir);

    const expectedIndexHtml = await readFile(join(outDir, "index.html"), "utf8");
    const expectedLlmsTxt = await readFile(join(outDir, "llms.txt"), "utf8");
    const expectedArticleMd = await readFile(
      join(outDir, "posts", "postgres-autovacuum-tuning.md"),
      "utf8",
    );

    const server = createServer((req, res) => {
      void (async () => {
        const address = server.address() as AddressInfo;
        const rawUrl = `http://127.0.0.1:${address.port}${req.url ?? "/"}`;
        const requestLike: RequestLike = {
          method: req.method ?? "GET",
          url: rawUrl,
          headers: nodeHeadersToFetchHeaders(req.headers),
        };
        const response = await onRequest(host.createContext(requestLike));
        res.statusCode = response.status;
        response.headers.forEach((value, key) => {
          res.setHeader(key, value);
        });
        const bodyBuffer =
          requestLike.method.toUpperCase() === "HEAD"
            ? Buffer.alloc(0)
            : Buffer.from(await response.arrayBuffer());
        res.end(bodyBuffer);
      })().catch(() => {
        res.statusCode = 500;
        res.end("Internal Server Error");
      });
    });
    openServers.push(server);

    await new Promise<void>((resolveListen) => {
      server.listen(0, "127.0.0.1", () => resolveListen());
    });
    const { port } = server.address() as AddressInfo;
    const baseUrl = `http://127.0.0.1:${port}`;

    const htmlRes = await fetch(`${baseUrl}/`, {
      headers: { accept: "text/html" },
    });
    expect(htmlRes.status).toBe(200);
    expect(htmlRes.headers.get("content-type")).toContain("text/html");
    expect(htmlRes.headers.get("vary")).toBe("Accept");
    expect(htmlRes.headers.get("link")).toContain("/.well-known/talvy.json");
    expect(htmlRes.headers.get("link")).toContain("/llms.txt");
    expect(await htmlRes.text()).toBe(expectedIndexHtml);

    const mdRootRes = await fetch(`${baseUrl}/`, {
      headers: { accept: "text/markdown" },
    });
    expect(mdRootRes.status).toBe(200);
    expect(mdRootRes.headers.get("content-type")).toBe("text/markdown; charset=utf-8");
    expect(mdRootRes.headers.get("vary")).toBe("Accept");
    expect(mdRootRes.headers.get("x-content-type-options")).toBe("nosniff");
    expect(await mdRootRes.text()).toBe(expectedLlmsTxt);

    const mdArticleRes = await fetch(`${baseUrl}/posts/postgres-autovacuum-tuning`, {
      headers: { accept: "text/markdown" },
    });
    expect(mdArticleRes.status).toBe(200);
    expect(mdArticleRes.headers.get("content-type")).toBe("text/markdown; charset=utf-8");
    expect(await mdArticleRes.text()).toBe(expectedArticleMd);

    const headMdRes = await fetch(`${baseUrl}/posts/postgres-autovacuum-tuning`, {
      method: "HEAD",
      headers: { accept: "text/markdown" },
    });
    expect(headMdRes.status).toBe(200);
    expect(headMdRes.headers.get("content-type")).toBe("text/markdown; charset=utf-8");
    expect(headMdRes.headers.get("vary")).toBe("Accept");
    expect(await headMdRes.text()).toBe("");

    const cssRes = await fetch(`${baseUrl}/styles.css`, {
      headers: { accept: "text/markdown" },
    });
    expect(cssRes.status).toBe(200);
    expect(cssRes.headers.get("content-type")).toContain("text/css");

    const traversalStatus = await new Promise<number>((resolveStatus, rejectStatus) => {
      const req = httpRequest(
        {
          host: "127.0.0.1",
          port,
          method: "GET",
          path: "/posts/%2e%2e/etc/passwd",
          headers: { accept: "text/markdown" },
        },
        (res) => {
          res.resume();
          res.on("end", () => resolveStatus(res.statusCode ?? 0));
        },
      );
      req.on("error", rejectStatus);
      req.end();
    });
    expect(traversalStatus).toBe(400);
  });
});

function createStatefulNetlifyContext(
  initialRequest: RequestLike,
  serve: (req: RequestLike) => Promise<Response>,
): {
  readonly context: NetlifyContextLike;
  readonly nextCalls: readonly string[];
} {
  let currentRequest: RequestLike = initialRequest;
  const nextCalls: string[] = [];
  const initialOrigin = (() => {
    try {
      return new URL(initialRequest.url).origin;
    } catch {
      return null;
    }
  })();

  return {
    nextCalls,
    context: {
      async next(nextRequest?: Request): Promise<Response> {
        if (nextRequest instanceof Request) {
          const nextOrigin = new URL(nextRequest.url).origin;
          if (initialOrigin !== null && nextOrigin !== initialOrigin) {
            throw new TypeError("Cross-origin context.next(request) is not allowed on Netlify Edge.");
          }
          currentRequest = nextRequest;
        }
        const parsedUrl = new URL(currentRequest.url);
        nextCalls.push(parsedUrl.pathname);
        return serve(currentRequest);
      },
    },
  };
}

describe("Netlify headers and Edge Function runtime integration", () => {
  it("emits _headers, netlify.toml, and zero-dependency netlify/edge-functions/talvy-markdown.js with byte-idempotency and user netlify.toml preservation", async () => {
    const netlifyOnlyDir = await createTempDir("talvy-netlify-only-");
    const netlifyResult = await runBuildStaticCommand({
      dir: staticBlogDir,
      outDir: netlifyOnlyDir,
      headers: "netlify",
      edge: "netlify",
    });

    expect(netlifyResult.files).toContain("_headers");
    expect(netlifyResult.files).not.toContain("vercel.json");
    expect(netlifyResult.files).toContain("netlify/edge-functions/talvy-markdown.js");
    expect(netlifyResult.files).toContain("netlify.toml");
    expect(netlifyResult.files).not.toContain("functions/_middleware.js");
    expect(netlifyResult.files).not.toContain("middleware.js");
    expect(
      netlifyResult.warnings?.some(
        (warning) =>
          warning.includes("repository root") && warning.includes("edge_functions"),
      ),
    ).toBe(true);

    const headersContent = await readFile(join(netlifyOnlyDir, "_headers"), "utf8");
    expect(headersContent).toContain("Link: </.well-known/talvy.json>");
    expect(headersContent).toContain("Content-Type: text/markdown; charset=utf-8");

    const netlifyTomlContent = await readFile(join(netlifyOnlyDir, "netlify.toml"), "utf8");
    expect(netlifyTomlContent).toBe(
      [
        "# Generated by @talvy/cli. Do not edit by hand.",
        "[build]",
        '  publish = "."',
        '  edge_functions = "netlify/edge-functions"',
        "",
      ].join("\n"),
    );

    const edgeSource = await readFile(
      join(netlifyOnlyDir, "netlify", "edge-functions", "talvy-markdown.js"),
      "utf8",
    );
    expect(edgeSource).not.toMatch(/^\s*import\s/m);
    expect(edgeSource).not.toMatch(/\bimport\s*\(/);
    expect(edgeSource).not.toMatch(/\brequire\s*\(/);

    // Repeated --out build is byte-idempotent
    const secondNetlifyResult = await runBuildStaticCommand({
      dir: staticBlogDir,
      outDir: netlifyOnlyDir,
      headers: "netlify",
      edge: "netlify",
    });
    expect(await readFile(join(netlifyOnlyDir, "netlify.toml"), "utf8")).toBe(netlifyTomlContent);
    expect(
      await readFile(join(netlifyOnlyDir, "netlify", "edge-functions", "talvy-markdown.js"), "utf8"),
    ).toBe(edgeSource);
    expect(secondNetlifyResult.files).toEqual(netlifyResult.files);

    // Repeated in-place build is byte-idempotent with no --out root warning
    const inPlaceDir = await createTempDir("talvy-netlify-inplace-");
    await cp(staticBlogDir, inPlaceDir, { recursive: true });
    const inPlaceFirst = await runBuildStaticCommand({
      dir: inPlaceDir,
      edge: "netlify",
    });
    const inPlaceTomlFirst = await readFile(join(inPlaceDir, "netlify.toml"), "utf8");
    const inPlaceEdgeFirst = await readFile(
      join(inPlaceDir, "netlify", "edge-functions", "talvy-markdown.js"),
      "utf8",
    );
    expect(inPlaceFirst.warnings).toBeUndefined();
    const inPlaceSecond = await runBuildStaticCommand({
      dir: inPlaceDir,
      edge: "netlify",
    });
    expect(await readFile(join(inPlaceDir, "netlify.toml"), "utf8")).toBe(inPlaceTomlFirst);
    expect(
      await readFile(join(inPlaceDir, "netlify", "edge-functions", "talvy-markdown.js"), "utf8"),
    ).toBe(inPlaceEdgeFirst);
    expect(inPlaceSecond.files).toEqual(inPlaceFirst.files);
    expect(inPlaceSecond.files.filter((file) => file === "netlify.toml")).toHaveLength(1);

    const allOutDir = await createTempDir("talvy-edge-all-");
    const allResult = await runBuildStaticCommand({
      dir: staticBlogDir,
      outDir: allOutDir,
      headers: "all",
      edge: "all",
    });
    expect(allResult.files).toContain("_headers");
    expect(allResult.files).toContain("vercel.json");
    expect(allResult.files).toContain("functions/_middleware.js");
    expect(allResult.files).toContain("middleware.js");
    expect(allResult.files).toContain("netlify/edge-functions/talvy-markdown.js");
    expect(allResult.files).toContain("netlify.toml");
    expect(new Set(allResult.files).size).toBe(allResult.files.length);

    // Rebuild from the built directory to ensure no duplicate netlify edge or netlify.toml entries
    const rebuiltOutDir = await createTempDir("talvy-edge-all-rebuilt-");
    const rebuilt = await runBuildStaticCommand({
      dir: allOutDir,
      outDir: rebuiltOutDir,
      headers: "all",
      edge: "all",
    });
    expect(new Set(rebuilt.files).size).toBe(rebuilt.files.length);
    expect(
      rebuilt.files.filter((file) => file === "netlify/edge-functions/talvy-markdown.js"),
    ).toHaveLength(1);
    expect(rebuilt.files.filter((file) => file === "netlify.toml")).toHaveLength(1);

    // User-authored netlify.toml is never overwritten (in-place and --out) and triggers a warning
    const customToml = '[build]\n  command = "npm run build"\n  publish = "dist"\n';
    const userInPlaceDir = await createTempDir("talvy-netlify-user-inplace-");
    await cp(staticBlogDir, userInPlaceDir, { recursive: true });
    await writeFile(join(userInPlaceDir, "netlify.toml"), customToml, "utf8");

    const userInPlaceResult = await runBuildStaticCommand({
      dir: userInPlaceDir,
      edge: "netlify",
    });
    expect(await readFile(join(userInPlaceDir, "netlify.toml"), "utf8")).toBe(customToml);
    expect(userInPlaceResult.files).not.toContain("netlify.toml");
    expect(
      userInPlaceResult.warnings?.some(
        (warning) =>
          warning.includes("netlify.toml") &&
          warning.includes('edge_functions = "netlify/edge-functions"'),
      ),
    ).toBe(true);

    const userOutDir = await createTempDir("talvy-netlify-user-out-");
    const userOutResult = await runBuildStaticCommand({
      dir: userInPlaceDir,
      outDir: userOutDir,
      edge: "netlify",
    });
    expect(await readFile(join(userOutDir, "netlify.toml"), "utf8")).toBe(customToml);
    expect(
      userOutResult.warnings?.some(
        (warning) =>
          warning.includes("netlify.toml") &&
          warning.includes('edge_functions = "netlify/edge-functions"'),
      ),
    ).toBe(true);

    // Pre-existing user netlify.toml in --out (not in source) is also preserved
    const existingOutTomlDir = await createTempDir("talvy-netlify-existing-out-toml-");
    await writeFile(join(existingOutTomlDir, "netlify.toml"), customToml, "utf8");
    const existingOutTomlResult = await runBuildStaticCommand({
      dir: staticBlogDir,
      outDir: existingOutTomlDir,
      edge: "netlify",
    });
    expect(await readFile(join(existingOutTomlDir, "netlify.toml"), "utf8")).toBe(customToml);
    expect(existingOutTomlResult.files).not.toContain("netlify.toml");
    expect(
      existingOutTomlResult.warnings?.some((warning) => warning.includes("netlify.toml")),
    ).toBe(true);
  });

  it("prints a concrete netlify.toml edge_functions next step in CLI output for --out and in-place builds", async () => {
    const projectDir = await createTempDir("talvy-netlify-cli-next-");
    const srcDir = join(projectDir, "site");
    await cp(staticBlogDir, srcDir, { recursive: true });
    await mkdir(join(projectDir, "dist"), { recursive: true });

    const outStdout: string[] = [];
    const outStderr: string[] = [];
    const outCode = await runCli(
      ["build", "--static", "site", "--out", "dist", "--edge", "netlify"],
      {
        cwd: projectDir,
        stdout: (line) => outStdout.push(line),
        stderr: (line) => outStderr.push(line),
      },
    );
    expect(outCode).toBe(0);
    expect(outStderr).toEqual([]);
    const outOutput = outStdout.join("\n");
    expect(outOutput).toContain('edge_functions = "dist/netlify/edge-functions"');
    expect(outOutput).toContain("Netlify discovers Edge Functions from the repository root");

    const inPlaceStdout: string[] = [];
    const inPlaceStderr: string[] = [];
    const inPlaceCode = await runCli(
      ["init", "--static", "--edge", "all", "--dry-run"],
      {
        cwd: srcDir,
        stdout: (line) => inPlaceStdout.push(line),
        stderr: (line) => inPlaceStderr.push(line),
      },
    );
    expect(inPlaceCode).toBe(0);
    expect(inPlaceStderr).toEqual([]);
    expect(inPlaceStdout.join("\n")).toContain('edge_functions = "netlify/edge-functions"');
  });

  it("negotiates HTML, Markdown, HEAD, non-GET/HEAD passthrough, Vary/Link merging, 204/304, stateful fallback, traversal rejection, and basePath on Netlify Edge", async () => {
    const outDir = await createTempDir("talvy-netlify-runtime-");
    await runBuildStaticCommand({
      dir: staticBlogDir,
      outDir,
      edge: "netlify",
    });

    const { config, default: handler } = await importNetlifyMiddleware(outDir);
    expect(config).toEqual({
      path: "/*",
      excludedPath: ["/talvy/*", "/.well-known/*", "/llms.txt", "/*.md"],
    });
    expect(config.method).toBeUndefined();

    const host = createDiskStaticHost(outDir, { defaultVary: "Accept-Encoding" });
    const serveDisk = (req: RequestLike) => host.servePath(new URL(req.url).pathname, req.method);

    const expectedIndexHtml = await readFile(join(outDir, "index.html"), "utf8");
    const expectedLlmsTxt = await readFile(join(outDir, "llms.txt"), "utf8");
    const expectedArticleMd = await readFile(
      join(outDir, "posts", "postgres-autovacuum-tuning.md"),
      "utf8",
    );
    const expectedAboutHtml = await readFile(join(outDir, "about.html"), "utf8");

    // HTML pass-through
    const htmlReq = new Request("https://blog.example.com/", { headers: { accept: "text/html" } });
    const htmlCtx = createStatefulNetlifyContext(htmlReq, serveDisk);
    const htmlRes = await handler(htmlReq, htmlCtx.context);
    expect(htmlRes.status).toBe(200);
    expect(htmlRes.headers.get("content-type")).toContain("text/html");
    expect(htmlRes.headers.get("vary")).toBe("Accept-Encoding, Accept");
    const linkHeader = htmlRes.headers.get("link") ?? "";
    expect(linkHeader).toContain('</.well-known/talvy.json>; rel="describedby"; type="application/json"');
    expect(linkHeader).toContain('</llms.txt>; rel="alternate"; type="text/markdown"');
    expect(await htmlRes.text()).toBe(expectedIndexHtml);
    expect(htmlCtx.nextCalls).toEqual(["/"]);

    // Markdown negotiation: / and /index.html -> /llms.txt
    for (const rootPath of ["/", "/index.html"]) {
      const rootReq = new Request(`https://blog.example.com${rootPath}`, {
        headers: { accept: "text/markdown" },
      });
      const rootCtx = createStatefulNetlifyContext(rootReq, serveDisk);
      const mdRootRes = await handler(rootReq, rootCtx.context);
      expect(mdRootRes.status, rootPath).toBe(200);
      expect(mdRootRes.headers.get("content-type"), rootPath).toBe("text/markdown; charset=utf-8");
      expect(mdRootRes.headers.get("vary"), rootPath).toBe("Accept-Encoding, Accept");
      expect(mdRootRes.headers.get("link"), rootPath).toBe(linkHeader);
      expect(mdRootRes.headers.get("x-content-type-options"), rootPath).toBe("nosniff");
      expect(await mdRootRes.text()).toBe(expectedLlmsTxt);
      expect(rootCtx.nextCalls).toEqual(["/llms.txt"]);
    }

    // Clean URLs and .html routes -> .md
    for (const articlePath of [
      "/posts/postgres-autovacuum-tuning",
      "/posts/postgres-autovacuum-tuning/",
      "/posts/postgres-autovacuum-tuning.html",
    ]) {
      const req = new Request(`https://blog.example.com${articlePath}`, {
        headers: { accept: "text/markdown" },
      });
      const ctx = createStatefulNetlifyContext(req, serveDisk);
      const res = await handler(req, ctx.context);
      expect(res.status, articlePath).toBe(200);
      expect(res.headers.get("content-type"), articlePath).toBe("text/markdown; charset=utf-8");
      expect(await res.text()).toBe(expectedArticleMd);
      expect(ctx.nextCalls).toEqual(["/posts/postgres-autovacuum-tuning.md"]);
    }

    // HEAD null-body stripping for both Markdown and HTML
    for (const accept of ["text/markdown", "text/html"] as const) {
      const headReq = new Request("https://blog.example.com/posts/postgres-autovacuum-tuning", {
        method: "HEAD",
        headers: { accept },
      });
      const headCtx = createStatefulNetlifyContext(headReq, async (req) => {
        // Simulate an origin that still attaches a body to verify the middleware strips it on HEAD.
        const full = await host.servePath(new URL(req.url).pathname, "GET");
        return full;
      });
      const headRes = await handler(headReq, headCtx.context);
      expect(headRes.status, accept).toBe(200);
      expect(headRes.body, accept).toBeNull();
      expect(await headRes.text(), accept).toBe("");
      if (accept === "text/markdown") {
        expect(headRes.headers.get("content-type")).toBe("text/markdown; charset=utf-8");
      } else {
        expect(headRes.headers.get("content-type")).toContain("text/html");
      }
    }

    // POST / PUT / DELETE passthrough without rewriting
    for (const method of ["POST", "PUT", "DELETE"] as const) {
      const req = new Request("https://blog.example.com/posts/postgres-autovacuum-tuning", {
        method,
        headers: { accept: "text/markdown" },
      });
      const ctx = createStatefulNetlifyContext(req, serveDisk);
      const res = await handler(req, ctx.context);
      expect(ctx.nextCalls, method).toEqual(["/posts/postgres-autovacuum-tuning"]);
      expect(res.headers.get("content-type"), method).toContain("text/html");
    }

    // Vary: * preservation, Vary: Accept-Encoding merging, and Link deduplication
    const wildcardReq = new Request("https://blog.example.com/about", {
      headers: { accept: "text/markdown" },
    });
    const wildcardCtx = createStatefulNetlifyContext(wildcardReq, async () =>
      new Response("# About", {
        status: 200,
        headers: {
          "content-type": "text/markdown; charset=utf-8",
          vary: "*",
          link: '</feed.xml>; rel="alternate"; type="application/rss+xml"',
        },
      }),
    );
    const wildcardRes = await handler(wildcardReq, wildcardCtx.context);
    expect(wildcardRes.headers.get("vary")).toBe("*");
    expect(wildcardRes.headers.get("link")).toContain('</feed.xml>; rel="alternate"');
    expect(wildcardRes.headers.get("link")).toContain(linkHeader);

    const dedupeLinkReq = new Request("https://blog.example.com/", {
      headers: { accept: "text/html" },
    });
    const dedupeLinkCtx = createStatefulNetlifyContext(dedupeLinkReq, async () =>
      new Response("<html>ok</html>", {
        status: 200,
        headers: {
          "content-type": "text/html; charset=utf-8",
          vary: "Accept-Encoding, accept",
          link: linkHeader,
        },
      }),
    );
    const dedupeLinkRes = await handler(dedupeLinkReq, dedupeLinkCtx.context);
    expect(dedupeLinkRes.headers.get("vary")).toBe("Accept-Encoding, accept");
    expect(dedupeLinkRes.headers.get("link")).toBe(linkHeader);

    // 304 Not Modified and 204 No Content null-body handling
    const notModifiedReq = new Request("https://blog.example.com/", {
      headers: { accept: "text/html" },
    });
    const notModifiedCtx = createStatefulNetlifyContext(notModifiedReq, async () =>
      new Response(null, {
        status: 304,
        headers: { etag: '"v1"', vary: "Accept-Encoding" },
      }),
    );
    const notModifiedRes = await handler(notModifiedReq, notModifiedCtx.context);
    expect(notModifiedRes.status).toBe(304);
    expect(notModifiedRes.body).toBeNull();
    expect(notModifiedRes.headers.get("vary")).toBe("Accept-Encoding, Accept");
    expect(notModifiedRes.headers.get("link")).toBe(linkHeader);

    const noContentReq = new Request("https://blog.example.com/about", {
      headers: { accept: "text/markdown" },
    });
    const noContentCtx = createStatefulNetlifyContext(noContentReq, async () =>
      new Response(null, {
        status: 204,
        headers: { vary: "Accept-Encoding" },
      }),
    );
    const noContentRes = await handler(noContentReq, noContentCtx.context);
    expect(noContentRes.status).toBe(204);
    expect(noContentRes.body).toBeNull();
    expect(noContentRes.headers.get("content-type")).toBe("text/markdown; charset=utf-8");
    expect(noContentRes.headers.get("vary")).toBe("Accept-Encoding, Accept");

    // Quality-weight matrix without UA cloaking
    for (const testCase of QUALITY_NEGOTIATION_CASES) {
      const headers = new Headers();
      if (testCase.accept !== undefined) headers.set("accept", testCase.accept);
      if (testCase.userAgent !== undefined) headers.set("user-agent", testCase.userAgent);
      const req = new Request("https://blog.example.com/posts/postgres-autovacuum-tuning", {
        headers,
      });
      const ctx = createStatefulNetlifyContext(req, serveDisk);
      const res = await handler(req, ctx.context);
      if (testCase.expectMarkdown) {
        expect(res.headers.get("content-type"), testCase.label).toBe("text/markdown; charset=utf-8");
      } else {
        expect(res.headers.get("content-type"), testCase.label).toContain("text/html");
      }
    }

    // SPA 200 text/html fallback under Netlify's REAL stateful context.next(req):
    // must restore original HTML request rather than re-fetching the .md path
    const spaReq = new Request("https://blog.example.com/posts/postgres-autovacuum-tuning", {
      headers: { accept: "text/markdown" },
    });
    const spaCtx = createStatefulNetlifyContext(spaReq, async (req) => {
      const pathname = new URL(req.url).pathname;
      if (pathname.endsWith(".md")) {
        return new Response("<html>SPA fallback for missing md</html>", {
          status: 200,
          headers: { "content-type": "text/html; charset=utf-8" },
        });
      }
      return new Response("<html>Original Article HTML</html>", {
        status: 200,
        headers: { "content-type": "text/html; charset=utf-8" },
      });
    });
    const spaGuardRes = await handler(spaReq, spaCtx.context);
    expect(spaGuardRes.status).toBe(200);
    expect(spaGuardRes.headers.get("content-type")).toContain("text/html");
    expect(spaGuardRes.headers.get("vary")).toBe("Accept");
    expect(spaGuardRes.headers.get("link")).toBe(linkHeader);
    expect(await spaGuardRes.text()).toBe("<html>Original Article HTML</html>");
    expect(spaCtx.nextCalls).toEqual([
      "/posts/postgres-autovacuum-tuning.md",
      "/posts/postgres-autovacuum-tuning",
    ]);

    // Missing .md 404 fallback under stateful context.next(req) returns the original HTML page
    await unlink(join(outDir, "about.md"));
    const missingMdReq = new Request("https://blog.example.com/about", {
      headers: { accept: "text/markdown" },
    });
    const missingMdCtx = createStatefulNetlifyContext(missingMdReq, serveDisk);
    const missingMdRes = await handler(missingMdReq, missingMdCtx.context);
    expect(missingMdRes.status).toBe(200);
    expect(missingMdRes.headers.get("content-type")).toContain("text/html");
    expect(missingMdRes.headers.get("vary")).toBe("Accept-Encoding, Accept");
    expect(missingMdRes.headers.get("link")).toBe(linkHeader);
    expect(await missingMdRes.text()).toBe(expectedAboutHtml);
    expect(missingMdCtx.nextCalls).toEqual(["/about.md", "/about"]);

    // Thrown context.next(assetRequest) under stateful context.next(req) restores original HTML page
    const throwReq = new Request("https://blog.example.com/about", {
      headers: { accept: "text/markdown" },
    });
    const throwCtx = createStatefulNetlifyContext(throwReq, async (req) => {
      const pathname = new URL(req.url).pathname;
      if (pathname === "/about.md") {
        throw new Error("ENOENT: /internal/secret/store/about.md");
      }
      return serveDisk(req);
    });
    const throwRes = await handler(throwReq, throwCtx.context);
    expect(throwRes.status).toBe(200);
    expect(throwRes.headers.get("content-type")).toContain("text/html");
    const throwBody = await throwRes.text();
    expect(throwBody).toBe(expectedAboutHtml);
    expect(throwBody).not.toContain("/internal/secret/store");
    expect(throwBody).not.toContain("ENOENT");
    expect(throwCtx.nextCalls).toEqual(["/about.md", "/about"]);

    // Double failure fails closed with 404 Not Found and no leaked internal paths
    const doubleFailReq = new Request("https://blog.example.com/about", {
      headers: { accept: "text/markdown" },
    });
    const doubleFailCtx = createStatefulNetlifyContext(doubleFailReq, async () => {
      throw new Error("Internal failure at /srv/private/handler.js:42");
    });
    const doubleFailRes = await handler(doubleFailReq, doubleFailCtx.context);
    expect(doubleFailRes.status).toBe(404);
    expect(doubleFailRes.headers.get("x-content-type-options")).toBe("nosniff");
    const doubleFailBody = await doubleFailRes.text();
    expect(doubleFailBody).toBe("Not Found");
    expect(doubleFailBody).not.toContain("/srv/private/handler.js");

    // Fail-closed 400 on malicious raw URLs
    for (const vector of MALICIOUS_RAW_URLS) {
      let nextInvoked = false;
      const res = await handler(
        createRawRequest(vector.url, { headers: { accept: "text/markdown" } }),
        {
          async next() {
            nextInvoked = true;
            return new Response("unexpected", { status: 200 });
          },
        },
      );
      expect(res.status, `Netlify ${vector.label}`).toBe(400);
      expect(res.headers.get("x-content-type-options"), `Netlify ${vector.label}`).toBe("nosniff");
      expect(nextInvoked, `Netlify next() ${vector.label}`).toBe(false);
    }

    // CRLF injection rejected at build time
    expect(() =>
      renderNetlifyEdgeMiddleware({
        pages: [],
        linkHeader: '</llms.txt>; rel="alternate"\r\nX-Injected: evil',
      }),
    ).toThrow(TalvyError);

    // basePath scoping: config.path, config.excludedPath, and route negotiation
    const baseOutDir = await createTempDir("talvy-netlify-basepath-");
    await runBuildStaticCommand({
      dir: staticBlogDir,
      outDir: baseOutDir,
      origin: "https://blog.example.com",
      basePath: "/blog",
      edge: "netlify",
    });
    const { config: baseConfig, default: baseHandler } = await importNetlifyMiddleware(baseOutDir);
    expect(baseConfig).toEqual({
      path: ["/blog", "/blog/*"],
      excludedPath: [
        "/blog/talvy/*",
        "/blog/.well-known/*",
        "/blog/llms.txt",
        "/blog/*.md",
      ],
    });
    expect(baseConfig.method).toBeUndefined();

    const baseHost = createDiskStaticHost(baseOutDir, { basePath: "/blog" });
    const baseServe = (req: RequestLike) => baseHost.servePath(new URL(req.url).pathname, req.method);
    const baseReq = new Request("https://blog.example.com/blog/posts/postgres-autovacuum-tuning", {
      headers: { accept: "text/markdown" },
    });
    const baseCtx = createStatefulNetlifyContext(baseReq, baseServe);
    const baseRes = await baseHandler(baseReq, baseCtx.context);
    expect(baseRes.status).toBe(200);
    expect(baseRes.headers.get("content-type")).toBe("text/markdown; charset=utf-8");
    expect(baseRes.headers.get("link")).toContain(
      "<https://blog.example.com/blog/.well-known/talvy.json>",
    );
    expect(baseCtx.nextCalls).toEqual(["/blog/posts/postgres-autovacuum-tuning.md"]);
  });
});
