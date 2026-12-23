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
| `ERR_REQUIRE_ESM` from `drizzle-kit` | The schema file imports `@talvy/drizzle`, and Node is older than 22.12. Update Node |
| `Cannot find module 'next/server'` | `@talvy/next` runs outside Next.js. Use the handler in [web-components.md](web-components.md) |

## When reading

| Symptom | Cause and fix |
| --- | --- |
| 500, and the script says a `talvy_*` table doesn't exist | The session tables are missing, or `drizzle-kit push` dropped them. See [databases.md](databases.md#session-tables) |
| `Row failed exposed schema validation` | The Zod type isn't what the driver returns. Usually a timestamp, a decimal, or a null in a field that isn't `.nullable()` |
| `Invalid query filter` | A filter that isn't in `filters`, a `limit` above `maxRows`, or an `offset` above 10,000. The `hint` names the ones that exist |
| `FORBIDDEN: Row-level scope for ... returned undefined` | The `scope` has no condition for this caller. `hint` says what to return for a role that may read every row. A starter file from `talvy init` has such a `scope` on purpose, until you write the real one |
| Only the first 20 rows | That is one page. Raise `limit`, or pass `offset` while `hasMore` is true |
| 500 on a `contains` filter | `contains` on an enum, uuid or timestamp column. List `filters` without it |
| No rows | The tenant in the context doesn't match the data. Print `ctx`; don't remove the scope |
| The model only knows some of the rows on the card | It reads the first `previewLimit` rows, 5 by default. Raise it in `createTalvyRuntime` |
| Rows without data: `{ id, _seen: true }` | `optimization.deduplicate` is on and the row was sent before in the same session. Turn it off for MCP |
| Children missing from an expanded record | The list is longer than `maxItemsPerParent`, 10 by default |
| Rows from other tenants | `scope` is missing on the entity or on a relation. `npx @talvy/cli audit` lists them |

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
| 404 `Unknown Talvy route` | The Next.js folder must be named exactly `[...talvy]`. Only `/state` and `/ui-state` answer to `GET`. A handler of your own needs `/ui-state` too, see [web-components.md](web-components.md#rpc-handler-for-any-server) |
| 401 from every call | `getContext` returned `null`. MCP clients don't send the browser's cookie and need their own context |
| 406 from the MCP route | The client must accept both `application/json` and `text/event-stream` |
| `supported: false` from `registerTalvyWebMcp` | The browser has no `document.modelContext`. Start it with `--enable-features=WebMCP`, or check the origin trial token. See [mcp-webmcp.md](mcp-webmcp.md#webmcp) |
| `Duplicate tool name`, and the page has no WebMCP tools | An effect registered again before the first registration ended. Pass `signal` and abort it in the cleanup, as in [mcp-webmcp.md](mcp-webmcp.md#webmcp) |
| Cards keep the old rows after an action | The response has no fresh card. Add `afterActionCard` as in [nextjs.md](nextjs.md#rpc-route), or return `{ result, card }` from your own handler |
| After an action, a card shows only the affected rows or has lost its filters | An action replaces the card, including its query. See [nextjs.md](nextjs.md#card-views) |
| An irreversible action from a card seems to do nothing | The custom view doesn't render `card.pendingConfirmation` |
| No cards in the chat | The page renders only the text parts, or the cards are outside `TalvyProvider`. See [nextjs.md](nextjs.md#chat-ui) |
| An action button is missing or disabled, or the model says an action doesn't apply | The row's `_actions` leaves it out, because `available` returned false or threw, or `authorize` refused. Call both with that row in a script |
| "These" means nothing to the assistant | The message left before the selection was stored. Await `client.flushUiState()` first, and explain the key in the system prompt. See [nextjs.md](nextjs.md#selections-the-agent-can-see) |
| The assistant forgets earlier turns | `commitAssistantTurn` isn't called, `sessionId` changes, or the chat passed 20 turns or 12,000 tokens. See [nextjs.md](nextjs.md#chat-route) for the limits |
| The model says it did something it didn't | Show the result of `verifyAiSdkResult`, not the model's text |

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
