# Static sites without a backend

Talvy can index pure HTML and CSS sites with zero server runtime and zero database. One CLI pass extracts clean Markdown per page, writes a structured JSON index and static discovery manifest, generates `/llms.txt`, and adds an under-2 KB loader script that activates only in automated or WebMCP browsers.

## Build static artifacts

Run `talvy build --static` against any directory of HTML files (such as `examples/static-blog`):

```bash
npx @talvy/cli build --static examples/static-blog --out dist-static
```

Pass `--headers cloudflare`, `--headers vercel`, `--headers netlify`, `--headers both`, or `--headers all` to emit RFC 8288 `Link` headers and `text/markdown` content-type rules for static hosts:

```bash
npx @talvy/cli build --static examples/static-blog --out dist-static \
  --origin https://blog.example.com \
  --base-path /blog \
  --name "Acme Blog" \
  --description "Engineering articles and release notes" \
  --headers all
```

Supported flags for `talvy build --static` (and `talvy init --static`):

| Flag | Purpose |
| --- | --- |
| `--out <outDir>` | Write built artifacts and copied assets to a separate output directory instead of modifying the source directory in place. |
| `--origin <url>` | Public `https://` origin for absolute URLs in `<head>` links, `/llms.txt`, `/.well-known/talvy.json`, and header files. |
| `--base-path <path>` | Subpath prefix when hosting under a subdirectory (for example `/docs`). |
| `--name <name>` | Override the site name inferred from the root `index.html`. |
| `--description <desc>` | Override the site description inferred from the root `index.html`. |
| `--headers <target>` | Emit `_headers` and `vercel.json` rules (`cloudflare`, `vercel`, `netlify`, `both`, or `all`). |
| `--edge <target>` | Emit edge middleware for `Accept: text/markdown` negotiation (`cloudflare`, `vercel`, `netlify`, `both`, or `all`). |
| `--dry-run` | Print planned files and warnings without writing to disk. |

Running `talvy build --static` against the same directory repeatedly is idempotent. The `<head>` block wrapped in `<!-- talvy:static:start -->` and `<!-- talvy:static:end -->` is replaced in place without duplicating tags.

### Generated files

| Path | Purpose |
| --- | --- |
| `<page>.md` | Clean GitHub Flavored Markdown per HTML page with site navigation, sidebars, newsletter forms, scripts, styles, footers, HTML comments, and hidden elements removed. |
| `/llms.txt` | Compact capability card and page directory generated through `renderStaticLlmsMarkdown` from `@talvy/core`. |
| `/.well-known/talvy.json` | Static-transport discovery manifest (`transport: "static"`, `endpoints.index`, `endpoints.llms`, `endpoints.manifest`). |
| `/talvy/index.json` | Validated `StaticSiteIndex` containing `id`, `url`, `markdownUrl`, `kind`, `title`, `date`, `author`, `category`, `tags`, `wordCount`, `readingTimeMin`, `headings`, `excerpt`, and normalized `searchText`. Path segments are percent-encoded so filenames containing spaces, `#`, or `?` stay valid URLs. |
| `/talvy/browser.js` | Under-2 KB loader script injected with `defer` into `<head>`. Exits immediately in standard human browsers without fetching `runtime.js`, `talvy.json`, or `index.json` and without touching the DOM. |
| `/talvy/runtime.js` | Self-contained in-memory browser runtime loaded only when `navigator.webdriver === true` or WebMCP (`document.modelContext` or `navigator.modelContext`) is present and `?talvy_ui=human` is absent. |
| `functions/_middleware.js` | Optional (`--edge cloudflare`, `both`, or `all`). Zero-dependency Cloudflare Pages Function for `Accept: text/markdown` negotiation. |
| `middleware.js` | Optional (`--edge vercel`, `both`, or `all`). Zero-dependency Vercel Routing Middleware for `Accept: text/markdown` negotiation. |
| `netlify/edge-functions/talvy-markdown.js` | Optional (`--edge netlify` or `all`). Zero-dependency Netlify Edge Function for `Accept: text/markdown` negotiation. |
| `netlify.toml` | Optional (`--edge netlify` or `all`). Generated with `[build] publish = "."` and `edge_functions = "netlify/edge-functions"` unless a user `netlify.toml` already exists. |

## Edge `Accept: text/markdown` negotiation

Static hosts serve HTML by default when an agent requests a page URL. Passing `--edge cloudflare`, `--edge vercel`, `--edge netlify`, `--edge both`, or `--edge all` to `talvy build --static` or `talvy init --static` generates edge middleware that serves `/llms.txt` or per-page `.md` files on the same URL when the caller prefers Markdown.

```bash
npx @talvy/cli build --static examples/static-blog --out dist-static --edge all
```

### Runtime contracts

- **Cloudflare Pages (`functions/_middleware.js`).** Zero-dependency ESM `onRequest(context)` handler. It reads static Markdown assets with `context.env.ASSETS.fetch` and delegates normal requests and fallbacks with `context.next()`.
- **Vercel (`middleware.js`).** Zero-dependency ESM Routing Middleware exporting `default function middleware(request)` and `export const config = { matcher }`. It uses Vercel's standard `x-middleware-rewrite` and `x-middleware-next` control headers, with no `@vercel/edge` package or Next.js runtime required.
- **Netlify (`netlify/edge-functions/talvy-markdown.js`).** Zero-dependency ESM Edge Function exporting `default async function handler(request, context)` and `export const config = { path, excludedPath }` (excluding `/talvy/*`, `/.well-known/*`, `/llms.txt`, and `/*.md`, prefixed by `--base-path` when set). It fetches the Markdown asset via `context.next(assetRequest)` and falls back to `context.next(request)` with the original `request` if the asset is missing or returns HTML. `talvy build --static` also writes `netlify.toml` with `[build] edge_functions = "netlify/edge-functions"` unless a user `netlify.toml` already exists (existing user files are preserved with a warning). When building into a separate `--out` directory, the CLI warns you to configure `[build] edge_functions` in your root `netlify.toml` or deploy `--out` as the Netlify base directory.

