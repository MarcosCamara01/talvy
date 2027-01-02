import { z } from "zod";
import { strictArguments } from "./arguments.js";
import type { CompiledEntity, EntityAccess, FieldMetadata } from "./entity.js";
import {
  parseJsonString,
  normalizeNumberInput,
  normalizeOrderByInput,
  normalizeStringArrayInput,
  optionalNormalized,
} from "./normalize-input.js";
import { MAX_QUERY_OFFSET } from "./pagination.js";
import { isPlainObject } from "./plain-object.js";
import { reportsRowActions } from "./row-actions.js";
import {
  ROW_ACTIONS_KEY,
  STANDALONE_ENTITY,
  requestIdsSchema,
  requestNamesSchema,
  type ActionRisk,
  type TalvyContext,
} from "./types.js";

export type TalvyToolMode = "compact" | "entity";

export type TalvyToolKind = "query" | "act" | "describe" | "select";

export const DEFAULT_DESCRIBE_THRESHOLD = 12;
export const MAX_BATCH_QUERIES = 10;
export const MAX_GROUP_BY_FIELDS = 5;
const MAX_INLINE_ENUM_VALUES = 12;
const QUERY_OPERATOR_CLARIFICATION =
  "Operators vary by field. Prefer eq/in for IDs and enums. Match in values to field types.";

export interface TalvyToolDescriptor {
  readonly name: string;
  readonly entity: string;
  readonly kind: TalvyToolKind;
  readonly description: string;
  readonly inputSchema: z.ZodObject<z.ZodRawShape>;
  readonly jsonSchema: Record<string, unknown>;
}

export interface BuildToolDescriptorOptions {
  readonly allowedEntities?: ReadonlySet<string>;
  readonly publicOnly?: boolean;
}

export interface StandaloneActionSummary {
  readonly name: string;
  readonly access?: EntityAccess;
  readonly risk: ActionRisk;
  readonly description?: string;
  readonly paramSchema: z.ZodObject<z.ZodRawShape>;
}

export interface BuildCompactToolDescriptorOptions {
  readonly describeThreshold?: number;
  readonly standaloneActions?: readonly StandaloneActionSummary[];
  readonly allowedEntities?: ReadonlySet<string>;
  readonly publicOnly?: boolean;
}

function isRelationVisibleInTools<
  TRow extends Readonly<Record<string, unknown>>,
  TCtx extends TalvyContext,
  TTx,
>(
  entity: CompiledEntity<TRow, TCtx, TTx>,
  relName: string,
  allowedEntities?: ReadonlySet<string>,
  publicOnly = false,
): boolean {
  const meta = entity.relationMeta[relName];
  if (meta === undefined) {
    return false;
  }
  if (
    publicOnly &&
    (meta.access !== "public" ||
      (meta.manyToMany === true &&
        (meta.targetAccess !== "public" || meta.targetAuthorizeRead !== undefined)))
  ) {
    return false;
  }
  if (meta.manyToMany !== true || allowedEntities === undefined) {
    return true;
  }
  return meta.targetEntity !== undefined && allowedEntities.has(meta.targetEntity);
}

function getVisibleLazyRelationNames<
  TRow extends Readonly<Record<string, unknown>>,
  TCtx extends TalvyContext,
  TTx,
>(
  entity: CompiledEntity<TRow, TCtx, TTx>,
  allowedEntities?: ReadonlySet<string>,
  publicOnly = false,
): readonly string[] {
  return entity.lazyRelationNames.filter((relName) =>
    isRelationVisibleInTools(entity, relName, allowedEntities, publicOnly),
  );
}

function getVisibleActionNames<
  TRow extends Readonly<Record<string, unknown>>,
  TCtx extends TalvyContext,
  TTx,
>(entity: CompiledEntity<TRow, TCtx, TTx>, publicOnly = false): readonly string[] {
  if (!publicOnly) {
    return entity.actionNames;
  }
  return entity.actionNames.filter((name) => entity.actions[name]?.access === "public");
}

function toCleanJsonSchema(schema: z.ZodObject<z.ZodRawShape>): Record<string, unknown> {
  return z.toJSONSchema(schema);
}

