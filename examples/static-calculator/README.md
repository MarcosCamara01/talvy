# Static Calculator Example (Home Mortgage & Affordability Calculator)

A zero-framework, zero-backend HTML + CSS + pure JavaScript mortgage and affordability calculator wired with `@talvy/client` client-side actions (`defineClientAction` / `registerClientActions`).

## Start the Local Server

```bash
node examples/static-calculator/serve.mjs
```

Open `http://127.0.0.1:4173` in a regular browser to use the interactive human UI (Calculator, Amortization Schedule, Compare Scenarios, and Affordability Finder).

### CLI Options

- `--port <number>`: Port to bind (default `4173`).
- `--no-talvy`: Serves the exact same HTML/CSS/JS with `/talvy-actions.js` stripped and disabled (`404`).

## Run Chromium E2E Verification

Run the end-to-end Playwright Chromium verification script covering human browsers, automated browsers (`window.talvy` + agent surface), `?talvy_ui=human` override, and simulated WebMCP (`document.modelContext`):

```bash
node examples/static-calculator/e2e.mjs
```
