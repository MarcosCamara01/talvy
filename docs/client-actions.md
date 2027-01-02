# Client-side actions without a backend

`@talvy/client` lets you expose typed JavaScript actions directly in the browser without a server, database, or discovery endpoint. Agents call those actions through `window.talvy` in automated browsers or through WebMCP (`document.modelContext`) when the browser supports WebMCP.

## Scaffold with the CLI

Generate a starter client-actions module without a backend or database:

```bash
npx @talvy/cli init --client
```

This creates `talvy/actions.ts` with `defineClientAction` and a `startTalvyClientActions()` helper to import from your browser entry point. `--client` cannot be combined with `--framework`, `--static`, `--memory`, `--database`, or `--source`.

## Define typed actions

Call `defineClientAction` from `@talvy/client` with a Zod 4.5+ `z.object(...)` input schema, metadata flags, and an `execute` handler that returns pure JSON.

```ts
import { defineClientAction } from "@talvy/client";
import { z } from "zod";

export const calculateLoan = defineClientAction({
  name: "calculate_loan",
  description: "Compute monthly payment and total interest for a fixed-rate loan",
  readOnly: true,
  inputSchema: z.object({
    principal: z.number().positive(),
    annualRatePct: z.number().min(0).max(100),
    months: z.number().int().min(1).max(600),
  }),
  execute: ({ principal, annualRatePct, months }) => {
    const monthlyRate = annualRatePct / 100 / 12;
    const monthlyPayment =
      monthlyRate === 0
        ? principal / months
        : (principal * monthlyRate) / (1 - (1 + monthlyRate) ** -months);
    const totalPaid = monthlyPayment * months;
    return {
      monthlyPayment: Math.round(monthlyPayment * 100) / 100,
      totalInterest: Math.round((totalPaid - principal) * 100) / 100,
    };
  },
});
```

- **Action names.** `name` must match `^[A-Za-z][A-Za-z0-9_-]{0,127}$`. Talvy rejects reserved object keys (`__proto__`, `constructor`, `prototype`) and built-in tool names (`confirm`, `talvy_query`, `talvy_act`, `talvy_check`).
- **Metadata flags.** Set `readOnly: true` for actions that do not mutate page state, or `destructive: true` for actions that clear or overwrite local state. An action cannot set both `readOnly: true` and `destructive: true`. When `readOnly` is `true`, Talvy sets `destructive` to `false`.
- **Pure JSON output.** `execute` must return a JSON value (`string`, finite `number`, `boolean`, `null`, plain array, or plain object). Return values cannot contain `undefined`, `NaN`, `Infinity`, functions, DOM nodes, `Date`, `Map`, symbol keys, or circular references.

## Register standalone actions

Use `registerClientAction` from `@talvy/client` for a single action, or `registerClientActions` from `@talvy/client` for a list of actions. Neither function needs `/.well-known/talvy.json` or `/talvy/index.json`.

```ts
import { defineClientAction, registerClientActions } from "@talvy/client";
import { z } from "zod";

const clearHistory = defineClientAction({
  name: "clear_history",
  description: "Remove all saved calculations from local state",
  destructive: true,
  inputSchema: z.object({}),
  execute: () => {
    localStorage.removeItem("calc_history");
    return { cleared: true };
  },
});

const controller = new AbortController();

const registration = await registerClientActions(
  {
    name: "Loan Calculator",
    description: "Fixed-rate payment calculator",
    actions: [calculateLoan, clearHistory],
  },
  { signal: controller.signal },
);
```

`registerClientActions` accepts either an array of actions with an optional second options object or a single config object with an `actions` field. Both `registerClientAction` and `registerClientActions` validate every action definition immediately on all browsers so developer mistakes fail fast. Calling `registration.dispose()` or aborting `signal` detaches only that registration's slice and unregisters only its own actions without breaking sibling backend or static slices. The host removes `window.talvy` and restores the DOM only when the last slice disposes.

For isolated action sets or custom Fetch wiring, create a dedicated registry with `createClientActionRegistry` from `@talvy/client` and pass it to `createClientActionsFetch` from `@talvy/client`. `createClientActionsFetch` handles `POST /__talvy_client__/action` in memory and rejects `/query`, `/confirm`, and `/confirmations` with HTTP `403`.

## Compose with static sites and backend runtimes

Client actions compose on one document-scoped host (`window.talvy` and shared WebMCP) alongside both static sites and authenticated or hybrid backends in any registration order and across separate JavaScript bundles.

