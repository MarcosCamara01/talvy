# Static sites

Use static-site mode when the site is plain HTML and CSS with no backend or database.

## CLI commands

```bash
npx @talvy/cli build --static <dir> [--out <outDir>] [--origin <url>] [--base-path <path>] [--headers cloudflare|vercel|netlify|both|all] [--edge cloudflare|vercel|netlify|both|all] [--dry-run]
npx @talvy/cli init --static [--dir <path>] [--out <outDir>] [--headers cloudflare|vercel|netlify|both|all] [--edge cloudflare|vercel|netlify|both|all] [--dry-run]
npx @talvy/cli mcp --static <dir>
npx @talvy/cli audit --dir <dir>
```

- `build --static` extracts clean per-page `.md` files, generates `/llms.txt`, `/.well-known/talvy.json`, `/talvy/index.json`, `/talvy/browser.js` (under 2 KB loader), and `/talvy/runtime.js` (loaded only in automated or WebMCP browsers), and injects idempotent `<head>` discovery tags.
- `--edge cloudflare|vercel|netlify|both|all` emits zero-dependency edge middleware (`functions/_middleware.js` for Cloudflare Pages, `middleware.js` for Vercel Routing Middleware, and `netlify/edge-functions/talvy-markdown.js` for Netlify Edge) using a closed build-time route allowlist, `Accept` `q=` quality negotiation (`/` serves `/llms.txt`, HTML routes and clean aliases serve `.md`), no `User-Agent` sniffing, and fail-closed path traversal protection (`400`).
- `--edge netlify` and `--edge all` also generate `netlify.toml` with `[build]` `publish = "."` and `edge_functions = "netlify/edge-functions"` unless a user `netlify.toml` already exists. An existing user `netlify.toml` is preserved with a warning. When building into a separate `--out` directory, set `[build] edge_functions` in the root `netlify.toml` or deploy `--out` as the Netlify base directory.
- `mcp --static` serves the built directory over stdio MCP with `talvy_query` on the `pages` entity.
- All paths are checked against traversal and escaping symlinks. Hidden HTML elements, comments, scripts, forms, Bidi control chars, and unsafe link schemes (`javascript:`, `data:`, `vbscript:`) are stripped before Markdown or index output.

## Programmatic APIs

- `@talvy/core` and `@talvy/core/client`: `createStaticSiteRuntime`, `createStaticDiscoveryManifest`, `renderStaticLlmsMarkdown`, `executeStaticSiteQuery`, `staticSiteIndexSchema`, and `assertSafeStaticSitePath`. Call `renderStaticLlmsMarkdown` with a validated `StaticSiteIndex` to render the static `/llms.txt` capability card and page directory.
- `@talvy/client`: `registerStaticTalvyBrowser` and `createStaticTalvyFetch`, plus native static-manifest support and cross-slice composition with `registerTalvyAgentSurface` and `registerClientActions` on `window.talvy` and WebMCP (`mode: "compact"`). Calling `registration.dispose()` tears down only the static slice without disturbing sibling backend or client-action slices on the shared host.
- `@talvy/cli`: `buildStaticEdgeRouteTable`, `renderCloudflareEdgeMiddleware`, `renderVercelEdgeMiddleware`, `renderNetlifyEdgeMiddleware`.

Static sites can combine read-only `pages` queries with interactive client-side JavaScript actions by passing `actions` to `registerStaticTalvyBrowser` or calling `registerClientAction`. See [references/client-actions.md](client-actions.md).
