import { existsSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { parseCliArgs, formatHelpText } from "../src/cli.js";
import { runBuildStaticCommand } from "../src/commands/build-static.js";
import { runMcpStaticCommand } from "../src/commands/mcp-static.js";
import { runAuditCommand } from "../src/commands/audit.js";
import { introspectDrizzle } from "../src/introspect-drizzle.js";
import { introspectPrismaSource } from "../src/introspect-prisma.js";
import { CodeIndex } from "../src/source.js";
import { extractStaticPageFromHtml } from "../src/static/html-to-markdown.js";
import { isPathInsideRoot } from "../src/static/path-safety.js";
import { validateSameOriginAssetUrl } from "../src/static/browser-script-security.js";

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
      expect(validateSameOriginAssetUrl("/talvy/runtime.js")).toBe("/talvy/runtime.js");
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
});
