# Zero-context agent discovery

Talvy advertises its endpoints through HTTP headers, HTML links, and public metadata. The catalog and authenticated Markdown describe the registered runtime. They do not filter the schema by role. Keep service names, descriptions, URLs, and OAuth metadata public. Use a separate runtime or handler when callers need different catalogs.

## Auth-safe discovery endpoints

`createDiscoveryHandler` from `@talvy/core` serves standard discovery routes as one Fetch API handler `(request: Request) => Promise<Response | null>`. It returns `null` for requests it does not handle, so existing routes fall through unchanged.

- `GET /.well-known/talvy.json`: Serves the discovery manifest fail-closed by default (`requireAuthForCatalog: true`). Unauthenticated callers receive `401` with RFC 9728 `WWW-Authenticate`, RFC 8288 `Link`, and zero entity, action, or column names. Authenticated callers receive the full JSON manifest with `Cache-Control: private, no-store`. Pass `requireAuthForCatalog: false` only for intentionally public catalogs.
- `GET /llms.txt`: Serves a compact Markdown v2 capability card when `getContext(request)` returns a caller. When `getContext(request)` returns `null`, it serves only the public service name, description, authentication methods, and metadata URLs, with zero entity names, action names, column names, or tenant data. Always sends `Vary: Accept, Cookie, Authorization` and an RFC 8288 `Link` header.
- `GET /.well-known/mcp/server-card.json`: Serves Talvy's public server card with `serverInfo`, `transport`, and `authentication`. The [MCP server card proposal](https://github.com/modelcontextprotocol/ext-server-card) is experimental and uses a different schema. Set `mcpPath: null` to omit the MCP endpoint and card, or `serverCardPath: null` to omit only the card.
- `GET /.well-known/oauth-protected-resource`: Serves RFC 9728 OAuth Protected Resource Metadata when `oauth` is configured.
- Optional `Accept: text/markdown` negotiation on configured HTML paths (`negotiatePaths: ["/"]`): Returns `200 text/markdown` with `Vary` and `Link` for authenticated callers, or `401` with RFC 9728 `WWW-Authenticate`, `Link`, and `Vary` for unauthenticated callers. Browser requests sending `Accept: text/html` return `null` and continue to the HTML app.

```ts
import {
  buildDiscoveryLinkHeader,
  createDiscoveryHandler,
  renderTalvyHeadLinks,
} from "@talvy/core";
import { getTalvyContext } from "./talvy/context";
import { talvyRuntime } from "./talvy/runtime";

export const handleDiscovery = createDiscoveryHandler(talvyRuntime, {
  name: "Northwind Ops",
  description: "Multi-tenant operations portal.",
  origin: "https://ops.example.com",
  getContext: getTalvyContext,
  oauth: {
    resource: "https://ops.example.com",
    authorizationServers: ["https://auth.example.com"],
    scopesSupported: ["ops:read", "ops:write"],
  },
  negotiatePaths: ["/"],
});

export const discoveryLinkHeader = buildDiscoveryLinkHeader({
  origin: "https://ops.example.com",
});

export const discoveryHeadHtml = renderTalvyHeadLinks({
  origin: "https://ops.example.com",
});
```

## Individual helpers in `@talvy/core`

Use the individual helpers directly when wiring custom frameworks or middleware:

| Helper | Standard | Purpose |
| --- | --- | --- |
| `buildDiscoveryLinkHeader` from `@talvy/core` | RFC 8288 `Link` | Advertises `/.well-known/talvy.json`, `/llms.txt`, `/api/mcp`, and `/.well-known/mcp/server-card.json` with optional `basePath` or `origin`. |
| `renderTalvyHeadLinks` from `@talvy/core` | HTML `<head>` | Renders HTML-escaped `<link rel="...">` tags matching `buildDiscoveryLinkHeader`. |
| `prefersMarkdown` from `@talvy/core` | RFC 9110 `Accept` | Parses quality values and returns `true` only when `text/markdown` is explicitly requested with `q > 0` and `q >= text/html`. Wildcards can set the HTML preference but cannot request Markdown by themselves. |
| `renderLlmsMarkdown` from `@talvy/core` | Markdown v2 | Renders an auth-safe capability card with 1-line JSON examples (`aggregate` as a single string, `groupBy`, `batch`, lazy `include`, `where` operators, and `POST /api/talvy/action` staging) when authenticated, or a zero-schema auth notice when `ctx` is `null`. |
| `buildMcpServerCard` from `@talvy/core` | Talvy server card | Builds public transport and auth metadata for `/.well-known/mcp/server-card.json`. |
| `buildOAuthProtectedResource` from `@talvy/core` | RFC 9728 | Builds `/.well-known/oauth-protected-resource` JSON metadata. |
| `buildWwwAuthenticateHeader` from `@talvy/core` | RFC 9728 | Builds `WWW-Authenticate: Bearer resource_metadata="..."` for `401` responses. |