### Negotiation and security behavior

- **Closed route allowlist.** The middleware intercepts only `GET` and `HEAD` requests whose pathname appears in the build-time allowlist map. `/` and `/index.html` map to `/llms.txt`. HTML pages and their clean URL aliases map to their matching `.md` asset. Unlisted routes and non-`GET`/`HEAD` requests pass through untouched.
- **RFC 9110 `Accept` quality negotiation.** Selection follows `prefersMarkdown` from `@talvy/core`, comparing explicit `q=` quality weights for `text/markdown` against `text/html`, `text/*`, and `*/*`. When Markdown wins, the response includes `Content-Type: text/markdown; charset=utf-8`, `Vary: Accept`, `X-Content-Type-Options: nosniff`, and RFC 8288 `Link`. Wildcards (`*/*`) and browser `Accept: text/html` requests receive unmodified HTML with `Vary: Accept` and `Link`. The middleware never inspects `User-Agent`.
- **Fail-closed path and header safety.** Raw request paths containing `..`, `.`, `%2e`, double slashes, backslashes, control characters, or invalid percent-encoding return `400 Bad Request` immediately. Existing `Vary` header values are sanitized against CR/LF and control characters. If a `.md` asset is missing at runtime, Cloudflare Pages falls back to `context.next()` and Netlify falls back to `context.next(request)` (or returns `404 Not Found`) without leaking error details or stack traces.

## Query a built static site over local MCP

Serve any built static site over stdio MCP in one command:

```bash
npx @talvy/cli mcp --static dist-static
```

The server exposes Talvy's standard read-only `talvy_query` tool over the `pages` entity. Agents can filter by `kind`, `category`, `date`, `author`, `tags`, `wordCount`, or full-text search via `excerpt: { contains: "..." }`, group and aggregate (`groupBy: ["category"], aggregate: "count"` or `"sum_wordCount"`), and load clean Markdown on demand with `include: ["content"]`.

## Programmatic APIs

Use the same static-site helpers directly in custom build pipelines or browser code:

```ts
import {
  createStaticDiscoveryManifest,
  createStaticSiteRuntime,
  executeStaticSiteQuery,
  renderStaticLlmsMarkdown,
  type StaticSiteIndex,
} from "@talvy/core";

export async function summarizeCategories(
  index: StaticSiteIndex,
  loadMarkdown: (markdownUrl: string) => Promise<string>,
) {
  const runtime = createStaticSiteRuntime({
    index,
    loadMarkdown: (page) => loadMarkdown(page.markdownUrl),
  });

  const manifest = createStaticDiscoveryManifest(index);
  const llmsTxt = renderStaticLlmsMarkdown(index);
  const counts = await executeStaticSiteQuery(runtime, {
    entity: "pages",
    where: { kind: "article" },
    groupBy: ["category"],
    aggregate: "count",
    orderBy: "count:desc",
  });

  return { manifest, llmsTxt, counts };
}
```

In browser code, `registerStaticTalvyBrowser` from `@talvy/client` wires WebMCP (`registerTalvyWebMcp` in compact read-only mode) or the automated-browser surface (`registerTalvyAgentSurface`) to `createStaticTalvyFetch` from `@talvy/client`, leaving standard human browsers untouched:

```ts
import { registerStaticTalvyBrowser } from "@talvy/client";

export async function mountStaticAgentLayer() {
  return registerStaticTalvyBrowser({
    manifestUrl: "/.well-known/talvy.json",
    indexUrl: "/talvy/index.json",
  });
}
```

## Security boundaries

- **Path traversal, percent-encoding, and symlink containment.** Both `talvy build --static` and `talvy mcp --static` reject `..`, encoded traversal (`%2e%2e`), null bytes, backslashes, broken symlinks, and any symlink whose real path escapes the site root. Generated `url` and `markdownUrl` paths percent-encode every segment so filenames with spaces, `#`, or `?` stay valid and contained. `talvy mcp --static` reads only `.md` files inside the built directory.
- **Prompt-injection and hidden-text stripping.** The HTML extractor removes HTML comments, `<script>`, `<style>`, `<form>`, `<svg>`, `<iframe>`, and hidden elements (`hidden`, `aria-hidden="true"`, `sr-only`, `visually-hidden`, `display:none`, `visibility:hidden`, `opacity:0`, `font-size:0`, collapsed clip boxes, and CSS-escaped variants), strips Unicode Bidi and ASCII control characters, and drops `javascript:`, `data:`, and `vbscript:` links down to plain text.
- **Same-origin and XSS safety.** The browser runtime rejects cross-origin `endpoints.index` and `markdownUrl` redirects, renders all agent-interface text with `textContent`, and keeps static sites strictly read-only (`POST .../action` returns `403 FORBIDDEN`).
- **Human browser zero-overhead guarantee.** When `navigator.webdriver !== true` and no WebMCP host is present (or when `?talvy_ui=human` is set), `/talvy/browser.js` performs zero extra fetches and zero DOM changes.
