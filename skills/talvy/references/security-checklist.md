# Security checklist

Run the audit, go through the list with the code open, then run the script at the end. Tell the user about anything you couldn't check.

## Audit

```bash
npx @talvy/cli audit                    # reads the code in the current folder
npx @talvy/cli audit --fail-under 80    # exits with 1 below 80, for CI
npx -p @talvy/cli -p playwright talvy audit --url https://app.example.com
```

It gives a score from 0 to 100 and says what to fix first. It finds exposed credentials, entities on tenant tables without a `scope`, a `scope` that denies every read, API routes that return private columns, and rows and lists that cost too many tokens. A critical finding keeps the score at 49 or less.

- It recognizes private columns by their names, such as `email` or `costCents`. It can't know that `salary` or `diagnosis` is private.
- Read "Worth knowing" in the report. It lists code that the audit couldn't follow, such as a policy from a package.
- 100 points are not a security review. The rest of this page covers what it can't see.

## Fields

- [ ] No entity or relation exposes credentials, tokens, contact details, costs, margins, internal notes, or the scope column.
- [ ] Fields you weren't sure about are left out, and you told the user which ones.
- [ ] `summarize` only shows text the person approving is allowed to see. The model receives it too.

## Scope

- [ ] Every entity on a tenant or user table has a `scope`, and none compares with an optional claim. A condition that is always true, for a role that may read everything, checks the role first.
- [ ] Every relation has its own `scope`, also when the parent has one. The only exception is a child table with no tenant column, as a relation of the record that owns it.
- [ ] Every `where` inside `execute` repeats the tenant condition.
- [ ] The `source` of a `createSourceEntity` passes `scope` to the API in `list`, `query`, `byIds` and `expand`. Talvy can't check that.
- [ ] Entities that only some roles may read have `authorizeRead: (ctx) => ctx.roles.includes("admin")`. Without it, everyone in the tenant can read them.
- [ ] Tables that are public on purpose have a comment that says so.

## Actions

- [ ] Every `authorize` checks a real role or permission. `() => true` is only right when every signed-in user may do it.
- [ ] Anything a person couldn't undo from the UI is `irreversible`, including emails and webhooks.
- [ ] Actions that call another service have `execution: "external"`, a timeout, and throw a `TalvyError` only when nothing happened. `allOrNothing: true` is only on those whose service changes every row or none.
- [ ] `params` have limits: maximum amounts, enums instead of free strings, text lengths.
- [ ] Rules about state ("only open invoices") are in `guard`, which runs again at approval time. `available` alone only hides a button.

## Context and endpoints

- [ ] Tenant, user and roles come from a verified session or token, never from the request body, the query string or a header the client controls.
- [ ] Missing identity returns `null`. There is no fallback tenant or demo user outside development.
- [ ] `sessionId` is stable between requests, and it isn't the raw session token. Talvy stores it in its own tables.
- [ ] `allowedOrigins` holds exact origins the team owns.
- [ ] The token of an agent only opens the MCP route. Try it on the app's own API: a call that changes data has to fail.
- [ ] Nothing gives an agent a way to call `confirmAction`. Approving belongs to a signed-in person's click.
- [ ] The system prompt is static text. Rows can contain instructions planted by other users, so nothing dangerous may depend on the model ignoring them.

## Prove it

Adapt the ids and entity names to the seed data. The script stages and approves an action, so point it at a development database.

```ts
// scripts/check-talvy.mts
import assert from "node:assert/strict";
import { isTalvyError, type TalvyContext, type TalvyErrorCode } from "@talvy/core";
import { talvyRuntime } from "@/talvy/runtime";

const alice: TalvyContext = { tenantId: "org_a", userId: "alice", sessionId: "check", roles: ["admin"] };
const bob: TalvyContext = { ...alice, tenantId: "org_b", userId: "bob" };
const stranger: TalvyContext = { ...alice, tenantId: "nobody", userId: "nobody" };

const select = async (ctx: TalvyContext, entity: string, filters = {}) =>
  (await talvyRuntime.query(ctx, entity, filters, { recordUiEvent: false })).card;

const rejectsWith = (call: Promise<unknown>, code: TalvyErrorCode) =>
  assert.rejects(call, (error) => isTalvyError(error) && error.code === code);

for (const entity of talvyRuntime.entities.keys()) {
  assert.equal((await select(stranger, entity)).count, 0, `${entity} shows rows to an unknown tenant`);
  const card = await select(alice, entity);
  assert.ok(card.count > 0, `${entity} has no rows for alice, so this proves nothing. Seed some.`);
  console.log(entity, card.rows[0]); // Read this. May everyone in the tenant see every field?
}

// Each run archives one product, so pick one that is still active.
const [id] = (await select(alice, "products", { status: "active" })).ids;
assert.ok(id !== undefined, "alice has no active product. Seed some.");
const input = { ids: [id], params: { reason: "Security check" } };

// Another tenant can't touch the row, and staging changes nothing.
await rejectsWith(talvyRuntime.executeAction(bob, "products", "archive", input), "NOT_FOUND");
const staged = await talvyRuntime.executeAction(alice, "products", "archive", input);
assert.ok(staged.status === "awaiting_human_confirmation");
console.log(staged.confirmation.summary); // Would you know what you are approving?

// Only the person who staged it can approve, and only once.
const { confirmationId } = staged.confirmation;
await rejectsWith(talvyRuntime.confirmAction(bob, confirmationId), "NOT_FOUND");
assert.equal((await talvyRuntime.confirmAction(alice, confirmationId)).status, "executed");
await rejectsWith(talvyRuntime.confirmAction(alice, confirmationId), "CONFIRMATION_CONSUMED");

console.log("All checks passed");
process.exit(0);
```

Run it with `npx tsx scripts/check-talvy.mts`. If the app imports `server-only`, use `npx tsx --conditions=react-server scripts/check-talvy.mts`.

The script can't see a relation without a scope. To test one, insert a child row that belongs to `org_b` but points to a product of `org_a`. Neither the eager join nor `talvyRuntime.expand(alice, "products", { ids: [id], relations: ["reviews"] })` may return it.
