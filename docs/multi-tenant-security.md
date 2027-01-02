# Multi-tenant security and fail-closed authorization

Connecting an LLM agent to a multi-tenant database shifts authorization bugs from rare edge cases to routine failures. An agent will query every column a tool returns, pass unexpected filter values, and repeat tool calls when a response is ambiguous. System prompts do not stop any of those behaviors.

Talvy enforces data exposure, row-level isolation, write authorization, and human approvals in TypeScript on the server. When a check is missing, throws, or returns an empty value, the runtime denies the request before touching a table.

## Failure modes in agent-facing databases

Exposing a SaaS schema directly to an agent or through ad-hoc MCP tools produces six recurring failures.

**Missing tenant scope.** A query handler forgets a `tenantId` predicate, or a Prisma `where` object receives `{ tenantId: undefined }`. Prisma drops keys whose value is `undefined`, turning a tenant filter into an unscoped table scan across every organization.

**Unscoped joins and child foreign keys.** The root table filters by `orgId`, then joins a `teams`, `members`, or `attachments` table without applying a tenant filter on the joined table. An attacker-controlled foreign key or shared lookup ID pulls rows from another organization through the join.

**Private column leakage.** A route runs `SELECT *`, omits a Prisma `select` clause, or relies on a denylist of columns to strip. Six months later someone adds `resetCode`, `otpSecret`, `passwordHash`, or `costCents` to the table, and every agent starts reading it.

**Approval bypass and double-execution races.** An agent proposes an irreversible write and the human clicks approve twice, or two tabs submit the same confirmation ID at once. Without an atomic single-use lock, the database executes the write twice. Even with a lock, the underlying row can change between the moment the agent staged the request and the moment the human clicks approve.

**Spoofed approval links and text reordering.** An approval page reads action text or status messages from URL query parameters, letting a crafted link show harmless text for a destructive action. A related bug comes from untrusted record names containing Unicode bidirectional override characters that visually reverse amounts or IDs on the confirmation screen.

**Oversized queries and context floods.** An agent requests `limit: 50000`, sends a large `offset`, or expands a one-to-many relation with thousands of child rows. The query either scans the whole table or dumps tens of thousands of tokens into the model context.

## How Talvy fails closed

Talvy addresses each failure mode in the runtime and ORM adapters rather than in prompt instructions.

### Mandatory `expose` allowlists instead of blocklists

Every entity and every relation must declare an explicit `expose` allowlist. Columns omitted from `expose` never enter the generated SQL `SELECT` or Prisma `select`, and never leave the database. When you add a `passwordHash`, `otp`, `resetCode`, or `apiKey` column to a table later, it stays hidden until someone explicitly adds it to `expose`. You can also pass an optional `privateColumns` guard list, and `defineEntity` fails fast at startup if any listed column overlaps `expose`.

Two companion safeguards back up `expose`:

- `computed` fields derive read-only values on the server. If you add `mapFilter` to make a computed field filterable, its source column becomes searchable, so never map a private column in `mapFilter`.
- `npx @talvy/cli init` and `npx @talvy/cli audit` classify column names and table names (`passwordHash`, `otp`, `totp`, `resetCode`, `apiKey`, `secret`, `token`, and sign-in tables like `verifications`, `password_resets`, `otps`, and `api_keys`). Exposing a credential column is a critical finding that caps the audit score at 49.

### Hybrid public and authenticated access

Entities, relations, and actions default to `access: "authenticated"` and reject unauthenticated requests with `401 UNAUTHORIZED`. For storefronts or public portals that combine an anonymous catalog with signed-in user records, opt in only the public pieces with `access: "public"`.

- Public entities still run `scope(ctx, ...)` with `ctx === null` for anonymous callers, so unpublished drafts or soft-deleted rows never leak. Drizzle and Prisma adapters also fail closed when an anonymous query tries to follow a private relation or a relation whose target defines `authorizeRead`.
- Public reads and actions execute statelessly with zero `SessionStore` writes and omit session `ref` handles.
- `defineEntity`, `defineAction`, and `defineStandaloneAction` reject `access: "public"` with `risk: "irreversible"` or `authorizeRead` at both TypeScript compile time and definition time, so destructive writes always require a verified login session and server-bound approval.
- Anonymous discovery (`/.well-known/talvy.json`, `/llms.txt`, `Accept: text/markdown`), MCP `tools/list`, and `talvyToAiTools({ runtime, ctx: null })` include only `access: "public"` entities, public relations, and public reversible actions. Private entity, relation, aggregate, and action names stay isolated from discovery output and error messages or hints.
- Any request sending a non-empty `Authorization` header that fails authentication (`getContext` returns `null` or throws `TalvyError("UNAUTHORIZED")`) fails closed with `401 UNAUTHORIZED`, `Cache-Control: no-store`, and `WWW-Authenticate` (including `error="invalid_token"` for Bearer headers) across HTTP RPC, Next.js, discovery, well-known, and MCP handlers instead of downgrading to anonymous access.

