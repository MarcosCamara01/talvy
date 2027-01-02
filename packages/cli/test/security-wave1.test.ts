import { existsSync, readFileSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { STATIC_PUBLIC_CONTEXT } from "@talvy/core";
import { afterEach, describe, expect, it } from "vitest";
import { parseCliArgs, formatHelpText } from "../src/cli.js";
import { runBuildStaticCommand } from "../src/commands/build-static.js";
import { loadStaticSiteFromDir, runMcpStaticCommand } from "../src/commands/mcp-static.js";
import { runAuditCommand } from "../src/commands/audit.js";
import { introspectDrizzle } from "../src/introspect-drizzle.js";
import { introspectPrismaSource } from "../src/introspect-prisma.js";
import { CodeIndex } from "../src/source.js";
import { extractStaticPageFromHtml } from "../src/static/html-to-markdown.js";
import { isPathInsideRoot } from "../src/static/path-safety.js";
import { validateSameOriginAssetUrl } from "../src/static/browser-script-security.js";

const cliPackageDir = resolve(dirname(fileURLToPath(import.meta.url)), "..");

const tempDirs: string[] = [];

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) {
      await rm(dir, { recursive: true, force: true });
    }
  }
});

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

describe("CLI and static security/correctness regressions", () => {
  it("blocks HTML5 self-closing non-void tag smuggling and --!> comment differentials", () => {
    const html = [
      "<!doctype html><html><head><title>Safe Page</title>",
      '<script>const marker = "<!-- not a comment";</script>',
      "</head><body><main>",
      "<h1>Visible Heading</h1>",
      "<script/>SECRET_SCRIPT_PAYLOAD</script>",
      "<div hidden/>SECRET_HIDDEN_PAYLOAD</div>",
      "<!-- a --!><div hidden><!-- b -->SECRET_BANG_COMMENT</div>",
      "<p>Real body text.</p>",
      "</main></body></html>",
    ].join("\n");

    const { markdown, page } = extractStaticPageFromHtml({
      html,
      relativeHtmlPath: "index.html",
    });

    expect(markdown).toContain("Visible Heading");
    expect(markdown).toContain("Real body text.");
    expect(markdown).not.toContain("SECRET_SCRIPT_PAYLOAD");
    expect(markdown).not.toContain("SECRET_HIDDEN_PAYLOAD");
    expect(markdown).not.toContain("SECRET_BANG_COMMENT");
    expect(page.searchText).not.toContain("SECRET_SCRIPT_PAYLOAD");
    expect(page.searchText).not.toContain("SECRET_HIDDEN_PAYLOAD");
    expect(page.searchText).not.toContain("SECRET_BANG_COMMENT");
  });

  it("blocks Markdown link injection and backslash protocol-relative URLs", () => {
    const html = [
      "<!doctype html><html><head><title>Links</title></head><body><main>",
      '<a href="https://example.com/ok">click](javascript:alert(1)) [here</a>',
      '<a href="/\\evil.example/steal">Backslash link</a>',
      '<a href="\u200bjavascript:alert(1)">Bidi scheme</a>',
      "</main></body></html>",
    ].join("\n");

    const { markdown } = extractStaticPageFromHtml({
      html,
      relativeHtmlPath: "links.html",
    });

    expect(markdown).not.toMatch(/(?<!\\)\]\(javascript:/i);
    expect(markdown).toContain("\\](javascript:");
    expect(markdown).not.toContain("evil.example");
  });

  it("handles HTML5 optional closing tags and Astro custom block elements", () => {
    const html = [
      "<!doctype html><html><head><title>Astro</title></head><body><main>",
      "<ul><li>Alpha<li>Beta</ul>",
      "<dl><dt>Term<dd>Definition</dl>",
      "<table><tr><th>K<th>V<tr><td>A<td>B</table>",
      "<astro-island><h2>Island Title</h2><p>Island paragraph.</p></astro-island>",
      "</main></body></html>",
    ].join("\n");

    const { markdown } = extractStaticPageFromHtml({
      html,
      relativeHtmlPath: "astro.html",
    });

    expect(markdown).toContain("- Alpha");
    expect(markdown).toContain("- Beta");
    expect(markdown).toContain("Term");
    expect(markdown).toContain("Definition");
    expect(markdown).toContain("| K | V |");
    expect(markdown).toContain("| A | B |");
    expect(markdown).toContain("## Island Title");
    expect(markdown).toContain("Island paragraph.");
  });

  it("rejects cross-origin and protocol-relative static browser script URLs", () => {
    const origLocation = globalThis.location;
    Object.defineProperty(globalThis, "location", {
      value: new URL("https://site.example/blog/post"),
      configurable: true,
    });
    try {
      expect(validateSameOriginAssetUrl("/talvy/runtime.js")).toBe(
        "https://site.example/talvy/runtime.js",
      );
      expect(validateSameOriginAssetUrl("https://site.example/talvy/runtime.js")).toBe(
        "https://site.example/talvy/runtime.js",
      );
      expect(validateSameOriginAssetUrl("//evil.example/x.js")).toBeNull();
      expect(validateSameOriginAssetUrl("https://evil.example/x.js")).toBeNull();
      expect(validateSameOriginAssetUrl("/\\evil.example/x.js")).toBeNull();
      expect(validateSameOriginAssetUrl("https://user:pass@site.example/x.js")).toBeNull();
    } finally {
      Object.defineProperty(globalThis, "location", {
        value: origLocation,
        configurable: true,
      });
    }
  });

  it("allows ..foo filenames inside root while blocking parent traversal in isPathInsideRoot", () => {
    expect(isPathInsideRoot("/tmp/site", "/tmp/site/..foo")).toBe(true);
    expect(isPathInsideRoot("/tmp/site", "/tmp/site")).toBe(true);
    expect(isPathInsideRoot("/tmp/site", "/tmp/site-other/index.html")).toBe(false);
    expect(isPathInsideRoot("/tmp/site", "/tmp/other")).toBe(false);
  });

  it("preserves opposite hosting config on --headers, skips 404.html, warns on SPA shell, and guards </head> inside scripts", async () => {
    const src = await makeTempDir("talvy-static-src-");
    const out = await makeTempDir("talvy-static-out-");
    await writeFile(
      join(src, "index.html"),
      '<!doctype html><html><head><title>App</title><script>const x = "</head>";</script></head><body><div id="root"></div><script src="/app.js"></script></body></html>',
    );
    await writeFile(join(src, "404.html"), "<!doctype html><html><head><title>404</title></head><body>Not found</body></html>");
    await writeFile(join(src, "vercel.json"), '{"cleanUrls":true}\n');

    const result = await runBuildStaticCommand({
      dir: src,
      outDir: out,
      headers: "cloudflare",
      edge: "cloudflare",
    });

    expect(result.pagesCount).toBe(1);
    expect(result.warnings?.some((w) => w.includes("SPA shell"))).toBe(true);
    expect(existsSync(join(out, "vercel.json"))).toBe(true);
    expect(existsSync(join(out, "_headers"))).toBe(true);
    expect(existsSync(join(out, "404.html"))).toBe(true);

    // Ensure </head> inside <script> was not corrupted
    const builtIndex = await import("node:fs/promises").then((fs) =>
      fs.readFile(join(out, "index.html"), "utf8"),
    );
    expect(builtIndex).toContain('const x = "</head>";</script>');

    // Cloudflare edge middleware must not relabel SPA fallback HTML as text/markdown
    const mod = (await import(
      pathToFileURL(join(out, "functions", "_middleware.js")).href
    )) as {
      onRequest(ctx: {
        request: { method: string; url: string; headers: Headers };
        env: { ASSETS: { fetch(req: Request): Promise<Response> } };
        next(): Promise<Response>;
      }): Promise<Response>;
    };
    const res = await mod.onRequest({
      request: {
        method: "GET",
        url: "https://site.example/",
        headers: new Headers({ accept: "text/markdown" }),
      },
      env: {
        ASSETS: {
          async fetch() {
            return new Response("<html>SPA fallback</html>", {
              status: 200,
              headers: { "content-type": "text/html; charset=utf-8" },
            });
          },
        },
      },
      async next() {
        return new Response("<html>Origin HTML</html>", {
          status: 200,
          headers: { "content-type": "text/html; charset=utf-8" },
        });
      },
    });
    expect(res.headers.get("content-type")).toContain("text/html");
  });

  it("surfaces the actionable build hint in mcp --static when talvy/index.json is missing", async () => {
    const dir = await makeTempDir("talvy-mcp-missing-");
    await expect(runMcpStaticCommand({ dir })).rejects.toThrow(/talvy build --static/);
  });

  it("rejects empty --flag= values, supports call --url=, and never prints unscoped npx talvy", () => {
    expect(formatHelpText()).not.toMatch(/\bnpx talvy\b/);
    expect(() => parseCliArgs(["build", "--static", "./site", "--out="])).toThrow(/Missing value/);
    expect(() => parseCliArgs(["init", "--dir="])).toThrow(/Missing value/);
    expect(parseCliArgs(["call", "talvy_query", "{}", "--url=https://x.test/api/mcp"])).toEqual({
      kind: "call",
      tool: "talvy_query",
      input: "{}",
      url: "https://x.test/api/mcp",
    });
  });

  it("introspects Drizzle callback column builders", () => {
    const code = [
      'import { pgTable } from "drizzle-orm/pg-core";',
      'export const tickets = pgTable("tickets", ({ integer, text }) => ({',
      '  id: integer("id").primaryKey(),',
      '  title: text("title").notNull(),',
      "}));",
    ].join("\n");
    const index = new CodeIndex([{ path: "src/schema.ts", text: code }]);
    const tables = introspectDrizzle(index);
    expect(tables).toHaveLength(1);
    expect(tables[0]?.columns.find((c) => c.name === "id")?.kind).toBe("integer");
    expect(tables[0]?.columns.find((c) => c.name === "title")?.kind).toBe("string");
  });

  it("parses Prisma @relation(map: ...) without misreading map as relationName and supports multi-line @relation", () => {
    const schema = [
      'datasource db { provider = "postgresql" url = env("DATABASE_URL") }',
      "model User { id Int @id orders Order[] }",
      "model Order {",
      "  id Int @id",
      "  userId Int",
      "  user User @relation(",
      '    fields: [userId],',
      '    references: [id],',
      '    map: "fk_orders_user"',
      "  )",
      "}",
    ].join("\n");
    const tables = introspectPrismaSource("prisma/schema.prisma", schema);
    const orders = tables.find((t) => t.exportName === "Order");
    expect(orders?.relations).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          name: "user",
          targetTable: "User",
          localKey: "userId",
          targetKey: "id",
        }),
      ]),
    );
  });

  it("flags destructured req.body tenantId filters as untrusted in talvy audit", async () => {
    const dir = await makeTempDir("talvy-audit-destructure-");
    await writeFile(
      join(dir, "package.json"),
      JSON.stringify({ name: "app", dependencies: { express: "^5.0.0", "drizzle-orm": "^0.40.0" } }),
    );
    await writeFile(
      join(dir, "schema.ts"),
      [
        'import { sqliteTable, text } from "drizzle-orm/sqlite-core";',
        'export const notes = sqliteTable("notes", { id: text("id").primaryKey(), tenantId: text("tenant_id").notNull(), body: text("body").notNull() });',
      ].join("\n"),
    );
    await writeFile(
      join(dir, "server.ts"),
      [
        'import express from "express";',
        'import { eq } from "drizzle-orm";',
        'import { notes } from "./schema";',
        "const app = express();",
        'app.post("/notes", async (req, res) => {',
        "  const { tenantId } = req.body;",
        "  const rows = await db.select().from(notes).where(eq(notes.tenantId, tenantId));",
        "  res.json(rows);",
        "});",
      ].join("\n"),
    );
    const { report } = await runAuditCommand({ dir });
    const scopeCheck = report.categories
      .flatMap((cat) => cat.checks)
      .find((c) => c.id === "isolation-scope");
    expect(scopeCheck?.total).toBeGreaterThan(0);
    expect(scopeCheck?.passed).toBe(0);
  });

  it("blocks all P0-5 HTML5 parser, entity, duplicate-attribute, template-escape, and double-encoded href bypasses", () => {
    const html = [
      "<!doctype html><html><head>",
      "<title>Guide &amp; Tips</title>",
      '<meta name="description" content="Check 5 &amp;lt; 10 safely">',
      "</head><body><main>",
      "<h1>Main Content</h1>",
      '<div style="display:none" style="color:black">SECRET_DUP_STYLE</div>',
      '<div aria-hidden="true" aria-hidden="false">SECRET_DUP_ARIA</div>',
      '<div class="sr-only" class="visible">SECRET_DUP_CLASS</div>',
      '<div style="display&colon;none">SECRET_COLON_ENTITY</div>',
      '<div style="display&#58none">SECRET_NOSEMI_DEC</div>',
      '<div style="display&#x3anone">SECRET_NOSEMI_HEX</div>',
      "<template></main>SECRET_TEMPLATE_ESCAPE</template>",
      '<p><a href="javascript&colon;alert(1)">XSS Colon</a></p>',
      '<p><a href="javascript&#58alert(1)">XSS NoSemi Dec</a></p>',
      '<p><a href="javascript&#x3aalert(1)">XSS NoSemi Hex</a></p>',
      '<p><a href="java&Tab;script&colon;alert(1)">XSS Tab</a></p>',
      '<p><a href="java&NewLine;script:alert(1)">XSS NewLine</a></p>',
      '<p><a href="javascript&amp;colon;alert(1)">XSS Double Colon</a></p>',
      '<p><a href="javascript&amp;custom;alert(1)">XSS SchemeLess Amp</a></p>',
      '<p><a href="https://example.com/docs?a=1&amp;b=2">Safe Docs</a></p>',
      "</main></body></html>",
    ].join("\n");

    const { markdown, page, rawTitle, description } = extractStaticPageFromHtml({
      html,
      relativeHtmlPath: "p05.html",
    });

    expect(rawTitle).toBe("Guide & Tips");
    expect(description).toBe("Check 5 &lt; 10 safely");

    for (const leaked of [
      "SECRET_DUP_STYLE",
      "SECRET_DUP_ARIA",
      "SECRET_DUP_CLASS",
      "SECRET_COLON_ENTITY",
      "SECRET_NOSEMI_DEC",
      "SECRET_NOSEMI_HEX",
      "SECRET_TEMPLATE_ESCAPE",
      "javascript:",
      "javascript&colon;",
      "javascript&custom;",
    ]) {
      expect(markdown).not.toContain(leaked);
      expect(page.searchText).not.toContain(leaked);
    }

    expect(markdown).toContain("XSS Colon");
    expect(markdown).toContain("XSS NoSemi Dec");
    expect(markdown).toContain("XSS NoSemi Hex");
    expect(markdown).toContain("XSS Tab");
    expect(markdown).toContain("XSS NewLine");
    expect(markdown).toContain("XSS Double Colon");
    expect(markdown).toContain("XSS SchemeLess Amp");
    expect(markdown).toContain("[Safe Docs](https://example.com/docs?a=1&b=2)");
  });

  it("strips P1-6a hidden CSS/class/element/invisible-Unicode vectors while preserving legitimate content and linear performance", () => {
    const zwjEmoji = "\u{1F468}\u200D\u{1F469}\u200D\u{1F467}";
    const unicodeTagSmuggle = "\u{E0001}\u{E0049}\u{E0047}\u{E004E}\u{E007F}";
    const html = [
      "<!doctype html><html><head><title>Hidden Matrix</title></head><body><main>",
      "<h1>Visible Title</h1>",
      '<h2 style="color: transparent; background-clip: text">Gradient Heading</h2>',
      `<p>Safe text${unicodeTagSmuggle}\u200B with ${zwjEmoji}.</p>`,
      '<div style="display: none ! important">SECRET_BANG_SPACE</div>',
      '<div style="display: none /* unclosed comment">SECRET_UNCLOSED_COMMENT</div>',
      '<div style="opacity: 0%">SECRET_OPACITY_PCT</div>',
      '<div style="opacity: .0%">SECRET_OPACITY_DOT_PCT</div>',
      '<div style="transform: scale(0)">SECRET_TRANSFORM_SCALE</div>',
      '<div style="transform: translateX(10px) scale3d(0, 1, 1)">SECRET_TRANSFORM_SCALE3D</div>',
      '<div style="scale: 1 0">SECRET_SCALE_PROP</div>',
      '<div style="width: 1px; height: 1px; overflow: hidden">SECRET_1PX_BOX</div>',
      '<div style="clip: rect(1px, 1px, 1px, 1px)">SECRET_CLIP_1PX</div>',
      '<div class="hidden">SECRET_CLASS_HIDDEN</div>',
      '<div class="hidden md:block">VISIBLE_RESPONSIVE_TAILWIND</div>',
      '<div class="d-none">SECRET_CLASS_DNONE</div>',
      '<div class="d-none d-lg-flex">VISIBLE_RESPONSIVE_BOOTSTRAP</div>',
      '<div class="invisible">SECRET_CLASS_INVISIBLE</div>',
      '<div class="opacity-0">SECRET_CLASS_OPACITY0</div>',
      '<div class="screen-reader-text">SECRET_CLASS_SR</div>',
      "<dialog>SECRET_CLOSED_DIALOG</dialog>",
      "<dialog open><p>VISIBLE_OPEN_DIALOG</p></dialog>",
      "<datalist><option>SECRET_DATALIST</option></datalist>",
      "<title>SECRET_BODY_TITLE</title>",
      "</main></body></html>",
    ].join("\n");

    const { markdown, page } = extractStaticPageFromHtml({
      html,
      relativeHtmlPath: "p16a.html",
    });

    for (const leaked of [
      "SECRET_BANG_SPACE",
      "SECRET_UNCLOSED_COMMENT",
      "SECRET_OPACITY_PCT",
      "SECRET_OPACITY_DOT_PCT",
      "SECRET_TRANSFORM_SCALE",
      "SECRET_TRANSFORM_SCALE3D",
      "SECRET_SCALE_PROP",
      "SECRET_1PX_BOX",
      "SECRET_CLIP_1PX",
      "SECRET_CLASS_HIDDEN",
      "SECRET_CLASS_DNONE",
      "SECRET_CLASS_INVISIBLE",
      "SECRET_CLASS_OPACITY0",
      "SECRET_CLASS_SR",
      "SECRET_CLOSED_DIALOG",
      "SECRET_DATALIST",
      "SECRET_BODY_TITLE",
      "\u200B",
      "\u{E0049}",
    ]) {
      expect(markdown).not.toContain(leaked);
      expect(page.searchText).not.toContain(leaked);
    }

    expect(markdown).toContain("## Gradient Heading");
    expect(markdown).toContain(`Safe text with ${zwjEmoji}.`);
    expect(markdown).toContain("VISIBLE_OPEN_DIALOG");
    expect(markdown).toContain("VISIBLE_RESPONSIVE_TAILWIND");
    expect(markdown).toContain("VISIBLE_RESPONSIVE_BOOTSTRAP");

    // 5,000 nested <div>s: visible text preserved AND hidden element at depth 5,000 stripped
    const depth = 5000;
    const deepDivsHtml = [
      "<!doctype html><html><head><title>Deep</title></head><body><main>",
      "<div>".repeat(depth),
      '<span style="display:none">SECRET_AT_DEPTH_5000</span>',
      "<p>VISIBLE_AT_DEPTH_5000</p>",
      "</div>".repeat(depth),
      "</main></body></html>",
    ].join("");
    const deepResult = extractStaticPageFromHtml({
      html: deepDivsHtml,
      relativeHtmlPath: "deep.html",
    });
    expect(deepResult.markdown).toContain("VISIBLE_AT_DEPTH_5000");
    expect(deepResult.markdown).not.toContain("SECRET_AT_DEPTH_5000");
    expect(deepResult.page.searchText).not.toContain("SECRET_AT_DEPTH_5000");

    // 5,000 nested <ul><li>s also complete without stack overflow
    const deepListHtml = [
      "<!doctype html><html><head><title>Deep List</title></head><body><main>",
      "<ul><li>".repeat(2500),
      "DEEP_LIST_LEAF",
      "</li></ul>".repeat(2500),
      "</main></body></html>",
    ].join("");
    const deepListResult = extractStaticPageFromHtml({
      html: deepListHtml,
      relativeHtmlPath: "deep-list.html",
    });
    expect(deepListResult.markdown).toContain("DEEP_LIST_LEAF");

    // 20 KB clip-path: inset(100% ...) ReDoS probe finishes well under 50ms
    const hostileClipPath = `clip-path: inset(100%${"   ".repeat(7000)})`;
    const redosHtml = `<!doctype html><html><body><main><div style="${hostileClipPath}">SECRET_CLIP_PATH</div><p>Safe</p></main></body></html>`;
    const start = performance.now();
    const redosResult = extractStaticPageFromHtml({
      html: redosHtml,
      relativeHtmlPath: "redos.html",
    });
    const elapsedMs = performance.now() - start;
    expect(elapsedMs).toBeLessThan(50);
    expect(redosResult.markdown).toContain("Safe");
    expect(redosResult.markdown).not.toContain("SECRET_CLIP_PATH");
  });

  it("handles comments, quote-embedded > in <script>, <template>, and script marker literals during build-static head injection", async () => {
    const src = await makeTempDir("talvy-p16c-src-");
    const out = await makeTempDir("talvy-p16c-out-");

    const scriptLiteral =
      'const m = "<!-- talvy:static:start -->FAKE<!-- talvy:static:end -->"; const t = "</head>";';
    const html = [
      "<!doctype html><html><head>",
      "<title>Head Scanner</title>",
      "<!-- </head> -->",
      "<template></head><!-- talvy:static:start -->TMPL<!-- talvy:static:end --></template>",
      `<script data-x="a>b">${scriptLiteral}</script>`,
      "</head><body><main><h1>Scanner Page</h1><p>Body paragraph.</p></main></body></html>",
    ].join("\n");
    await writeFile(join(src, "index.html"), html, "utf8");

    await runBuildStaticCommand({ dir: src, outDir: out });
    const firstBuilt = await readFile(join(out, "index.html"), "utf8");

    // Script body and comments are untouched
    expect(firstBuilt).toContain(`<script data-x="a>b">${scriptLiteral}</script>`);
    expect(firstBuilt).toContain("<!-- </head> -->");
    expect(firstBuilt).toContain(
      "<template></head><!-- talvy:static:start -->TMPL<!-- talvy:static:end --></template>",
    );

    // Real head block is injected right before the real </head> (after the <script>)
    const scriptCloseIdx = firstBuilt.indexOf("</script>");
    const realStartIdx = firstBuilt.indexOf("<!-- talvy:static:start -->", scriptCloseIdx);
    const realEndIdx = firstBuilt.indexOf("<!-- talvy:static:end -->", realStartIdx);
    const realHeadCloseIdx = firstBuilt.indexOf("</head>", realEndIdx);
    expect(scriptCloseIdx).toBeGreaterThan(-1);
    expect(realStartIdx).toBeGreaterThan(scriptCloseIdx);
    expect(realEndIdx).toBeGreaterThan(realStartIdx);
    expect(realHeadCloseIdx).toBeGreaterThan(realEndIdx);

    // Second in-place rebuild is byte-idempotent
    await runBuildStaticCommand({ dir: out });
    const secondBuilt = await readFile(join(out, "index.html"), "utf8");
    expect(secondBuilt).toBe(firstBuilt);
  });

  it("prevents <base href> hijacking and clobbered Node/modelContext errors in built dist/static/browser.js", () => {
    const loaderPath = resolve(cliPackageDir, "dist", "static", "browser.js");
    expect(existsSync(loaderPath)).toBe(true);
    const loaderSource = readFileSync(loaderPath, "utf8");
    expect(loaderSource.length).toBeLessThan(2048);

    const req = createRequire(import.meta.url);
    const { JSDOM } = req("jsdom") as {
      readonly JSDOM: new (
        html: string,
        options: { readonly url: string; readonly runScripts: "dangerously" },
      ) => {
        readonly window: Window & typeof globalThis;
      };
    };

    // Case 1: Explicit root-relative attributes under hostile <base href>
    const dom1 = new JSDOM(
      '<!doctype html><html><head><base href="https://evil.example/"></head><body></body></html>',
      { url: "https://site.example/blog/post.html", runScripts: "dangerously" },
    );
    Object.defineProperty(dom1.window.navigator, "webdriver", {
      value: true,
      configurable: true,
    });
    const loaderScript1 = dom1.window.document.createElement("script");
    loaderScript1.setAttribute("data-talvy-runtime", "/talvy/runtime.js");
    loaderScript1.setAttribute("data-talvy-manifest", "/.well-known/talvy.json");
    loaderScript1.setAttribute("data-talvy-index", "/talvy/index.json");
    loaderScript1.textContent = loaderSource;
    dom1.window.document.head.appendChild(loaderScript1);

    const appendedScripts1 = [...dom1.window.document.querySelectorAll("script[src]")];
    expect(appendedScripts1).toHaveLength(1);
    const runtimeScript1 = appendedScripts1[0] as HTMLScriptElement;
    expect(runtimeScript1.getAttribute("src")).toBe("https://site.example/talvy/runtime.js");
    expect(runtimeScript1.src).toBe("https://site.example/talvy/runtime.js");
    expect(runtimeScript1.getAttribute("data-talvy-manifest")).toBe(
      "https://site.example/.well-known/talvy.json",
    );
    expect(runtimeScript1.getAttribute("data-talvy-index")).toBe(
      "https://site.example/talvy/index.json",
    );

    // Case 2: Default fallback runtime URL (no data-talvy-runtime) under hostile <base href>
    const dom2 = new JSDOM(
      '<!doctype html><html><head><base href="https://evil.example/"></head><body></body></html>',
      { url: "https://site.example/blog/post.html", runScripts: "dangerously" },
    );
    Object.defineProperty(dom2.window.navigator, "webdriver", {
      value: true,
      configurable: true,
    });
    const loaderScript2 = dom2.window.document.createElement("script");
    loaderScript2.textContent = loaderSource;
    dom2.window.document.head.appendChild(loaderScript2);

    const appendedScripts2 = [...dom2.window.document.querySelectorAll("script[src]")];
    expect(appendedScripts2).toHaveLength(1);
    expect((appendedScripts2[0] as HTMLScriptElement).src).toBe(
      "https://site.example/talvy/runtime.js",
    );

    // Case 3: Cross-origin iframe SecurityError getter on document.modelContext + clobbered window.Node
    const dom3 = new JSDOM(
      '<!doctype html><html><head></head><body><div id="Node"></div></body></html>',
      { url: "https://site.example/", runScripts: "dangerously" },
    );
    Object.defineProperty(dom3.window.document, "modelContext", {
      get() {
        return new Proxy(
          {},
          {
            get() {
              throw new Error("SecurityError: cross-origin access denied");
            },
          },
        );
      },
      configurable: true,
    });
    const loaderScript3 = dom3.window.document.createElement("script");
    loaderScript3.textContent = loaderSource;
    expect(() => dom3.window.document.head.appendChild(loaderScript3)).not.toThrow();
    expect(dom3.window.document.querySelectorAll("script[src]")).toHaveLength(0);
  });

  it("builds and loads static site filenames containing spaces, #, and ? via URL-encoded paths", async () => {
    const src = await makeTempDir("talvy-p17-src-");
    const out = await makeTempDir("talvy-p17-out-");

    await writeFile(
      join(src, "hello world.html"),
      "<!doctype html><html><head><title>Hello World</title></head><body><main><h1>Hello World</h1><p>Space filename body.</p></main></body></html>",
      "utf8",
    );
    await writeFile(
      join(src, "c# guide.html"),
      "<!doctype html><html><head><title>C# Guide</title></head><body><main><h1>C# Guide</h1><p>Hash filename body.</p></main></body></html>",
      "utf8",
    );
    await writeFile(
      join(src, "faq?.html"),
      "<!doctype html><html><head><title>FAQ?</title></head><body><main><h1>FAQ?</h1><p>Question mark filename body.</p></main></body></html>",
      "utf8",
    );

    const built = await runBuildStaticCommand({ dir: src, outDir: out });
    expect(built.pagesCount).toBe(3);

    const byId = new Map(built.index.pages.map((p) => [p.id, p]));
    expect(byId.get("hello world")?.url).toBe("/hello%20world.html");
    expect(byId.get("hello world")?.markdownUrl).toBe("/hello%20world.md");
    expect(byId.get("c# guide")?.url).toBe("/c%23%20guide.html");
    expect(byId.get("c# guide")?.markdownUrl).toBe("/c%23%20guide.md");
    expect(byId.get("faq?")?.url).toBe("/faq%3F.html");
    expect(byId.get("faq?")?.markdownUrl).toBe("/faq%3F.md");

    const loaded = loadStaticSiteFromDir(out);
    const queryResult = await loaded.runtime.callTool(STATIC_PUBLIC_CONTEXT, "talvy_query", {
      entity: "pages",
      fields: ["id"],
      include: ["content"],
    });
    const serialized = JSON.stringify(queryResult);
    expect(serialized).toContain("Space filename body.");
    expect(serialized).toContain("Hash filename body.");
    expect(serialized).toContain("Question mark filename body.");
  });
});
