import { z } from "zod";
import { strictArguments } from "./arguments.js";
import type { CompiledEntity } from "./entity.js";
import { reportsRowActions } from "./row-actions.js";
import { ROW_ACTIONS_KEY, type TalvyContext } from "./types.js";

export type TalvyToolKind = "select" | "apply_selection" | "commit" | "expand";

export interface TalvyToolDescriptor {
  readonly name: string;
  readonly entity: string;
  readonly kind: TalvyToolKind;
  readonly description: string;
  readonly inputSchema: z.ZodObject<z.ZodRawShape>;
  readonly jsonSchema: Record<string, unknown>;
}

export interface BuildToolDescriptorOptions {
  readonly compose?: boolean;
}

function toCleanJsonSchema(schema: z.ZodObject<z.ZodRawShape>): Record<string, unknown> {
  return z.toJSONSchema(schema);
}

function describeActions<
  TRow extends Readonly<Record<string, unknown>>,
  TCtx extends TalvyContext,
  TTx,
>(entity: CompiledEntity<TRow, TCtx, TTx>): string {
  const parts: string[] = [];
  for (const actionName of entity.actionNames) {
    const action = entity.actions[actionName];
    if (action === undefined) {
      continue;
    }
    const paramKeys = Object.keys(action.paramSchema.shape);
    const paramsNote = paramKeys.length > 0 ? ` (params: ${paramKeys.join(", ")})` : "";
    const detail = action.description !== undefined ? `: ${action.description}` : "";
    parts.push(`${actionName} [${action.risk}]${paramsNote}${detail}`);
  }
  return parts.join("; ");
}

export function buildEntityToolDescriptors<
  TRow extends Readonly<Record<string, unknown>>,
  TCtx extends TalvyContext,
  TTx,
>(
  entity: CompiledEntity<TRow, TCtx, TTx>,
  options?: BuildToolDescriptorOptions,
): readonly TalvyToolDescriptor[] {
  const compose = options?.compose ?? true;
  const descriptors: TalvyToolDescriptor[] = [];

  const entityIntro =
    entity.description !== undefined ? `${entity.description}. ` : "";
  const exposedList = entity.fieldList.map((field) => field.path).join(", ");
  const rowActionsNote = reportsRowActions(entity)
    ? ` A row that lists ${ROW_ACTIONS_KEY} accepts only those actions.`
    : "";
  const selectDescription = `${entityIntro}Select, filter, sort, and aggregate "${entity.name}" records. Exposed fields: ${exposedList}. Max rows: ${entity.maxRows}. Page with offset while hasMore is true.${rowActionsNote}`;

  descriptors.push({
    name: `${entity.name}_select`,
    entity: entity.name,
    kind: "select",
    description: selectDescription,
    inputSchema: entity.filterSchema,
    jsonSchema: toCleanJsonSchema(entity.filterSchema),
  });

  const [firstLazyRelation, ...restLazyRelations] = entity.lazyRelationNames;
  if (firstLazyRelation !== undefined) {
    const lazyRelationTuple: [string, ...string[]] = [firstLazyRelation, ...restLazyRelations];
    const expandSchema = strictArguments({
      ref: z.string().min(1).exactOptional(),
      ids: entity.idsSchema.exactOptional(),
      relations: z.array(z.enum(lazyRelationTuple)).min(1),
      limitPerParent: z.number().int().min(1).max(100).exactOptional(),
    });

    descriptors.push({
      name: `${entity.name}_expand`,
      entity: entity.name,
      kind: "expand",
      description: `Expand lazy relations (${entity.lazyRelationNames.join(", ")}) for "${entity.name}" records. Provide exactly one of "ref" or "ids".`,
      inputSchema: expandSchema,
      jsonSchema: toCleanJsonSchema(expandSchema),
    });
  }

  const [firstAction, ...restActions] = entity.actionNames;
  if (firstAction !== undefined) {
    const actionEnum = z.enum([firstAction, ...restActions]);
    const actionSummary = describeActions(entity);

    if (compose) {
      const applySelectionSchema = strictArguments({
        ref: z.string().min(1),
        action: actionEnum,
        params: z.record(z.string(), z.unknown()).exactOptional(),
      });

      descriptors.push({
        name: `${entity.name}_apply_selection`,
        entity: entity.name,
        kind: "apply_selection",
        description: `Apply an action to a previously selected "${entity.name}" reference handle. Actions: ${actionSummary}.`,
        inputSchema: applySelectionSchema,
        jsonSchema: toCleanJsonSchema(applySelectionSchema),
      });
    }

    const commitSchema = strictArguments({
      ids: entity.idsSchema,
      action: actionEnum,
      params: z.record(z.string(), z.unknown()).exactOptional(),
    });

    descriptors.push({
      name: `${entity.name}_commit`,
      entity: entity.name,
      kind: "commit",
      description: `Execute or stage an action on explicit "${entity.name}" record IDs. Actions: ${actionSummary}.`,
      inputSchema: commitSchema,
      jsonSchema: toCleanJsonSchema(commitSchema),
    });
  }

  return descriptors;
}