## Next.js helpers in `@talvy/next`

Use this example in `proxy.ts` on Next.js 16. The proxy can pass unmatched requests on to the app. In an App Router route handler, [return a final response](https://nextjs.org/docs/messages/next-response-next-in-app-route-handler) for unmatched requests.

```ts
import {
  createNextDiscoveryHandler,
  withTalvyDiscoveryHeaders,
} from "@talvy/next";
import { NextResponse, type NextRequest } from "next/server";
import { getTalvyContext } from "@/talvy/context";
import { talvyRuntime } from "@/talvy/runtime";

const handleDiscovery = createNextDiscoveryHandler(talvyRuntime, {
  name: "Northwind Ops",
  origin: "https://ops.example.com",
  getContext: getTalvyContext,
  negotiatePaths: ["/"],
});

export async function proxy(request: NextRequest) {
  const discovery = await handleDiscovery(request);
  if (discovery !== null) {
    return discovery;
  }
  return withTalvyDiscoveryHeaders(NextResponse.next(), {
    origin: "https://ops.example.com",
    varyAccept: true,
  });
}
```

## Compact 3-tool WebMCP mode

For paginated and multi-entity apps, register browser WebMCP tools with `mode: "compact"` from `@talvy/client/webmcp`.

- `getModelContext` from `@talvy/client/webmcp` resolves the W3C draft `document.modelContext` with automatic fallback to `navigator.modelContext`.
- `mode: "compact"` registers `talvy_query`, `talvy_act`, and `talvy_check`. Use the default compact runtime for these queries. The five-entity test fixture fits in 4,300 bytes. Longer names, descriptions, and catalogs increase the size. Operators depend on each field's filter configuration.
- Compact mode uses `fetch` directly. Pass custom `headers` and `fetch` to registration. A supplied `client` contributes only its endpoint. The tools call `POST /api/talvy/query`, `POST /api/talvy/action`, and read-only `POST /api/talvy/confirmations` with `x-talvy-source: webmcp`.
- `registerTalvyWebMcp` returns a promise for a registration with `supported`, `registeredTools`, and `dispose()`. Abort the signal or call `dispose()` on teardown.
- `mode: "entity"` remains the default for backwards compatibility.

```ts
import { registerTalvyWebMcp } from "@talvy/client/webmcp";

const controller = new AbortController();

await registerTalvyWebMcp({
  mode: "compact",
  signal: controller.signal,
  onConfirmationRequired: (confirmation) => {
    console.info("Approval pending:", confirmation.confirmationId);
  },
});
```

## Opt-in `window.talvy` and automated-browser text surface

For automated browsers that do not expose WebMCP, `registerTalvyAgentSurface` from `@talvy/client` attaches a frozen `window.talvy` API (`describe`, `query`, `act`, and read-only `check`, never `confirm`) and can mount a zero-input text surface.

- **Zero impact on human browsers:** When `navigator.webdriver !== true` (unless overridden via `detectAutomatedBrowser`), `registerTalvyAgentSurface` returns `{ state: { kind: "inactive", reason: "not-webdriver" }, api: null }` with zero network requests and zero DOM changes.
- **Escape hatch (`?talvy_ui=human`):** Any page URL with `?talvy_ui=human` (configurable via `humanQueryParam`) returns `{ kind: "inactive", reason: "human-override" }` with zero fetches and zero DOM changes.
- **WebMCP precedence:** When `document.modelContext` or `navigator.modelContext` is already present, `registerTalvyAgentSurface` skips by default (`skipWhenWebMcpSupported: true`).
- **Fail-closed auth:** Fetching `/.well-known/talvy.json` uses `credentials: "same-origin"`. A `401`, network failure, or invalid manifest leaves `window.talvy` unset and the DOM untouched (`reason: "unauthenticated"`).
- **Reversible pure surface vs. `api-only`:** Default `mode: "surface"` hides sibling elements of `target` (default `document.body`) in place without detaching them, then renders `[data-talvy-agent-surface="js-pure"]` via `createElement` and `textContent` with a compact 3-line guide from `formatAgentSurfaceGuide` and one **Switch to standard UI** button. Clicking that button or calling `switchToStandardUi()` restores every hidden sibling, keeps `window.talvy` active, and sets `?talvy_ui=human`. Pass `mode: "api-only"` to attach `window.talvy` with zero DOM changes.
- **No self-approval:** Every RPC call sends `x-talvy-source: webmcp`, and `window.talvy` never exposes `confirm`. Irreversible actions stage confirmations, sanitize origin-safe `approvalUrl` values, and emit `talvy:confirmation-required`.
- **Playwright and Selenium CI caveat:** Browser test runners set `navigator.webdriver = true`. Disable `registerTalvyAgentSurface` in E2E test builds, pass `?talvy_ui=human` on test routes, or use `mode: "api-only"` when tests assert against the human DOM.

```ts
import { registerTalvyAgentSurface } from "@talvy/client";

const controller = new AbortController();

const registration = await registerTalvyAgentSurface({
  mode: "surface",
  signal: controller.signal,
  approvalUrl: (id) => `/approvals/${encodeURIComponent(id)}`,
  onConfirmationRequired: (confirmation) => {
    console.info("Approval pending:", confirmation.confirmationId);
  },
});

if (registration.state.kind === "surface-active") {
  registration.switchToStandardUi();
}
```

## Consistent `401` challenges on RPC and standalone well-known routes

Both `createTalvyWellKnownFetchHandler` from `@talvy/core/http` and `createTalvyWellKnownHandler` from `@talvy/next` require a session by default. Pass `getContext` and forward the incoming request. Only set `requireAuthForCatalog: false` for a public catalog.

Use an absolute HTTPS `resourceMetadataUrl` for the deployed OAuth metadata endpoint. The discovery handler can build it from `origin`. Without an origin or explicit URL, discovery uses a root-relative path. The RPC handlers `createTalvyFetchHandler` and `createTalvyHandler` add the challenge when you supply `resourceMetadataUrl`. Set `discoveryLinkHeader` to include discovery links as well.

## Accessible `<talvy-card>` action forms and opt-in declarative WebMCP

When `<talvy-card>` receives entity action metadata (via `el.actions`, the `actions` JSON attribute, or `card.actions`), its default table renders accessible `<form>`, `<label>`, and typed `<input>` or `<select>` controls per row. Irreversible action forms include a factual notice stating that submitting stages a request for separate human approval.

When an irreversible action stages successfully, the banner shows the confirmation summary. The card uses the returned `approvalUrl`, then `approval-base-url` plus the confirmation ID, then `/approvals/<id>` when action metadata is present. Mount a review page that uses the same tenant, user, and session as the RPC request. The generated MCP review page uses a separate MCP session by default.

The default view hides `Confirm` whenever a separate review target exists, even if the URL fails validation. Opt in with `inline-confirm` or `el.inlineConfirm = true`. Without a review target, existing cards keep their inline button. WebMCP-marked requests cannot call `/confirm`. A request header cannot prove a person clicked a button. Enforce any additional approval requirements on the server.

- `registerTalvyView` from `@talvy/client` notifies connected `<talvy-card>` elements reactively, so registering a custom view after `defineTalvyCardElement()` and element mount updates existing cards immediately.
- W3C WebMCP declarative form attributes (`toolname`, `tooldescription`, `toolparamdescription`) are disabled by default because per-row form attributes inflate browser snapshots on multi-row pages. Opt in per element with the `webmcp-declarative` attribute or `el.webMcpDeclarative = true`.

```html
<talvy-card entity="orders" webmcp-declarative></talvy-card>
```
