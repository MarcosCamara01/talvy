import { z } from "zod";
import type { CompiledEntity } from "./entity.js";
import type { TalvyContext } from "./types.js";

export type TalvyToolKind = "select" | "apply_selection" | "commit";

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
  const selectDescription = `${entityIntro}Select, filter, sort, and aggregate "${entity.name}" records. Exposed fields: ${exposedList}. Max rows: ${entity.maxRows}.`;

  descriptors.push({
    name: `${entity.name}_select`,
    entity: entity.name,
    kind: "select",
    description: selectDescription,
    inputSchema: entity.filterSchema,
    jsonSchema: toCleanJsonSchema(entity.filterSchema),
  });

  const [firstAction, ...restActions] = entity.actionNames;
  if (firstAction !== undefined) {
    const actionEnum = z.enum([firstAction, ...restActions]);
    const actionSummary = describeActions(entity);

    if (compose) {
      const applySelectionSchema = z.strictObject({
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

    const commitSchema = z.strictObject({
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
