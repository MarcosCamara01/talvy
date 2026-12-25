# Zod 3, Zod 4 and Standard Schema

Talvy needs Zod 4.5 or later in the app. This page lists what fails with Zod 3, compares three ways to change that, and has the checklist for the one worth building.

**Recommendation.** Stay on Zod 4.5 for v0.6. If Zod 3 or non-Zod users turn up in numbers, build option A, which takes field schemas through Standard Schema. Don't build option B.

The counts are from commit `541471f`, taken from the syntax tree of `packages/*/src`. The behavior was tested with Zod 3.25.76, 4.0.0, 4.2.1, 4.3.6, 4.4.3, 4.5.0 and 4.6.7.

## What breaks today in a Zod 3 project

| Step | Result |
| --- | --- |
| `npm install @talvy/core` next to `zod@3.25.76` | Stops with `ERESOLVE`, because the peer range is `^4.5.0` |
| The same with `--legacy-peer-deps`, or with pnpm, which only warns | Installs. The first import throws `TypeError: ...exactOptional is not a function` |
| `drizzleEntity` with a `z.object` from Zod 3, while Talvy has its own Zod 4 | `INVALID_ENTITY: Entity "a" schema must be a ZodObject`, from an `instanceof` check |
| `import { z } from "zod/v4"` on 3.25.76 | Also fails. That path holds an early Zod 4 without `exactOptional`, which arrived in 4.3 |
| `@talvy/cli` | Works. It has its own Zod and never sees a schema of the app |

Zod 4.3 and 4.4 have every method that Talvy calls and still give wrong answers. There, `z.coerce.number().exactOptional()` turns an absent key into `NaN`, so a query without filters fails. 4.5.0 fixed it, and that is why the range starts there.

### What a Zod 3 app can do now

Install Zod 4 and keep the old code on the old API. Zod 4 still ships Zod 3 under `zod/v3`.

```bash
npm install zod@^4.5.0
```

```ts
import { z as z3 } from "zod/v3"; // the forms and parsers you already have
import { z } from "zod"; // the schemas you give to Talvy
```

So the migration is one search and replace, from `"zod"` to `"zod/v3"`. It stops working when another dependency has a peer range of `zod@^3`, because npm then reports the conflict from the other side. The MCP SDK (`^3.25 || ^4.0`) and the AI SDK (`^3.25.76 || ^4.1.8`) accept both.

If `tsc` runs out of memory after that, a dependency still has its own Zod 3, and TypeScript compares both. `npm ls zod` names it. Upgrade that dependency to a version for Zod 4.

## Where the code depends on Zod 4

24 source files import Zod. 10 of them use something that Zod 3.25.76 doesn't have.

| File | Lines | `.exactOptional()` | Other Zod 4 API |
| --- | ---: | ---: | --- |
| `core/src/tools.ts` | 446 | 31 | 8 `z.looseObject`, 2 `z.toJSONSchema` |
| `core/src/runtime.ts` | 2,271 | 22 | |
| `client/src/protocol.ts` | 137 | 17 | |
| `core/src/types.ts` | 254 | 11 | |
| `core/src/store.ts` | 314 | 7 | |
| `core/src/discovery-schema.ts` | 51 | 6 | |
| `client/src/webmcp.ts` | 519 | 6 | |
| `core/src/entity.ts` | 2,182 | 5 | 9 `z.core.$ZodType`, 1 `z.toJSONSchema`, 1 `error` option, `.unwrap()` on `ZodDefault` and `ZodCatch` |
| `core/src/discovery.ts` | 125 | 0 | 1 `z.toJSONSchema` |
| `core/src/arguments.ts` | 18 | 0 | 1 `error` option |
| Total | | 105 | 25 |

```bash
grep -rn "\.exactOptional()" packages/*/src | wc -l   # 105 at 541471f
```

`z.strictObject` appears 46 times and isn't in the table, because Zod 3 has it too. Only its `error` option is new, and two calls use it to list the valid argument names for the agent.