### Coarse read gate with `authorizeRead`

Every entity accepts an optional `authorizeRead(ctx)` callback (sync or async). Talvy calls it before `query`, `expand`, inline `include`, `batch`, and action resolution. If it returns `false`, the runtime throws `FORBIDDEN` without running a query. Use `authorizeRead` for role checks such as restricting billing or audit entities to admins. Because `talvyToAiTools` builds tool definitions synchronously, return a synchronous boolean from `authorizeRead` when passing that runtime to `talvyToAiTools` (an async `authorizeRead` fails closed there).

### Fail-closed row-level `scope` on entities and relations

Once you configure `scope` on an entity or a relation, it must return a valid filter condition for every caller across selects, `expand`, inline `include`, `batch`, and actions.

- Returning `undefined` or `null`, throwing an error, or returning a rejected promise denies the request with `FORBIDDEN` before Talvy touches any table.
- On Prisma, Talvy recursively inspects the returned `where` object with `findUndefinedField`. Returning `{ tenantId: undefined }` or a nested object containing `undefined` throws `FORBIDDEN` instead of letting Prisma drop the filter.
- To allow every row on purpose (for example, for a support superadmin), you must return an explicit allow-all value: `sql\`1 = 1\`` in Drizzle, or `{}` in Prisma.
- On Drizzle relations, Talvy passes the aliased join table proxy as the `table` argument to the relation's `scope(ctx, table, request)`. Always reference columns through that `table` parameter, not the outer imported table, so joined rows are filtered on the alias.
- A `scope` can be async and call an external permission service. Use `request.once(lookupFn)` so all entities and relations in one request share a single lookup. If the permission service times out or throws, Talvy logs the failure on the server and returns `FORBIDDEN` to the caller.

### Single-use confirmations, row locks, and payload hashes

When an agent calls an action marked `risk: "irreversible"`, Talvy executes nothing. It stores a pending confirmation bound to `(tenantId, userId, sessionId)`, sets a TTL (5 minutes by default, configurable with `confirmationTtlMs`), and computes a SHA-256 `payloadHash` over `{ entity, action, ids, params, rows, uniqueWhere }`.

When the human approves the request through `runtime.confirmAction(ctx, confirmationId)`:

1. Talvy opens a fresh `ScopeRequest` so revoked permissions take effect immediately.
2. Before consuming the confirmation, it reloads the target rows, recomputes `payloadHash`, re-checks any compound `uniqueWhere` filter, and runs `authorize` and `guard`. If the record changed while waiting, it throws `CONFIRMATION_INVALID` without burning the confirmation on a transient mismatch.
3. It consumes the confirmation atomically with a conditional `UPDATE` matching `confirmationId`, `tenantId`, `userId`, `sessionId`, `status = 'pending'`, and `expiresAt > now`. SQLite and PostgreSQL use `UPDATE ... RETURNING`, MySQL checks `affectedRows === 1`, and Prisma checks `updateMany` with `count === 1`. Only one concurrent caller can win. Every other caller receives `already_consumed`.
4. For database-backed actions, Talvy runs `execute` inside a transaction that locks or isolates the target rows. Drizzle PostgreSQL locks rows with `FOR NO KEY UPDATE OF <table>` in primary-key order to prevent deadlocks. Drizzle MySQL uses `FOR UPDATE` in primary-key order. Compound `where` writes upgrade to `isolationLevel: "serializable"` on PostgreSQL and MySQL, and `behavior: "immediate"` on SQLite. Prisma runs at `RepeatableRead` on PostgreSQL and `Serializable` on MySQL and SQL Server, upgrading to `Serializable` for compound `where` writes.
5. Inside that transaction, Talvy reloads the rows again, re-verifies `payloadHash`, `uniqueWhere`, `authorize`, and `guard`, and only then runs `execute`.

