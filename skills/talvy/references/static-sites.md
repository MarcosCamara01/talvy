# Static sites

Use static-site mode when the site is plain HTML and CSS with no backend or database.

## CLI commands

```bash
npx @talvy/cli build --static <dir> [--out <outDir>] [--origin <url>] [--base-path <path>] [--headers cloudflare|vercel|both] [--dry-run]
npx @talvy/cli init --static [--dir <path>] [--out <outDir>] [--dry-run]
npx @talvy/cli mcp --static <dir>
```

- `build --static` extracts clean per-page `.md` files, generates `/llms.txt`, `/.well-known/talvy.json`, `/talvy/index.json`, `/talvy/browser.js` (under 1 KB loader), and `/talvy/runtime.js` (loaded only in automated or WebMCP browsers), and injects idempotent `<head>` discovery tags.
- `mcp --static` serves the built directory over stdio MCP with `talvy_query` on the `pages` entity.
- All paths are checked against traversal and escaping symlinks. Hidden HTML elements, comments, scripts, forms, Bidi control chars, and unsafe link schemes (`javascript:`, `data:`, `vbscript:`) are stripped before Markdown or index output.

## Programmatic APIs

- `@talvy/core` and `@talvy/core/client`: `createStaticSiteRuntime`, `createStaticDiscoveryManifest`, `renderStaticLlmsMarkdown`, `executeStaticSiteQuery`, `staticSiteIndexSchema`, `assertSafeStaticSitePath`.
- `@talvy/client`: `registerStaticTalvyBrowser`, `createStaticTalvyFetch`, plus native static-manifest support in `registerTalvyAgentSurface` and `registerTalvyWebMcp` (`mode: "compact"`).

Static sites can combine read-only `pages` queries with interactive client-side JavaScript actions by passing `actions` to `registerStaticTalvyBrowser` or calling `registerClientAction`. See [references/client-actions.md](client-actions.md).
