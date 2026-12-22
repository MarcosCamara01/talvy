# Talvy security checklist

Run through every item before deploying an app with Talvy.

## Data exposure

- Every entity declares a minimal `expose` allowlist. Never include password hashes, API keys, tokens, SSNs, internal margins, wholesale costs, or private contact emails.
- Every relation declares its own `expose` allowlist. Check nested schemas for private fields such as `reviewerEmail` or `contactEmail`.
- Inspect generated SQL or Prisma `select` objects in tests to confirm excluded columns are never queried from the database.

## Row-level isolation

- Every tenant-scoped or user-owned entity provides a fail-closed `scope` predicate bound to `ctx.tenantId` and `ctx.userId`.
- Every scoped relation defines its own `scope` callback so `JOIN` and `expand()` cannot pull rows from another tenant.
- `getContext(req)` derives `tenantId`, `userId`, `sessionId`, and `roles` strictly from a server-verified session or token. Unauthenticated requests return `null` (`401`).

## Write safety and two-tier confirmation

- Every destructive, financial, or external side-effect action sets `risk: "irreversible"`.
- Agent calls (`callTool`, MCP, WebMCP) always stage irreversible actions and return `status: "awaiting_human_confirmation"`.
- Confirmation tokens are bound to `(tenantId, userId, sessionId)` and a SHA-256 `payloadHash` over the approved entity, action, IDs, params, and row snapshot.
- `consumeConfirmation` executes atomically at the database layer so concurrent approvals succeed at most once and replays return `409 CONFIRMATION_CONSUMED`.

## Prompt and manifest safety

- Ledger prompt summaries escape XML delimiter tags so untrusted database values cannot break out of `<talvy_ledger>` boundaries.
- `/.well-known/talvy.json` is built with `createDiscoveryManifest` and validated with `talvyDiscoveryManifestSchema`. Confirm it contains only public entity names, exposed field names, filters, lazy relation names, and action schemas with zero private columns, table names, or user data.
- Origin validation stays enabled on `POST /api/talvy/*` (`createTalvyHandler`) to block cross-site requests.
