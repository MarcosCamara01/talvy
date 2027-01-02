# Hono + Prisma + Talvy example

A multi-tenant billing API built with Hono, Prisma SQLite, `@talvy/mcp`, and `@talvy/client` Web Components. No React or Next.js dependencies are used.

## What this example covers

- Multi-tenant schema (`Workspace`, `Customer`, `Invoice`) with private columns (`billingSecret`, `taxIdHash`, `email`) excluded by explicit `expose` allowlists.
- Row-level tenant scoping by `workspaceId` and role-gated reads via `authorizeRead`.
- Irreversible `voidInvoice` action staged for human approval and executed once via same-origin `POST /approvals/:id/approve` (calling `runtime.confirmAction`). The Refuse button sends a same-origin `POST /approvals/:id/refuse` and consumes the request without running it.
- MCP accepts only a bearer token issued by `signSessionToken(ctx, "mcp")`. RPC and approval routes require a cookie issued by `signSessionToken(ctx, "browser")`. Sign both for the same tenant, user and session. The signed audience prevents an agent token from authorizing a human decision.
- Plain HTML `/approvals` and `/approvals/:id` pages rendering the `<talvy-card>` Web Component served from `/assets/talvy-client.js`.

## Commands

Run from the repository root after `pnpm install` and `pnpm build`:

```bash
pnpm --filter @talvy/example-hono-prisma typecheck
pnpm --filter @talvy/example-hono-prisma test
```

Run the server locally with a SQLite database. Set the same private key in the server and session issuer. Without a key, authenticated routes reject every session.

```bash
export SESSION_SIGNING_KEY="$(openssl rand -hex 32)"
DATABASE_URL="file:./billing.db" pnpm --filter @talvy/example-hono-prisma db:generate
DATABASE_URL="file:./billing.db" pnpm --filter @talvy/example-hono-prisma db:push
DATABASE_URL="file:./billing.db" pnpm --filter @talvy/example-hono-prisma seed
DATABASE_URL="file:./billing.db" pnpm --filter @talvy/example-hono-prisma dev
```