### Approval URL integrity and `talvy_check`

The approval page generated by `npx @talvy/cli init` (`app/approvals/[id]/page.tsx`) authenticates the human through your site's `getTalvyContext`, preserves the verified login session ID, and loads the pending confirmation from `talvyRuntime.store.getConfirmation(approver, id)`. It never reads action names, target IDs, or summaries from query parameters.

Only fixed error codes (`CONFIRMATION_INVALID`, `FORBIDDEN`, `NOT_FOUND`, `GUARD`) travel in `?result=`, and `describeState` ignores `?result=` once the server reports that the confirmation is no longer `waiting`. On the server, `keepReadingOrder` strips Unicode bidirectional override and embedding characters (`U+202A` to `U+202E`) and unclosed isolate characters (`U+2066` to `U+2069`) from approval text so untrusted field values cannot reorder amounts or identifiers.

HTTP handlers in `@talvy/core/http` and `@talvy/next` validate the `Origin`, `Referer`, and cross-site `Sec-Fetch-Site` headers on state-changing `POST` requests (`validateOrigin`, with `allowedOrigins` and `requireOrigin` options) and enforce a 1 MiB body cap (`maxBodyBytes`). `createTalvyMcpHttpHandler` in `@talvy/mcp` validates `Origin`, `Referer`, and cross-site `Sec-Fetch-Site` on both `POST` and `GET` requests while allowing non-browser MCP clients without an `Origin` header unless `requireOrigin: true` is set. Whenever `allowedOrigins` is configured on `validateOrigin`, HTTP RPC, Next.js, or MCP handlers, it acts as an exclusive allowlist with no fallback to the `Host` header, blocking DNS rebinding. RPC always rejects direct confirmation, even with no source header. MCP form answers have no authority. Use a separate approval channel if an agent can control the signed-in browser. Browser WebMCP calls sending `x-talvy-source: webmcp` can only downgrade the execution actor to `"agent"`, never elevate an agent to `"human"`.

When an MCP server has at least one irreversible action, `@talvy/mcp` automatically registers `talvy_check`. It is read-only (`readOnlyHint: true`), reads the confirmation and ledger status (`waiting`, `executed`, `outcome_unknown`, `no_receipt`, `expired`, or `refused`), and never approves anything.

### Receipt verification with `confirmedAction`

In chat loops, an LLM can tell the user "I cancelled the invoice" without calling a write tool. `confirmedAction` and `verifyTurnReceipts` in `@talvy/core` (and `verifyAiSdkResult` in `@talvy/ai-sdk`) inspect the actual tool call results against `actionExecutionResultSchema`.

`confirmedAction` distinguishes five outcomes: `confirmed`, `awaiting_human_confirmation`, `outcome_unknown`, `rejected`, and `unconfirmed`. It retries at most once, and only when zero tool calls ran on the first attempt. If any tool call already executed or returned `outcome_unknown`, it never auto-retries.

### Query and response bounds

Talvy caps query size at every layer so one agent call cannot scan a table or blow up context:

- `defaultLimit` defaults to 20 rows and `maxRows` defaults to 100 rows. Requests above `maxRows` clamp to `maxRows`.
- `MAX_QUERY_OFFSET` caps `offset` at 10,000 rows to prevent deep `OFFSET` scans.
- `MAX_BATCH_QUERIES` caps `batch` reads at 10 sub-queries per call.
- Lazy one-to-many relations default `maxItemsPerParent` to 10 and cap it at 100. Drizzle enforces that bound in SQL with `ROW_NUMBER() OVER (PARTITION BY ...)`.
- `optimization.maxResponseTokens` trims tool responses progressively, clipping long strings at 120 characters and returning `truncated` metadata with a narrowing hint.

## Drizzle example (PostgreSQL)

This example defines a tenant-scoped `invoices` entity with a scoped `lineItems` relation, a coarse `authorizeRead` role check, hidden credential and internal fields, and an irreversible `voidInvoice` action.

