# Troubleshooting

- [Find the real error](#find-the-real-error)
- [At startup](#at-startup)
- [When reading](#when-reading)
- [Actions and approvals](#actions-and-approvals)
- [HTTP, MCP and cards](#http-mcp-and-cards)
- [Error codes](#error-codes)

Fix the cause, not the symptom. Three shortcuts make an error go away by opening a hole: removing a `scope` to fix an empty result, changing `irreversible` to `reversible` to fix a failed approval, and allowing every origin to fix a 403.

## Find the real error

Public errors leave out the details, and Talvy's handlers don't log unexpected ones. A 500 can leave nothing in the server log. Reproduce it in a script:

```ts
// scripts/debug-talvy.ts
import { isTalvyError } from "@talvy/core";
import { talvyRuntime } from "@/talvy/runtime";

const ctx = { tenantId: "org_a", userId: "alice", sessionId: "debug", roles: ["admin"] };

try {
  const { card } = await talvyRuntime.query(ctx, "products", {}, { recordUiEvent: false });
  console.log(card.count, card.rows[0]);
} catch (error) {
  console.dir(isTalvyError(error) ? error.toJSON() : error, { depth: 6 });
}
process.exit(0);
```

Run it with `npx tsx scripts/debug-talvy.ts`. `details` names the exact field and what it received.

## At startup

| Message | Cause and fix |
| --- | --- |
| `must be a scalar string, number, integer, or boolean` | `z.date()`, an array or an object is in `expose`. See the column types in [databases.md](databases.md#column-types) |
| `schema must be a ZodObject`, `must be a standard Zod schema`, or `exactOptional is not a function` | Zod 3, or the `zod/v4` subpath of Zod 3. Install `zod@^4` |
| `primary key "id" must be listed in "expose"` | Expose it, or set `key` to the real primary key |
| `filter path ... is not an exposed field` | Filters only work on exposed fields and eager relations |
| `must specify an explicit "targetKey"` | A `cardinality: "many"` relation needs the child's foreign key |
| `Prisma model delegate ... was not found` | `model` is the client property (`invoiceLine`, not `InvoiceLine`). Run `prisma generate` |
| `ERR_PACKAGE_PATH_NOT_EXPORTED` from `drizzle-kit` | The schema file imports `@talvy/drizzle`. Remove that import |
| `Cannot find module 'next/server'` | `@talvy/next` runs outside Next.js. Use the handler in [web-components.md](web-components.md) |

## When reading

| Symptom | Cause and fix |
| --- | --- |
| 500, and the script says a `talvy_*` table doesn't exist | The session tables are missing, or `drizzle-kit push` dropped them. See [databases.md](databases.md#session-tables) |
| `Row failed exposed schema validation` | The Zod type isn't what the driver returns. Usually a timestamp, a decimal, or a null in a field that isn't `.nullable()` |
| `Invalid query filter` | A filter that isn't in `filters`, a `limit` above `maxRows`, or `offset`, which doesn't exist |
| 500 on a `contains` filter | `contains` on an enum, uuid or timestamp column. List `filters` without it |
| No rows | The tenant in the context doesn't match the data. Print `ctx`; don't remove the scope |
| The model only knows some of the rows on the card | It reads the first `previewLimit` rows, 5 by default. Raise it in `createTalvyRuntime` |
| Rows without data: `{ id, _seen: true }` | `optimization.deduplicate` is on and the row was sent before in the same session. Turn it off for MCP |
| Children missing from an expanded record | The list is longer than `maxItemsPerParent`, 10 by default |
| `sum_` or `avg_` is `null` with Prisma | The field is a `Decimal`. Use the client in [databases.md](databases.md#prisma) |
| Rows from other tenants | `scope` is missing or returns `undefined`, on the entity or on a relation |

## Actions and approvals

| Symptom | Cause and fix |
| --- | --- |
| `UNKNOWN_REF` right after a select | `sessionId` changes between requests. Make it stable |
| `STALE_REF` | The ref is older than 15 minutes, or a write changed that entity. Agents recover by selecting again, so no fix is needed |
| `NOT_FOUND: Record ...` | The id doesn't exist or belongs to someone else. This is the scope working |
| `NOT_FOUND: Confirmation ...` | Someone approves with a different tenant, user or `sessionId` than the one that staged it. For MCP, use the approval page in [mcp-webmcp.md](mcp-webmcp.md#approving-actions-staged-over-mcp) |
| `CONFIRMATION_INVALID` | The record changed after staging, so the approval no longer matches. Stage it again. If it happens every time, an exposed field changes on each read |
| `CONFIRMATION_EXPIRED` | More than 5 minutes passed. Raise `confirmationTtlMs` in `createTalvyRuntime` |
| `CONFIRMATION_CONSUMED` | A double click or a retry. The action already ran once |
| `Transaction function cannot return a promise` | `better-sqlite3`. Switch to `@libsql/client` |
| `guard_rejected` | Not an error. Show `reason` to the person |

## HTTP, MCP and cards

| Symptom | Cause and fix |
| --- | --- |
| 403 `Cross-origin request rejected` | The page and the API have different origins. Add the exact origin to `allowedOrigins`. In development, check that the proxy keeps the `Host` header |
| 404 `Unknown Talvy route` | The Next.js folder must be named exactly `[...talvy]`. Only `/state` answers to GET |
| 401 from every call | `getContext` returned `null`. MCP clients don't send the browser's cookie and need their own context |
| 406 from the MCP route | The client must accept both `application/json` and `text/event-stream` |
| A filter has no effect over MCP | Its name is wrong, and `@talvy/mcp` 0.1 ignores unknown arguments. Add the check in [mcp-webmcp.md](mcp-webmcp.md#mcp-over-http) |
| No WebMCP tools, or `supported: false`, in a browser that has WebMCP | Talvy 0.3 looks in the wrong place. Pass the adapter in [mcp-webmcp.md](mcp-webmcp.md#webmcp) as `modelContext` |
| `Duplicate tool name` | WebMCP tools were registered twice, because without that adapter `dispose()` removes nothing |
| Cards keep the old rows after an action | The response has no fresh card. Add `afterActionCard` as in [nextjs.md](nextjs.md#rpc-route), or return `{ result, card }` from your own handler |
| After an action, a card shows only the affected rows or has lost its filters | An action replaces the card, including its query. See [nextjs.md](nextjs.md#card-views) |
| An irreversible action from a card seems to do nothing | The custom view doesn't render `card.pendingConfirmation` |
| No cards in the chat | The page renders only the text parts, or the cards are outside `TalvyProvider`. See [nextjs.md](nextjs.md#chat-ui) |
| A card loses its filter, its Confirm button or a finished action while someone types or an answer streams in | `TalvyMessageCards` resets its cards on every render. Replace it with `ToolCards` in [nextjs.md](nextjs.md#chat-ui) |
| The assistant forgets earlier turns | `commitAssistantTurn` isn't called, `sessionId` changes, or the chat passed 20 turns or 12,000 tokens. See [nextjs.md](nextjs.md#chat-route) for the limits |
| The model says it did something it didn't | Show the result of `verifyAiSdkResult`, not the model's text |
| Agent writes appear as made by a person | `createNextTalvyClient` was passed to `registerTalvyWebMcp`. Use `createTalvyClient` |

## Error codes

Every error is a `TalvyError` with `code`, `message`, and sometimes `hint`. Check it with `isTalvyError(error)` and switch on `error.code`, never on the message.

| Code | HTTP | Client code should |
| --- | --- | --- |
| `INVALID_INPUT`, `INVALID_ENTITY` | 400 | Fix the request. Retrying won't help |
| `UNAUTHORIZED` | 401 | Ask the person to sign in |
| `FORBIDDEN` | 403 | Say they don't have permission |
| `NOT_FOUND` | 404 | Say the record doesn't exist, even if it belongs to someone else |
| `UNKNOWN_REF`, `STALE_REF` | 404, 409 | Query again and use the new `ref` or `ids` |
| `CONFIRMATION_INVALID`, `CONFIRMATION_EXPIRED` | 400, 410 | Reload the record and offer the action again |
| `CONFIRMATION_CONSUMED` | 409 | Say the request was already used, and reload to see the result |
| `CONFLICT` | 409 | Show the message. It comes from your own `execute` |
| `INTERNAL_ERROR` | 500 | Show a generic message and check the server |

To report a business error from `execute`, throw `new TalvyError("CONFLICT", "This invoice is already paid")`. The message reaches the model and the card. Any other error becomes a plain 500, and the transaction rolls back either way.