With the import of `zod` pointed at 3.25.76, `tsc` reports 115 errors in `core`, 43 in `client`, 2 each in `next` and `ai-sdk`, and 1 in `mcp`. `drizzle`, `prisma` and `react` have none. Those three only pass on types that `core` defines.

The table mixes two different problems.

- **Schemas that Talvy writes for itself**, which means wire messages, session rows, tool arguments and the manifest. They could use any Zod, because the app never touches them.
- **Schemas that the app hands over.** There are three, which are the entity `schema`, the `schema` of a `computed` field and the `params` of an action. `entity.ts` takes them apart. It reads `.shape`, unwraps optional and nullable fields, asks `z.toJSONSchema` whether a field is a string or a number, and builds smaller objects for projections. Of the 105 `.exactOptional()` calls, only `entity.ts:1291` and `tools.ts:425` wrap something built from a schema of the app.

Only the second problem needs a design.

## Three options

| | A. Standard Schema | B. Zod 3 and 4 adapters | C. Stay on Zod 4.5 |
| --- | --- | --- | --- |
| Who gains | Zod 3, ArkType and Valibot users | Zod 3 users | Nobody new |
| Changes for current users | None if `z.object` stays accepted | None | None |
| Source files to change | 8, and 1 new | 12, and 1 new. Every test runs twice from then on | 0 |
| Zod copies in a Zod 3 app | 2, with types that never meet | 1 | Not supported |
| Main risk | Inferred row and param types get a new source | Zod 3 lacks behavior that Talvy relies on | Lost installs |

### A. Standard Schema for what the app hands over

Talvy keeps Zod 4 for its own schemas, as a normal dependency instead of a peer. The app's schemas come in through [Standard Schema](https://standardschema.dev), whose `~standard.validate` exists in Zod 3.24 and later, ArkType and Valibot.

`validate` answers whether a value is right. Talvy also has to know the type of each field before any value exists, to choose the filter operators and write the tool description. The JSON Schema extension of the standard gives that. Support differs.

| Library | `validate` | `jsonSchema` |
| --- | --- | --- |
| Zod 4.2 and later | Yes | Yes |
| ArkType | Yes | Yes |
| Valibot | Yes | Through `toStandardJsonSchema` from `@valibot/to-json-schema` |
| Zod 3.25 | Yes | No |

So Zod 3 needs one extra function of its own, which reads `_def.typeName` for string, number, boolean, enum, literal, nullable and optional. Entities only expose scalars, so it stays small. Anything else keeps failing with `INVALID_ENTITY`.

Three design points decide whether this works.

1. **Validate by field, not by object.** Talvy never selects private columns, so a validator for the whole row would reject every row. The entity has to accept a record of field schemas. For Zod 3 and 4, `.shape` already is one. ArkType and Valibot users write `schema: { id: type("number"), name: type("string") }`.
2. **Reject promises.** `validate` may return one, and Talvy parses rows synchronously. Throw `INVALID_ENTITY` with the field name.
3. **Keep Zod out of the public types.** `z.ZodObject<TShape>` in `EntityConfig` is what made `tsc` use over 4 GB when the app had a second Zod. `StandardSchemaV1.InferOutput` has to replace `z.infer` at that boundary, or the second copy brings the problem back.

The cost is in `entity.ts`. It has 14 of the 23 `z.ZodObject` types and all of the code that takes schemas apart. The adapters change only in their type parameters, with 20 uses of `z.ZodRawShape` in Drizzle and 5 in Prisma.

### B. Adapters for both versions of Zod

Every Zod call goes through a small module with one implementation for each version. The app's Zod does all the work, so there is a single copy.

It looks cheaper than A and isn't.