```ts
import { defineAction, type TalvyContext } from "@talvy/core";
import { createDrizzlePgEntity, type DrizzlePgDb } from "@talvy/drizzle/pg";
import { and, eq, inArray, sql } from "drizzle-orm";
import { integer, pgTable, text } from "drizzle-orm/pg-core";
import { z } from "zod";

export const invoices = pgTable("invoices", {
  id: integer("id").primaryKey().generatedAlwaysAsIdentity(),
  orgId: text("org_id").notNull(),
  teamId: text("team_id").notNull(),
  number: text("number").notNull(),
  status: text("status", { enum: ["draft", "open", "paid", "void"] }).notNull(),
  amountCents: integer("amount_cents").notNull(),
  internalNotes: text("internal_notes"),
  webhookSecret: text("webhook_secret").notNull(),
});

export const lineItems = pgTable("line_items", {
  id: integer("id").primaryKey().generatedAlwaysAsIdentity(),
  orgId: text("org_id").notNull(),
  invoiceId: integer("invoice_id").notNull(),
  description: text("description").notNull(),
  amountCents: integer("amount_cents").notNull(),
  costCents: integer("cost_cents").notNull(),
});

export function buildInvoicesEntity(db: DrizzlePgDb) {
  return createDrizzlePgEntity({
    name: "invoices",
    db,
    table: invoices,
    description: "Organization invoices for the active team",
    expose: ["id", "number", "status", "amountCents"],
    maxRows: 50,
    defaultLimit: 20,
    optimization: { maxResponseTokens: 1200 },
    authorizeRead: (ctx: TalvyContext) =>
      ctx.roles.includes("billing_reader") || ctx.roles.includes("admin"),
    scope: (ctx, table) => {
      if (ctx.roles.includes("superadmin")) {
        return sql`1 = 1`;
      }
      const teamId = typeof ctx.claims?.["teamId"] === "string" ? ctx.claims["teamId"] : null;
      if (teamId === null) {
        return undefined;
      }
      return and(eq(table.orgId, ctx.tenantId), eq(table.teamId, teamId));
    },
    relations: {
      lineItems: {
        table: lineItems,
        localKey: "id",
        targetKey: "invoiceId",
        cardinality: "many",
        lazy: true,
        maxItemsPerParent: 20,
        expose: ["id", "description", "amountCents"],
        scope: (ctx, table) => eq(table.orgId, ctx.tenantId),
      },
    },
    actions: {
      voidInvoice: defineAction({
        risk: "irreversible",
        description: "Void an open invoice. reason explains why it was voided.",
        params: { reason: z.string().min(3).max(200) },
        authorize: ({ ctx }) => ctx.roles.includes("admin"),
        guard: ({ rows }) =>
          rows.every((row) => row["status"] === "open")
            ? { ok: true }
            : { ok: false, reason: "Only open invoices can be voided." },
        summarize: ({ rows, params }) =>
          `Void ${rows.map((row) => String(row["number"])).join(", ")} (${params.reason})`,
        execute: async ({ ctx, ids, tx }) => {
          await tx
            .update(invoices)
            .set({ status: "void" })
            .where(and(eq(invoices.orgId, ctx.tenantId), inArray(invoices.id, ids.map(Number))));
        },
      }),
    },
  });
}
```

If `ctx.claims?.["teamId"]` is missing for a non-superadmin, `scope` returns `undefined` and Talvy rejects the call with `FORBIDDEN` before executing SQL. `internalNotes`, `webhookSecret`, and `costCents` are absent from `expose`, so they never leave PostgreSQL.

## Prisma example

With Prisma, pass the model name as a string (such as `"invoice"`) so Talvy can resolve the transactional delegate inside `prisma.$transaction`.