- **With static sites.** Sites built with `npx @talvy/cli build --static` can expose read-only `pages` queries alongside interactive JavaScript actions. Pass your actions directly to `registerStaticTalvyBrowser` from `@talvy/client`, pass a shared `clientActions` registry, or register them separately with `registerClientAction` or `registerClientActions` (which share the registry returned by `getDefaultClientActionRegistry` from `@talvy/client`). See [Static sites without a backend](static-sites.md) for the static build pipeline.
- **With backend runtimes.** Call `registerTalvyAgentSurface` from `@talvy/client` and `registerClientActions` on the same page. `window.talvy.describe()` merges backend entities and client actions into one manifest, `window.talvy.act()` runs client actions locally while forwarding entity or backend actions to RPC, and each registration's `dispose()` removes only its own slice.

```ts
import { registerStaticTalvyBrowser } from "@talvy/client";

const registration = await registerStaticTalvyBrowser({
  manifestUrl: "/.well-known/talvy.json",
  indexUrl: "/talvy/index.json",
  actions: [calculateLoan, clearHistory],
});
```

## How agents discover and call actions

Talvy exposes registered client actions through two browser channels.

- **Automated browsers (`window.talvy`).** When `navigator.webdriver === true` and WebMCP is absent, Talvy mounts `window.talvy` through `registerTalvyAgentSurface` from `@talvy/client`. Agents read the live manifest with `await window.talvy.describe()` and run an action with `await window.talvy.act({ action: "calculate_loan", params: { principal: 250000, annualRatePct: 6.5, months: 360 } })`. Successful calls return `{ result: { status: "executed", done: true, receiptId, entity: "$app", action, ids: [], data } }`.
- **WebMCP (`document.modelContext`).** When a browser exposes `document.modelContext` or the legacy `navigator.modelContext`, Talvy registers one WebMCP tool per client action under its action name, using its strict JSON Schema and per-tool `annotations: { readOnlyHint, destructiveHint }`. On a combined static site, Talvy registers `talvy_query` for `pages` alongside the per-action tools.

## Zero impact on standard human browsers

In a standard human browser where `navigator.webdriver !== true` and no WebMCP host exists, `registerClientAction`, `registerClientActions`, and `registerStaticTalvyBrowser` return `{ kind: "inactive", reason: "not-webdriver" }`. Talvy attaches no global API, fetches no static manifests, and makes zero DOM changes.

Append `?talvy_ui=human` to the page URL to force `{ kind: "inactive", reason: "human-override" }` even inside automated or WebMCP browsers.

## Security boundaries

- **Explicit action allowlist.** Only actions created with `defineClientAction` and registered in the active registry can execute. Unknown action names fail with `TalvyError` code `NOT_FOUND`. Duplicate names in the same registry fail with `CONFLICT`.
- **Recursive strict Zod validation and prototype pollution rejection.** Talvy recursively applies strict object parsing across nested objects, arrays, unions, tuples, records, intersections, and wrapper schemas. Unknown keys, non-plain prototypes, symbol keys, and reserved keys (`__proto__`, `constructor`, `prototype`) fail with `INVALID_INPUT` before `execute` runs.
- **Pure JSON output verification and deep cloning.** Outputs containing non-JSON values or circular references fail with `INTERNAL_ERROR`. Talvy deep-clones valid outputs so callers cannot mutate page state through returned references.
- **Structured errors without stack leaks.** Expected `TalvyError` instances below HTTP 500 return their public `code`, `message`, and optional `hint`. Unexpected errors collapse to a generic `INTERNAL_ERROR` response.
- **No approval bypass.** Client actions reject entity target fields (`ids`, `ref`, `where`, `expect`) and never expose `confirm` or `talvy_check`. Requests to `/confirm` and `/confirmations` return HTTP `403 FORBIDDEN`. Use server-side irreversible actions in `@talvy/core` for writes that require human approval.

## Audit client actions

Run `talvy audit` on a client-action project without needing a database or `package.json`:

```bash
npx @talvy/cli audit --dir examples/static-calculator --fail-under 100
```

The audit checks that destructive actions set `destructive: true`, client code contains no hardcoded secrets, every action declares a name, description, and concrete `z.object(...)` `inputSchema`, and every defined action is registered through `registerClientAction`, `registerClientActions`, or `registerStaticTalvyBrowser`.

## Runnable example

Run the bundled calculator demo in `examples/static-calculator`:

```bash
node examples/static-calculator/serve.mjs
```