function formatEnumSuffix(values: readonly (string | number | boolean)[] | undefined): string {
  if (values === undefined || values.length === 0) {
    return "";
  }
  const shown = values.slice(0, MAX_INLINE_ENUM_VALUES).map(String);
  const extra = values.length > MAX_INLINE_ENUM_VALUES ? `|+${values.length - MAX_INLINE_ENUM_VALUES}` : "";
  return `[${shown.join("|")}${extra}]`;
}

function formatSingleFieldDsl(field: FieldMetadata, filterable: readonly string[]): string {
  const enumSuffix = formatEnumSuffix(field.enumValues);
  const roSuffix = filterable.includes(field.path) ? "" : "(output only)";
  return `${field.column}${enumSuffix}${roSuffix}`;
}

function formatEntityFieldsDsl<
  TRow extends Readonly<Record<string, unknown>>,
  TCtx extends TalvyContext,
  TTx,
>(entity: CompiledEntity<TRow, TCtx, TTx>, publicOnly = false): string {
  const render = (field: FieldMetadata) => formatSingleFieldDsl(field, entity.filterablePaths);
  const parts: string[] = [];
  const relationGroups = new Map<string, FieldMetadata[]>();
  const relationOrder: string[] = [];

  for (const field of entity.fieldList) {
    if (field.relationName === null) {
      parts.push(render(field));
    } else {
      let group = relationGroups.get(field.relationName);
      if (group === undefined) {
        group = [];
        relationGroups.set(field.relationName, group);
        relationOrder.push(field.relationName);
      }
      group.push(field);
    }
  }

  for (const relName of relationOrder) {
    const relMeta = entity.relationMeta[relName];
    if (relMeta?.lazy === true) {
      continue;
    }
    if (publicOnly && relMeta?.access !== "public") {
      continue;
    }
    const group = relationGroups.get(relName) ?? [];
    if (group.length === 1 && group[0] !== undefined) {
      parts.push(`${relName}.${render(group[0])}`);
    } else if (group.length > 1) {
      parts.push(`${relName}.{${group.map(render).join(",")}}`);
    }
  }

  return parts.join(",");
}

function formatLazyRelationsDsl<
  TRow extends Readonly<Record<string, unknown>>,
  TCtx extends TalvyContext,
  TTx,
>(
  entity: CompiledEntity<TRow, TCtx, TTx>,
  includeFields = false,
  allowedEntities?: ReadonlySet<string>,
  publicOnly = false,
): string {
  const visibleLazy = getVisibleLazyRelationNames(entity, allowedEntities, publicOnly);
  if (visibleLazy.length === 0) {
    return "";
  }
  const relParts = visibleLazy.map((relName) => {
    const meta = entity.relationMeta[relName];
    if (meta?.manyToMany) {
      const fields = meta.expose.map((field) =>
        entity.filterablePaths.includes(relName + "." + field) ? field : field + "(output only)");
      return `${relName}[]{${fields.join(",")}}`;
    }
    if (!includeFields || meta === undefined) {
      return relName;
    }
    return `${relName}{${meta.expose.join(",")}}`;
  });
  return `; include: ${relParts.join(", ")}`;
}

function formatCompactParamType(rawSchema: unknown): string {
  if (!isPlainObject(rawSchema)) {
    return "any";
  }
  if (Array.isArray(rawSchema["enum"]) && rawSchema["enum"].length > 0) {
    return rawSchema["enum"].slice(0, 6).map(String).join("|");
  }
  const type = typeof rawSchema["type"] === "string" ? rawSchema["type"] : "any";
  const shortType =
    type === "integer" ? "int" : type === "number" ? "num" : type === "string" ? "str" : type === "boolean" ? "bool" : type;
  const min = typeof rawSchema["minimum"] === "number" ? rawSchema["minimum"] : undefined;
  const max = typeof rawSchema["maximum"] === "number" ? rawSchema["maximum"] : undefined;
  if (min !== undefined && max !== undefined) {
    return `${shortType} ${min}..${max}`;
  }
  if (min !== undefined) {
    return `${shortType}>=${min}`;
  }
  if (max !== undefined) {
    return `${shortType}<=${max}`;
  }
  return shortType;
}

