# Zero-context agent discovery

When an agent opens a web app with no prior documentation, it relies on standard HTTP headers, well-known URLs, HTML links, and browser tool registrations to find structured read and write channels without scraping paginated HTML.

Talvy implements auth-safe web discovery standards across `@talvy/core`, `@talvy/next`, and `@talvy/client` without exposing private schemas or tenant rows to unauthenticated callers.

## Auth-safe discovery endpoints

`createDiscoveryHandler` from `@talvy/core` serves standard discovery routes as one Fetch API handler `(request: Request) => Promise<Response | null>`. It returns `null` for requests it does not handle, so existing routes fall through unchanged.

- `GET /.well-known/talvy.json`: Serves the discovery manifest fail-closed by default (`requireAuthForCatalog: true`). Unauthenticated callers receive `401` with RFC 9728 `WWW-Authenticate`, RFC 8288 `Link`, and zero entity, action, or column names. Authenticated callers receive the full JSON manifest with `Cache-Control: private, no-store`. Pass `requireAuthForCatalog: false` only for intentionally public catalogs.
- `GET /llms.txt`: Serves a compact Markdown v2 capability card when `getContext(request)` returns a caller. When `getContext(request)` returns `null`, it serves only the public service name, description, authentication methods, and metadata URLs, with zero entity names, action names, column names, or tenant data. Always sends `Vary: Accept, Cookie, Authorization` and an RFC 8288 `Link` header.
- `GET /.well-known/mcp/server-card.json`: Serves a SEP-2127 MCP server card with public transport and authentication metadata only.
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
| `prefersMarkdown` from `@talvy/core` | RFC 9110 `Accept` | Parses quality values and returns `true` only when `text/markdown` is explicitly requested with `q > 0` and `q >= text/html`. Wildcards never match. |
| `renderLlmsMarkdown` from `@talvy/core` | Markdown v2 | Renders an auth-safe capability card with 1-line JSON examples (`aggregate` as a single string, `groupBy`, `batch`, lazy `include`, `where` operators, and `POST /api/talvy/action` staging) when authenticated, or a zero-schema auth notice when `ctx` is `null`. |
| `buildMcpServerCard` from `@talvy/core` | SEP-2127 | Builds public transport and auth metadata for `/.well-known/mcp/server-card.json`. |
| `buildOAuthProtectedResource` from `@talvy/core` | RFC 9728 | Builds `/.well-known/oauth-protected-resource` JSON metadata. |
| `buildWwwAuthenticateHeader` from `@talvy/core` | RFC 9728 | Builds `WWW-Authenticate: Bearer resource_metadata="..."` for `401` responses. |

## Next.js helpers in `@talvy/next`

`@talvy/next` wraps `createDiscoveryHandler` and RFC 8288 headers for App Router routes and middleware:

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

export async function GET(request: NextRequest) {
  const discovery = await handleDiscovery(request);
  if (discovery !== null) {
    return discovery;
  }
  return withTalvyDiscoveryHeaders(NextResponse.next(), { varyAccept: true });
}
```

## Compact 3-tool WebMCP mode

For paginated and multi-entity apps, register browser WebMCP tools with `mode: "compact"` from `@talvy/client/webmcp`.

- `getModelContext` from `@talvy/client/webmcp` resolves the W3C draft `document.modelContext` with automatic fallback to `navigator.modelContext`.
- `mode: "compact"` registers three tools (`talvy_query`, `talvy_act`, `talvy_check`) instead of per-entity tools, keeping tool schemas compact and bounded (under 4.3 KB for a 5-entity app) while exposing `groupBy`, `aggregate`, `batch`, and `where` operator guidance (`eq`/`in` only for IDs and enums).
- Calls route directly to `POST /api/talvy/query`, `POST /api/talvy/action`, and read-only `POST /api/talvy/confirmations`, with `x-talvy-source: webmcp`, origin-safe `approvalUrl` checks, and `AbortController` cleanup on disposal.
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

## Consistent `401` challenges on RPC and standalone well-known routes

Standalone manifests also require a session by default. Pass the incoming request to the handler. Use `requireAuthForCatalog: false` only for a public catalog. Supply `getContext` and an optional `resourceMetadataUrl` to `createTalvyWellKnownFetchHandler` from `@talvy/core/http` (or `createTalvyWellKnownHandler` from `@talvy/next`) to fail closed with `401`, RFC 9728 `WWW-Authenticate`, and RFC 8288 `Link` on standalone `/.well-known/talvy.json` routes. Pass `resourceMetadataUrl` (and optional `discoveryLinkHeader`) to `createTalvyFetchHandler` from `@talvy/core/http` or `createTalvyHandler` from `@talvy/next` so unauthenticated RPC calls emit the same RFC 9728 challenge header as MCP and discovery routes.

## Accessible `<talvy-card>` action forms and opt-in declarative WebMCP

When `<talvy-card>` receives entity action metadata (via `el.actions`, the `actions` JSON attribute, or `card.actions`), its default table renders accessible `<form>`, `<label>`, and typed `<input>` or `<select>` controls per row. Irreversible action forms include a factual notice stating that submitting stages a request for separate human approval.

Submitting an irreversible action posts structured `params` to `POST /api/talvy/action` and displays the pending confirmation banner (`Pending human approval (irreversible action): <summary>`) together with the `/approvals/<id>` review link. When an approval link is present, the inline `Confirm` button is hidden by default so browser agents do not auto-approve staged writes; opt in to an inline button explicitly with the `inline-confirm` attribute (`el.inlineConfirm = true`).

- `registerTalvyView` from `@talvy/client` notifies connected `<talvy-card>` elements reactively, so registering a custom view after `defineTalvyCardElement()` and element mount updates existing cards immediately.
- W3C WebMCP declarative form attributes (`toolname`, `tooldescription`, `toolparamdescription`) are disabled by default because per-row form attributes inflate browser snapshots on multi-row pages. Opt in per element with the `webmcp-declarative` attribute or `el.webMcpDeclarative = true`.

```html
<talvy-card entity="orders" webmcp-declarative></talvy-card>
```
