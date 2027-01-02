# Client-side actions

Use client-side actions when a browser app needs to expose typed JavaScript functions, local state mutations, or calculators to browser agents without a backend or database.

## Exports from `@talvy/client`

- `defineClientAction(config)` validates and freezes a client action definition (`name`, `description`, `inputSchema`, `readOnly`, `destructive`, `execute`).
- `registerClientAction(action, options)` and `registerClientActions(actionsOrConfig, options)` mount actions on WebMCP or `window.talvy` without `/.well-known/talvy.json` or `/talvy/index.json`.
- `createClientActionRegistry(initialActions)` and `getDefaultClientActionRegistry()` manage registries of client actions.
- `createClientActionsFetch(options)` executes `POST /__talvy_client__/action` in memory and rejects `/query`, `/confirm`, and `/confirmations` with HTTP `403`.
- `registerStaticTalvyBrowser({ actions, ...options })` combines static `pages` queries with client actions in one manifest and runtime.

## Standalone registration

```ts
import { defineClientAction, registerClientActions } from "@talvy/client";
import { z } from "zod";

const convertTemp = defineClientAction({
  name: "convert_temp",
  description: "Convert Celsius to Fahrenheit",
  readOnly: true,
  inputSchema: z.object({ celsius: z.number() }),
  execute: ({ celsius }) => ({ fahrenheit: (celsius * 9) / 5 + 32 }),
});

const controller = new AbortController();
const reg = await registerClientActions([convertTemp], {
  name: "Unit Converter",
  signal: controller.signal,
});
```

- `name` must match `^[A-Za-z][A-Za-z0-9_-]{0,127}$` and cannot be a reserved key or `confirm`, `talvy_query`, `talvy_act`, or `talvy_check`.
- `readOnly: true` and `destructive: true` are mutually exclusive.
- `execute` must return pure JSON (`string`, finite `number`, `boolean`, `null`, plain array, or plain object without `undefined`, symbols, or cycles).
- Call `reg.dispose()`, call `reg.registration.dispose()` on an active handle, or abort `signal` to tear down only that registration's client-action slice without disturbing sibling backend or static slices on `window.talvy`. The shared host cleans up only when no slices remain.

## Combined static and backend composition

Pass `actions` (or a `clientActions` registry) to `registerStaticTalvyBrowser` from `@talvy/client`. Independent `registerClientAction`, `registerStaticTalvyBrowser`, and `registerTalvyAgentSurface` calls compose through one document-scoped host on `window.talvy` and one shared WebMCP registration regardless of call order or separate JS bundles. Use `npx @talvy/cli init --client` to scaffold a starter client-actions file, and `npx @talvy/cli audit --dir <path>` to check client-action safety statically.

```ts
import { registerStaticTalvyBrowser } from "@talvy/client";

await registerStaticTalvyBrowser({
  manifestUrl: "/.well-known/talvy.json",
  indexUrl: "/talvy/index.json",
  actions: [convertTemp],
});
```

## Agent channels and human browsers

- **WebMCP (`document.modelContext`).** Each client action registers as a separate WebMCP tool under its action name with its strict JSON Schema and `annotations: { readOnlyHint, destructiveHint }`. Combined static sites register `talvy_query` alongside those per-action tools.
- **Automated browsers (`window.talvy`).** When `navigator.webdriver === true` and WebMCP is absent, Talvy mounts `window.talvy`. Agents inspect actions with `await window.talvy.describe()` and call them with `await window.talvy.act({ action: "convert_temp", params: { celsius: 20 } })`.
- **Standard human browsers.** When `navigator.webdriver !== true` and WebMCP is absent, registration returns `{ kind: "inactive", reason: "not-webdriver" }` with zero DOM changes and zero network requests. `?talvy_ui=human` forces `{ kind: "inactive", reason: "human-override" }`.

## Security boundaries

- Talvy validates action definitions eagerly on all browsers. Unknown action names fail with `NOT_FOUND`, and duplicate names in the same registry fail with `CONFLICT`.
- Talvy recursively makes nested Zod object schemas strict and rejects non-plain objects, symbol keys, and `__proto__`, `constructor`, or `prototype` keys with `INVALID_INPUT`.
- Talvy verifies every output as pure JSON and deep-clones it before returning it. Invalid output fails with `INTERNAL_ERROR`.
- Unexpected exceptions in `execute` collapse to a generic `INTERNAL_ERROR` envelope. Expected `TalvyError` instances below HTTP 500 preserve their code and hint.
- Entity targets (`ids`, `ref`, `where`, `expect`) fail with `INVALID_INPUT`, and `/confirm` or `/confirmations` return `403 FORBIDDEN`. Never use client actions for writes that need server-bound human approval. Define irreversible actions in `@talvy/core` instead.