function formatActionSignature(
  name: string,
  risk: "reversible" | "irreversible",
  paramSchema: z.ZodObject<z.ZodRawShape>,
  includeParams: boolean,
): string {
  const riskTag = risk === "irreversible" ? "[confirm]" : "";
  if (!includeParams) {
    return `${name}${riskTag}`;
  }
  const json = z.toJSONSchema(paramSchema, { io: "input", unrepresentable: "any" });
  const props = isPlainObject(json["properties"]) ? json["properties"] : {};
  const required = new Set(
    Array.isArray(json["required"])
      ? json["required"].filter((v): v is string => typeof v === "string")
      : [],
  );
  const keys = Object.keys(props);
  if (keys.length === 0) {
    return `${name}${riskTag}`;
  }
  const params = keys.map((key) => {
    const opt = required.has(key) ? "" : "?";
    return `${key}${opt}:${formatCompactParamType(props[key])}`;
  });
  return `${name}(${params.join(",")})${riskTag}`;
}

/** Formats one entity's complete terse single-line DSL specification (description, fields, enums, lazy relations). */
export function formatEntityCatalogLine<
  TRow extends Readonly<Record<string, unknown>>,
  TCtx extends TalvyContext,
  TTx,
>(
  entity: CompiledEntity<TRow, TCtx, TTx>,
  allowedEntities?: ReadonlySet<string>,
  publicOnly = false,
): string {
  const fieldsDsl = formatEntityFieldsDsl(entity, publicOnly);
  const lazyDsl = formatLazyRelationsDsl(entity, false, allowedEntities, publicOnly);
  const desc = entity.description?.trim();
  const descPart = desc !== undefined && desc.length > 0 ? ` ${desc} |` : "";
  return `- ${entity.name}(max:${entity.maxRows}):${descPart} ${fieldsDsl}${lazyDsl}`;
}

/** Formats one entity's brief summary line used when `entities.length > describeThreshold`. */
export function formatEntitySummaryLine<
  TRow extends Readonly<Record<string, unknown>>,
  TCtx extends TalvyContext,
  TTx,
>(
  entity: CompiledEntity<TRow, TCtx, TTx>,
  allowedEntities?: ReadonlySet<string>,
  publicOnly = false,
): string {
  const desc = entity.description ?? entity.expose.slice(0, 4).join(",");
  const visibleLazy = getVisibleLazyRelationNames(entity, allowedEntities, publicOnly);
  const lazy = visibleLazy.length > 0 ? ` [lazy:${visibleLazy.join(",")}]` : "";
  const visibleActions = getVisibleActionNames(entity, publicOnly);
  const acts = visibleActions.length > 0 ? ` [act:${visibleActions.join(",")}]` : "";
  return `- ${entity.name}: ${desc}${lazy}${acts}`;
}

/** Formats one entity's action catalog line, including action descriptions when declared. */
export function formatEntityActionLine<
  TRow extends Readonly<Record<string, unknown>>,
  TCtx extends TalvyContext,
  TTx,
>(entity: CompiledEntity<TRow, TCtx, TTx>, includeParams = true, publicOnly = false): string {
  const actions: string[] = [];
  let hasDescriptions = false;
  for (const actionName of getVisibleActionNames(entity, publicOnly)) {
    const action = entity.actions[actionName];
    if (action === undefined) {
      continue;
    }
    const sig = formatActionSignature(actionName, action.risk, action.paramSchema, includeParams);
    const desc = action.description?.trim();
    if (desc !== undefined && desc.length > 0) {
      hasDescriptions = true;
      actions.push(`${sig}: ${desc}`);
    } else {
      actions.push(sig);
    }
  }
  return `- ${entity.name}: ${actions.join(hasDescriptions ? "; " : ", ")}`;
}

/** Builds a detailed on-demand description block returned by `talvy_describe`. */
export function formatEntityDescribeDetail<
  TRow extends Readonly<Record<string, unknown>>,
  TCtx extends TalvyContext,
  TTx,
