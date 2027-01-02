# Use Talvy on any website

Choose the smallest Talvy setup that fits your architecture. Every mode uses the same fail-closed defaults and composes cleanly when a site combines static pages, interactive frontend tools, public catalogs, and authenticated user data.

## Pick your architecture

| Website type | What you run | Packages | Deep guide |
| --- | --- | --- | --- |
| Static blog, docs, or marketing site | `npx @talvy/cli build --static <dir> --out <out> --edge cloudflare\|vercel\|netlify\|all` | `@talvy/cli` (dev) | [Static sites without a backend](static-sites.md) |
| Zero-backend calculator, editor, or SPA | `npx @talvy/cli init --client` with `defineClientAction` and `registerClientActions` | `@talvy/client`, `zod` | [Client-side actions without a backend](client-actions.md) |
| Hybrid e-commerce storefront (public catalog + logged-in cart and orders) | One runtime with `access: "public"` catalog entities and default authenticated order entities, plus optional static pages and client actions | `@talvy/core`, `@talvy/drizzle` or `@talvy/prisma`, `@talvy/client` | [Multi-tenant security](multi-tenant-security.md) |
| Multi-tenant SaaS app with a database | `npx @talvy/cli init` with Drizzle (SQLite, PostgreSQL, MySQL) or Prisma | `@talvy/core`, `@talvy/drizzle` or `@talvy/prisma`, `@talvy/next` or `@talvy/core/http` | [Next.js and Drizzle](quickstart-drizzle.md) or [Next.js and Prisma](quickstart-prisma.md) |
| Headless CMS, REST, or GraphQL app without an ORM | `createSourceEntity` and `defineStandaloneAction` | `@talvy/core`, `@talvy/core/http` | [Without an ORM](without-an-orm.md) |
| Hono, Express, Astro, Cloudflare Workers, or custom Fetch server | `createTalvyFetchHandler`, `createDiscoveryHandler`, `<talvy-card>`, `createTalvyMcpHttpHandler` | `@talvy/core`, `@talvy/client`, `@talvy/mcp` | [Outside Next.js](other-servers.md) |

## Mix public catalogs and private user data in one runtime

An e-commerce site or public portal often needs anonymous browsing for products or articles alongside tenant-scoped orders, carts, or account actions. Mark only the public entities, public relations, and public reversible actions with `access: "public"`. Everything else stays `"authenticated"` by default.

```ts
import { createMemorySessionStore, createTalvyRuntime, defineAction } from "@talvy/core";
import { drizzleEntity } from "@talvy/drizzle";
import { eq } from "drizzle-orm";
import { z } from "zod";
import { db } from "./db";
import { orders, products } from "./schema";

export const productsEntity = drizzleEntity({
  name: "products",
  access: "public",
  db,
  table: products,
  expose: ["id", "name", "priceCents"],
  // Public entities still enforce row-level scope. Anonymous callers receive ctx === null.
  scope: (_ctx, table) => eq(table.published, 1),
  actions: {
    estimateShipping: defineAction({
      access: "public",
      risk: "reversible",
      params: { country: z.string().min(2) },
      authorize: () => true,
      execute: async ({ rows, params }) => ({ country: params.country, items: rows.length }),
    }),
  },
});

export const ordersEntity = drizzleEntity({
  name: "orders",
  db,
  table: orders,
  expose: ["id", "status", "totalCents"],
  // Default authenticated entities always receive a verified non-null session ctx.
  scope: (ctx, table) => eq(table.userId, ctx.userId),
});

export const runtime = createTalvyRuntime({
  entities: [productsEntity, ordersEntity],
  store: createMemorySessionStore(),
});
```

Security guarantees for hybrid runtimes:

- Unauthenticated calls (with no `Authorization` header) to `/.well-known/talvy.json`, `/llms.txt`, `Accept: text/markdown`, MCP `tools/list`, and `talvyToAiTools({ runtime, ctx: null })` expose only `access: "public"` entities, public relations, and public reversible actions. Private entity, relation, aggregate, and action names never appear in manifests, Markdown, or error hints.
- Any request carrying a non-empty `Authorization` header that fails authentication (`getContext` returns `null` or throws `TalvyError("UNAUTHORIZED")`) fails closed with `401 UNAUTHORIZED`, `Cache-Control: no-store`, and `WWW-Authenticate` (including `error="invalid_token"` for Bearer headers) across HTTP RPC, Next.js, discovery, well-known, and MCP handlers instead of downgrading to anonymous access.
- Anonymous reads and public actions run statelessly with zero `SessionStore` writes and omit session `ref` handles.
- `defineEntity`, `defineAction`, and `defineStandaloneAction` reject `access: "public"` with `risk: "irreversible"` or `authorizeRead` at both TypeScript compile time and definition time, so irreversible writes always require a verified login session and server-bound human approval.
- `allowedOrigins` acts as an exclusive allowlist across `validateOrigin`, HTTP RPC, Next.js, and MCP (blocking DNS rebinding via the `Host` header).
- Anonymous `GET /api/talvy/state` and `GET /api/talvy/ui-state` remain `401 UNAUTHORIZED`. `useAgentState` in `@talvy/react` degrades cleanly to local React state on public pages without a sticky error.

## Compose backend, static pages, and client actions on one page

A single page can register all three browser channels in any order and across separate JavaScript bundles:

- `registerTalvyAgentSurface` for backend entities from `/.well-known/talvy.json`.
- `registerStaticTalvyBrowser` for static `pages` built with `talvy build --static`.
- `registerClientActions` or `registerClientAction` for local browser functions.

`@talvy/client` coordinates them through one document-scoped host on `window.talvy` and one shared WebMCP registration:

- `window.talvy.describe()` merges entities and actions across all active slices.
- `window.talvy.query()` routes each entity to its owning slice and splits cross-slice `batch` queries in parallel while preserving result order.
- `window.talvy.act()` runs registered client actions locally and forwards entity or backend actions to the server RPC endpoint.
- Calling `await registration.refresh()` after single-page sign-in or sign-out re-fetches `/.well-known/talvy.json` and updates the live interface and catalog immediately. If refresh fails authentication, the backend slice fails closed and clears its entities and actions.
- Calling `registration.dispose()` on one composed registration tears down only its own slice without breaking sibling slices. The host restores the DOM and deletes `window.talvy` only when the last slice disposes.
- While active, `document.documentElement.dataset.talvySurface` reports `"surface"`, `"api-only"`, `"human"`, or `"webmcp"`, and restores its previous value when the final slice disposes.

## Audit every project type

`npx @talvy/cli audit --dir <path>` detects database apps, static HTML sites, client-action apps, and hybrid apps automatically:

```bash
npx @talvy/cli audit --dir examples/static-blog
npx @talvy/cli audit --dir examples/static-calculator
npx @talvy/cli audit --dir examples/next-store --fail-under 100
```
