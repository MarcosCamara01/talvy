# Zero-context agent discovery

Talvy advertises its endpoints through HTTP headers, HTML links, and public metadata. The catalog and authenticated Markdown filter out entities whose `authorizeRead(ctx)` denies the caller, and unauthenticated callers on hybrid runtimes see only entities, relations, and reversible actions marked `access: "public"`. Keep service names, descriptions, URLs, and OAuth metadata safe to publish.

## Auth-safe discovery endpoints

`createDiscoveryHandler` from `@talvy/core` serves standard discovery routes as one Fetch API handler `(request: Request) => Promise<Response | null>`. It returns `null` for requests it does not handle, so existing routes fall through unchanged.

- `GET /.well-known/talvy.json`: Serves the discovery manifest fail-closed by default (`requireAuthForCatalog: true`). When the runtime has only authenticated entities, unauthenticated callers receive `401` with RFC 9728 `WWW-Authenticate`, RFC 8288 `Link`, and zero entity, action, or column names. When a runtime defines at least one `access: "public"` entity or standalone action, unauthenticated callers receive a manifest containing only the public subset with `Cache-Control: private, no-store` and `Vary: Accept, Cookie, Authorization`. Authenticated callers receive every entity they are authorized to read. Pass `requireAuthForCatalog: false` only for intentionally public catalogs without per-entity `access` flags.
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

With valid options and a live signal, registration checks these conditions in order.

- Unless you supply `detectAutomatedBrowser`, a browser with `navigator.webdriver !== true` returns `registration.state` of `{ kind: "inactive", reason: "not-webdriver" }`.
- A page with `?talvy_ui=human` returns an inactive registration with reason `"human-override"`. Change the parameter name with `humanQueryParam`.
- By default a supported WebMCP host on `document.modelContext` or `navigator.modelContext` takes precedence (`"webmcp-present"`). Set `skipWhenWebMcpSupported: false` to enable both.

These early exits make no requests or DOM changes and return `api: null`. Otherwise the client fetches `/.well-known/talvy.json` with `credentials: "same-origin"`. A `401`, network failure, invalid manifest or disallowed RPC origin leaves the page unchanged (`"unauthenticated"`). A supplied `manifest` skips the discovery request and its authentication check. The RPC URL must share the discovery origin (the page or configured `baseUrl` for supplied manifests) unless you explicitly set `endpoint`. Use direct URLs because the client rejects redirects.

In the default `mode: "surface"`, the client hides existing HTML children of `target` (default `document.body`), except scripts, styles, templates and noscript elements. It leaves them attached and adds a `[data-talvy-agent-surface="js-pure"]` section with a three-line guide from `formatAgentSurfaceGuide` and one **Switch to standard UI** button. Use `mode: "api-only"` or `target: null` for the API alone. The target must belong to the current document. Dispose the previous registration before reusing its global name or mounted target.

The button and `registration.switchToStandardUi()` restore the standard UI, preserve subsequent changes to hidden and display values, and keep the API active. They also try to set `?talvy_ui=human` using the History API. Call `registration.dispose()` or abort its signal on teardown to remove the API and restore any remaining hidden content.

Every RPC sends `x-talvy-source: webmcp`. When an action stages a confirmation, the client emits `talvy:confirmation-required` with an optional RPC-origin approval link. Enforce approval on the server. Browser automation can make its own requests.

Playwright and Selenium can set `navigator.webdriver` to `true`. For tests that need the standard UI, skip registration, use `?talvy_ui=human`, or choose `mode: "api-only"`.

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

export function teardown() {
  registration.dispose();
}
```

## Consistent `401` challenges on RPC and standalone well-known routes

Both `createTalvyWellKnownFetchHandler` from `@talvy/core/http` and `createTalvyWellKnownHandler` from `@talvy/next` require a session by default. Pass `getContext` and forward the incoming request. Only set `requireAuthForCatalog: false` for a public catalog. When entities define `authorizeRead`, discovery manifests (`/.well-known/talvy.json`), `/llms.txt`, and Markdown negotiation filter entities per caller so unauthorized or anonymous requests never see restricted schemas or actions.

Use an absolute HTTPS `resourceMetadataUrl` for the deployed OAuth metadata endpoint. The discovery handler can build it from `origin`. Without an origin or explicit URL, discovery uses a root-relative path. The RPC handlers `createTalvyFetchHandler` and `createTalvyHandler` add the challenge when you supply `resourceMetadataUrl`. Set `discoveryLinkHeader` to include discovery links as well. For Bearer-only MCP endpoints without OAuth metadata, pass `bearerChallenge: true` to `createTalvyMcpHttpHandler` to emit `WWW-Authenticate: Bearer` (and `error="invalid_token"` when credentials fail).

## Accessible `<talvy-card>` action forms and opt-in declarative WebMCP

When `<talvy-card>` receives entity action metadata (via `el.actions`, the `actions` JSON attribute, or `card.actions`), its default table renders accessible `<form>`, `<label>`, and typed `<input>` or `<select>` controls per row. Irreversible action forms include a factual notice stating that submitting stages a request for separate human approval.

When an irreversible action stages successfully, the banner shows the confirmation summary. The card uses the returned `approvalUrl`, then `approval-base-url` plus the confirmation ID, then `/approvals/<id>` when action metadata is present. Mount a review page that uses the same tenant, user, and session as the RPC request.

The default view links to `/approvals/<id>` unless the app provides another review URL. The built-in RPC handler rejects every `/confirm` request. Use a review link and a server action. Inline buttons require a custom transport. A request header cannot prove a person clicked a button. Enforce any additional approval requirements on the server.

- `registerTalvyView` from `@talvy/client` notifies connected `<talvy-card>` elements reactively, so registering a custom view after `defineTalvyCardElement()` and element mount updates existing cards immediately.
- W3C WebMCP declarative form attributes (`toolname`, `tooldescription`, `toolparamdescription`) are disabled by default because per-row form attributes inflate browser snapshots on multi-row pages. Opt in per element with the `webmcp-declarative` attribute or `el.webMcpDeclarative = true`.

```html
<talvy-card entity="orders" webmcp-declarative></talvy-card>
```