```ts
import type { TalvyContext } from "@talvy/core";
import { createPrismaEntity, definePrismaAction, type PrismaClientLike } from "@talvy/prisma";
import { z } from "zod";

const invoiceSchema = z.object({
  id: z.number().int(),
  number: z.string(),
  status: z.enum(["draft", "open", "paid", "void"]),
  amountCents: z.number().int(),
  lineItems: z.array(
    z.object({
      id: z.number().int(),
      description: z.string(),
      amountCents: z.number().int(),
    }),
  ),
});

interface AppPrismaTx {
  invoice: {
    findMany(args?: Record<string, unknown>): Promise<unknown[]>;
    count(args?: Record<string, unknown>): Promise<number>;
    updateMany(args: Record<string, unknown>): Promise<{ count: number }>;
  };
  lineItem: {
    findMany(args?: Record<string, unknown>): Promise<unknown[]>;
    count(args?: Record<string, unknown>): Promise<number>;
  };
}

export function buildPrismaInvoicesEntity(prisma: PrismaClientLike<AppPrismaTx>) {
  return createPrismaEntity({
    name: "invoices",
    prisma,
    model: "invoice",
    schema: invoiceSchema,
    expose: ["id", "number", "status", "amountCents"],
    maxRows: 50,
    defaultLimit: 20,
    authorizeRead: (ctx: TalvyContext) =>
      ctx.roles.includes("billing_reader") || ctx.roles.includes("admin"),
    scope: (ctx) => {
      if (ctx.roles.includes("superadmin")) {
        return {};
      }
      const teamId = typeof ctx.claims?.["teamId"] === "string" ? ctx.claims["teamId"] : undefined;
      return { orgId: ctx.tenantId, teamId };
    },
    relations: {
      lineItems: {
        model: "lineItem",
        localKey: "id",
        targetKey: "invoiceId",
        cardinality: "many",
        lazy: true,
        maxItemsPerParent: 20,
        expose: ["id", "description", "amountCents"],
        scope: (ctx) => ({ orgId: ctx.tenantId }),
      },
    },
    actions: {
      voidInvoice: definePrismaAction(prisma, {
        risk: "irreversible",
        description: "Void an open invoice. reason explains why it was voided.",
        params: { reason: z.string().min(3).max(200) },
        authorize: ({ ctx }) => ctx.roles.includes("admin"),
        guard: ({ rows }) =>
          rows.every((row) => row["status"] === "open")
            ? { ok: true }
            : { ok: false, reason: "Only open invoices can be voided." },
        summarize: ({ rows, params }) =>
          `Void ${rows.map((row) => String(row["number"])).join(", ")} (${params.reason})`,
        execute: async ({ ctx, ids, tx }) => {
          await tx.invoice.updateMany({
            where: { orgId: ctx.tenantId, id: { in: ids.map(Number) } },
            data: { status: "void" },
          });
        },
      }),
    },
  });
}
```

When `teamId` is `undefined`, Prisma on its own would drop that key and return every team in the organization. Talvy catches `undefined` inside `scope` and throws `FORBIDDEN` before Prisma runs.

## Verifying tool receipts in chat loops

Wrap model turns that can trigger writes with `confirmedAction` so the application checks real tool receipts instead of trusting assistant prose.

```ts
import { confirmedAction, type ToolCallRecord } from "@talvy/core";

export async function runWriteTurn(
  invokeModel: (isRetry: boolean) => Promise<{ text: string; calls: readonly ToolCallRecord[] }>,
) {
  const { outcome, turn, attempts } = await confirmedAction({
    expectedTools: ["talvy_act"],
    runTurn: ({ isRetry }) => invokeModel(isRetry),
    shouldRetryWhenZeroCalls: (first) => first.calls.length === 0,
  });

  switch (outcome.kind) {
    case "confirmed":
      return { status: "done", receiptId: outcome.receipt.receiptId, text: turn.text };
    case "awaiting_human_confirmation":
      return { status: "pending", confirmation: outcome.confirmation, text: turn.text };
    case "outcome_unknown":
      return { status: "check_external_system", receiptId: outcome.receiptId, reason: outcome.reason };
    case "rejected":
      return { status: "rejected", reason: outcome.reason };
    case "unconfirmed":
      return { status: "not_executed", attempts, text: turn.text };
  }
}
```

## Security checklist before shipping

1. Return identical `tenantId` and `userId` values from both your web session (`talvy/context.ts`) and your MCP authenticator (`talvy/mcp-context.ts`). Otherwise the approval page will not find pending requests.
2. Issue dedicated MCP bearer tokens or OAuth audiences scoped only to `/api/mcp`. Never reuse general API keys that bypass approvals.
3. Audit every `expose` array and every `computed.mapFilter` source column by hand. Generic column names like `metadata` or `config` can hold secrets that pattern matching cannot detect.
4. Set `APP_URL` and, behind a TLS-terminating reverse proxy, pass `allowedOrigins` to your Talvy HTTP and MCP handlers (and `validateOrigin` on approval `POST` routes) so only your public origin is accepted without falling back to `Host`.
5. Run `npx @talvy/cli audit` in CI and add an automated test that queries as tenant B for tenant A's record ID and asserts zero rows returned.