>(
  entity: CompiledEntity<TRow, TCtx, TTx>,
  allowedEntities?: ReadonlySet<string>,
  publicOnly = false,
): Record<string, unknown> {
  const fieldsDsl = formatEntityFieldsDsl(entity, publicOnly);
  const lazyDsl = formatLazyRelationsDsl(entity, true, allowedEntities, publicOnly);
  const line = `- ${entity.name}(max:${entity.maxRows}): ${fieldsDsl}${lazyDsl}`;
  const visibleActions = getVisibleActionNames(entity, publicOnly);
  const actions = visibleActions.length > 0 ? formatEntityActionLine(entity, true, publicOnly) : undefined;
  return {
    entity: entity.name,
    ...(entity.description !== undefined ? { description: entity.description } : {}),
    schema: line,
    ...(actions !== undefined ? { actions } : {}),
  };
}

function formatStandaloneActionLines(actions: readonly StandaloneActionSummary[]): string {
  return actions
    .map(({ name, risk, description, paramSchema }) => {
      const signature = formatActionSignature(name, risk, paramSchema, true);
      return `- ${signature}${description !== undefined ? `: ${description}` : ""}`;
    })
    .join("\n");
}

/** Builds the tool for actions that belong to no entity. One `talvy_act` covers them all, however many there are. */
export function buildStandaloneToolDescriptors(
  actions: readonly StandaloneActionSummary[],
): readonly TalvyToolDescriptor[] {
  if (actions.length === 0) {
    return [];
  }
  const inputSchema = strictArguments({
    action: z.enum(toNonEmptyTuple(actions.map(({ name }) => name))),
    params: optionalNormalized(parseJsonString, z.looseObject({})),
  });
  return [
    {
      name: "talvy_act",
      entity: STANDALONE_ENTITY,
      kind: "act",
      description: [
        "Run an action of the app: {action,params:{...}}. Returns {status,data}. [confirm] stages approval.",
        formatStandaloneActionLines(actions),
      ].join("\n"),
      inputSchema,
      jsonSchema: toCleanJsonSchema(inputSchema),
    },
  ];
}

function queryOptions(hasAnyLazy: boolean): z.ZodRawShape {
  const intInput = (v: unknown) => normalizeNumberInput(v, { integer: true });
  const groupBySchema = z.array(z.string().min(1)).min(1).max(MAX_GROUP_BY_FIELDS);

  return {
    where: optionalNormalized(parseJsonString, z.looseObject({})),
    fields: optionalNormalized(normalizeStringArrayInput, requestNamesSchema),
    ...(hasAnyLazy
      ? {
          include: optionalNormalized(
            normalizeStringArrayInput,
            requestNamesSchema.describe(
              "Only names marked include. No nested paths.",
            ),
          ),
          limitPerParent: optionalNormalized(intInput, z.number().int().min(1).max(100)),
          ref: optionalNormalized((v) => v, z.string()),
        }
      : {}),
    orderBy: optionalNormalized(
      normalizeOrderByInput,
      z.string().describe("field:asc, rel.field:desc, count:desc, or aggregate:desc"),
    ),
    limit: optionalNormalized(intInput, z.number().int().min(1)),
    offset: optionalNormalized(intInput, z.number().int().min(0).max(MAX_QUERY_OFFSET)),
    aggregate: optionalNormalized((v) => v, z.string()),
    groupBy: optionalNormalized(
      normalizeStringArrayInput,
      groupBySchema.describe("Group all matches before paging"),
    ),
    batch: optionalNormalized(
      parseJsonString,
      z.array(z.looseObject({})).min(1).max(MAX_BATCH_QUERIES),
    ),
  };
}

function toNonEmptyTuple(values: readonly string[]): [string, ...string[]] {
  const [first, ...rest] = values;
  if (first === undefined) {
    throw new Error("Expected at least one value");
  }
  return [first, ...rest];
}

/**
 * Builds the compact global tool surface (`talvy_query` + `talvy_act`, plus `talvy_describe` when
 * `entities.length > describeThreshold`). Keeps tool definitions small and bounded as entity count grows.
 */
export function buildCompactToolDescriptors<
  TRow extends Readonly<Record<string, unknown>>,
  TCtx extends TalvyContext,
  TTx,