- 105 `.exactOptional()` calls need a replacement for Zod 3. `.optional()` is not one, because it accepts `{ ref: undefined }` and `exactOptionalPropertyTypes` rejects the inferred type.
- Zod 3 has no `toJSONSchema`. That means `zod-to-json-schema` as a new dependency, with different output for the tool definitions that the benchmarks measured.
- TypeScript can't pick the types of the installed version, so the public types become a union of `z3.ZodObject` and `z4.ZodObject`. That is the comparison that ran out of memory.
- Every test has to run twice, forever, for a version that Zod itself moved to a subpath.

It also leaves ArkType and Valibot users where they are.

### C. Stay on Zod 4.5

This costs nothing, and `zod/v3` gives most Zod 3 apps a way in. The loss is people who see `ERESOLVE` and leave before they find that out. The README and both quickstarts now say it where the install command is.

## Checklist for option A

Each step leaves the test suite green and can ship alone.

### 1. Cut the boundary

- [ ] `core/src/field-schema.ts`, new. A `FieldSchema` type with `kind`, `enumValues`, `isNullable`, `isOptional` and a synchronous `parse`, and `readFieldSchema(schema, path)`, which builds one from a Zod 4 schema.
- [ ] `core/src/entity.ts`. Move `unwrapSchema` and `inferFieldInfo` there. Replace the 9 `z.core.$ZodType` with `FieldSchema`.
- [ ] `core/src/entity.ts`. Parse exposed rows, projected rows and expanded relations field by field, in place of the `z.object(...)` calls built at runtime. Keep the error text of `rejectedRowError`, which tests compare.
- [ ] `core/src/entity.ts`. Build the filter schema from `kind` and `enumValues`, not from the app's own field schema.

### 2. Accept other schemas

- [ ] `core/src/field-schema.ts`. Read `~standard.jsonSchema` when it exists, and `_def.typeName` when `vendor` is `zod` and it doesn't. Reject promises.
- [ ] `core/src/entity.ts`. Take `schema` as an object with `.shape` or as a record of fields. The same goes for the item schemas of relations.
- [ ] `core/src/entity.ts`. Take `params` and `computed.schema` as standard schemas. `defineAction` calls `z.strictObject(def.params)` today, so unknown keys need their own check.
- [ ] `core/src/tools.ts` and `core/src/discovery.ts`. Build the JSON Schema of an action from its fields. Compare the output with today's for `examples/next-store`, byte for byte, because the benchmarks depend on it.

### 3. Change the public types

- [ ] `core/src/entity.ts`. Replace `z.ZodObject<TShape>` and `z.infer` with types built on `StandardSchemaV1.InferOutput`. Copy the interface into the package, as the standard allows, to avoid a dependency.
- [ ] `drizzle/src/adapter.ts`, 20 `z.ZodRawShape` and 4 `z.ZodObject`. `prisma/src/adapter.ts`, 5 and 1. Types only.
- [ ] `mcp/src/server.ts` and `ai-sdk/src/tools.ts`. They pass `descriptor.inputSchema`, a Zod object, to each SDK. Check it with an app that has Zod 3, where the SDK and Talvy hold different copies.
- [ ] Measure `tsc` with Zod 3.25.76 and 4.1.8 in the app. Stop if it needs more than 500 MB. One copy needs 271 MB today.

### 4. Move Zod from peer to dependency

- [ ] `packages/*/package.json`. `zod` becomes a dependency of `core`, `client`, `drizzle`, `prisma` and `next`, the packages that import it. `react`, `mcp`, `ai-sdk` and `talvy` drop it.
- [ ] `cli/test/publish.test.ts`. Replace the test that requires the peer.
- [ ] `scripts/verify-pack.mjs`. Add consumers with Zod 3.25.76, ArkType and Valibot.
- [ ] `cli/src/generate.ts`. `talvy init` writes `z.guid()` for UUID columns, which Zod 3 doesn't have. Write `z.string()` there when the app has Zod 3.
- [ ] README and quickstarts. Say which libraries work, and that Valibot needs `@valibot/to-json-schema`.
