# Static Blog Example (Field Notes Engineering)

A pure HTML5 + CSS static engineering blog with zero JavaScript, zero frameworks, zero backend, and zero external CDN dependencies. It contains a home page (`index.html`), an about page (`about.html`), a shared stylesheet (`styles.css`), and 8 technical articles under `posts/` with realistic blog chrome (sticky navigation, sidebar bio, newsletter form, tag cloud, recent posts, and multi-column footer).

## Build Talvy Static Artifacts

Generate the static Talvy manifest, structured Markdown views, and searchable index from the unmodified HTML directory:

```bash
npx @talvy/cli build --static examples/static-blog --out /tmp/static-blog-out
```

## Serve Over MCP

Expose the generated static artifacts to MCP-compatible agents:

```bash
npx @talvy/cli mcp --static /tmp/static-blog-out
```