>(
  entities: readonly CompiledEntity<TRow, TCtx, TTx>[],
  options?: BuildCompactToolDescriptorOptions,
): readonly TalvyToolDescriptor[] {
  const publicOnly = options?.publicOnly === true;
  const visibleEntities = publicOnly
    ? entities.filter((e) => e.access === "public" && e.authorizeRead === undefined)
    : entities;
  const rawStandalone = options?.standaloneActions ?? [];
  const standaloneActions = publicOnly
    ? rawStandalone.filter((action) => action.access === "public")
    : rawStandalone;
  if (visibleEntities.length === 0) {
    return buildStandaloneToolDescriptors(standaloneActions);
  }

  const threshold = options?.describeThreshold ?? DEFAULT_DESCRIBE_THRESHOLD;
  const needsDescribe = visibleEntities.length > threshold;
  const descriptors: TalvyToolDescriptor[] = [];

  const entityNames = toNonEmptyTuple(visibleEntities.map((e) => e.name));
  const entityEnum = z.enum(entityNames);
  const allowedEntities = options?.allowedEntities;
  const hasAnyLazy = visibleEntities.some(
    (e) => getVisibleLazyRelationNames(e, allowedEntities, publicOnly).length > 0,
  );
  const hasAnyRowActions = visibleEntities.some((e) => reportsRowActions(e, publicOnly));

  const queryShape = { entity: optionalNormalized((v) => v, entityEnum), ...queryOptions(hasAnyLazy) };
  const querySchema = strictArguments(queryShape);

  const rowActionsNote = hasAnyRowActions
    ? ` ${ROW_ACTIONS_KEY} lists allowed actions when restricted.`
    : "";
  const catalogLines = needsDescribe
    ? visibleEntities.map((e) => formatEntitySummaryLine(e, allowedEntities, publicOnly)).join("\n")
    : visibleEntities.map((e) => formatEntityCatalogLine(e, allowedEntities, publicOnly)).join("\n");
  const describeNote = needsDescribe
    ? " Call talvy_describe first for exact fields, enums, and action params."
    : "";

  const queryDescription = [
    `Query 1 entity or batch:[{entity,...}]. Combine where, orderBy, limit, fields${hasAnyLazy ? ", include" : ""} in 1 call. Page with offset if hasMore.${describeNote}${rowActionsNote}`,
    `where:{f:v|null|{eq,gt,gte,lt,lte,contains,in,isNull}} aggregate:count|sum_f|avg_f|min_f|max_f (page totals; use groupBy:[f,...] for all matches, orderBy count:desc or sum_f:desc). Returns {cols,rows}.`,
    QUERY_OPERATOR_CLARIFICATION,
    ...(needsDescribe ? [] : ["Use only listed paths in where, e.g. supplier.name. Skip fields marked output only. No implicit IDs or deeper joins."]),
    catalogLines,
  ].join("\n");

  descriptors.push({
    name: "talvy_query",
    entity: "*",
    kind: "query",
    description: queryDescription,
    inputSchema: querySchema,
    jsonSchema: toCleanJsonSchema(querySchema),
  });

  const entitiesWithActions = visibleEntities.filter(
    (e) => getVisibleActionNames(e, publicOnly).length > 0,
  );
  if (entitiesWithActions.length === 0) {
    descriptors.push(...buildStandaloneToolDescriptors(standaloneActions));
  } else {
    const hasStandalone = standaloneActions.length > 0;
    const actEntityNames = entitiesWithActions.map((e) => e.name);
    const actSchema = strictArguments({
      // Results name STANDALONE_ENTITY, so a model may send it back instead of leaving the entity out.
      entity: hasStandalone
        ? optionalNormalized((v) => v, z.enum(toNonEmptyTuple([...actEntityNames, STANDALONE_ENTITY])))
        : z.enum(toNonEmptyTuple(actEntityNames)),
      action: z.string(),
      where: optionalNormalized(
        parseJsonString,
        z.looseObject({}).describe('Filter directly without querying first (requires expect:"unique")'),
      ),
      expect: optionalNormalized((v) => v, z.literal("unique")),
      ids: optionalNormalized(parseJsonString, requestIdsSchema),
      ref: optionalNormalized((v) => v, z.string()),
      params: optionalNormalized(parseJsonString, z.looseObject({})),
    });

    const actionLines = entitiesWithActions
      .map((e) => formatEntityActionLine(e, !needsDescribe, publicOnly))
      .join("\n");

    const actDescription = [
      `Prefer where+expect:"unique" for one match (otherwise zero writes), or pass ref or primary key ids from a query. Returns {status,ids,data}. [confirm] stages approval.`,
      actionLines,
      ...(hasStandalone
        ? ["Without entity, pass only action and params:", formatStandaloneActionLines(standaloneActions)]
        : []),
    ].join("\n");

    descriptors.push({
      name: "talvy_act",
      entity: "*",
      kind: "act",
      description: actDescription,
      inputSchema: actSchema,
      jsonSchema: toCleanJsonSchema(actSchema),
    });
  }

  if (needsDescribe) {
    const describeSchema = strictArguments({
      entities: z.preprocess(normalizeStringArrayInput, z.array(entityEnum).min(1).max(10)),
    });
    descriptors.push({
      name: "talvy_describe",
      entity: "*",
      kind: "describe",
      description: "Inspect exact fields, enums, lazy relations, and action params for the named entities.",
      inputSchema: describeSchema,
      jsonSchema: toCleanJsonSchema(describeSchema),
    });
  }

  return descriptors;
}

/**
 * Builds compact per-entity tool descriptors (`{entity}_select` + unified `{entity}_act`),
 * replacing v0.4's flat filter explosion and duplicate apply_selection/commit tools.
 */
export function buildEntityToolDescriptors<
  TRow extends Readonly<Record<string, unknown>>,
  TCtx extends TalvyContext,
  TTx,
>(
  entity: CompiledEntity<TRow, TCtx, TTx>,
  options?: BuildToolDescriptorOptions,
): readonly TalvyToolDescriptor[] {
  const publicOnly = options?.publicOnly === true;
  if (publicOnly && (entity.access !== "public" || entity.authorizeRead !== undefined)) {
    return [];
  }
  const descriptors: TalvyToolDescriptor[] = [];
  const allowedEntities = options?.allowedEntities;
  const hasLazy = getVisibleLazyRelationNames(entity, allowedEntities, publicOnly).length > 0;
  const rowActionsNote = reportsRowActions(entity, publicOnly)
    ? ` ${ROW_ACTIONS_KEY} lists allowed actions when restricted.`
    : "";
  const selectSchema = strictArguments(queryOptions(hasLazy));

  const selectDescription = [
    `Query "${entity.name}" or batch:[{...}]. Combine where, orderBy, limit, fields${hasLazy ? ", include" : ""} in 1 call. Page with offset if hasMore.${rowActionsNote}`,
    `where:{f:v|null|{eq,gt,gte,lt,lte,contains,in,isNull}} aggregate:count|sum_f|avg_f|min_f|max_f (add groupBy:[f,...] to group in SQL). Returns {cols,rows}.`,
    formatEntityCatalogLine(entity, allowedEntities, publicOnly),
  ].join("\n");

  descriptors.push({
    name: `${entity.name}_select`,
    entity: entity.name,
    kind: "select",
    description: selectDescription,
    inputSchema: selectSchema,
    jsonSchema: toCleanJsonSchema(selectSchema),
  });

  const visibleActions = getVisibleActionNames(entity, publicOnly);
  const [firstAction, ...restActions] = visibleActions;
  if (firstAction !== undefined) {
    const actionEnum = z.enum([firstAction, ...restActions]);
    const actSchema = strictArguments({
      action: actionEnum,
      where: optionalNormalized(
        parseJsonString,
        z.looseObject({}).describe('Filter directly without querying first (requires expect:"unique")'),
      ),
      expect: optionalNormalized((v) => v, z.literal("unique")),
      ids: optionalNormalized(parseJsonString, entity.idsSchema),
      ref: optionalNormalized((v) => v, z.string()),
      params: optionalNormalized(parseJsonString, z.looseObject({})),
    });

    const actDescription = [
      `Run action on "${entity.name}" in 1 call (no query needed): {action,where:{...},expect:"unique",params:{...}} (aborts with 0 writes if !=1 match), or target ids/ref. Returns {status,ids,data}. [confirm] stages approval.`,
      formatEntityActionLine(entity, true, publicOnly),
    ].join("\n");

    descriptors.push({
      name: `${entity.name}_act`,
      entity: entity.name,
      kind: "act",
      description: actDescription,
      inputSchema: actSchema,
      jsonSchema: toCleanJsonSchema(actSchema),
    });
  }

  return descriptors;
}
