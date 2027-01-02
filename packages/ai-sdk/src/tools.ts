import {
  STANDALONE_ENTITY,
  TalvyError,
  TalvyPostCommitError,
  describeIssues,
  toPublicError,
  type TalvyContext,
  type TalvyPublicErrorJson,
  type TalvyRuntime,
  type TalvyToolDescriptor,
  type ToolCallOutput,
} from "@talvy/core";
import { hasSession } from "@talvy/core/http";
import { tool, type Tool } from "ai";
import { internalError, modelValue } from "./output.js";

export interface TalvyToAiToolsInput<TCtx extends TalvyContext = TalvyContext> {
  readonly runtime: TalvyRuntime<TCtx>;
  readonly ctx: TCtx | null;
  /** Only the tools of these entities. Standalone actions need `STANDALONE_ENTITY` in the list. */
  readonly entities?: readonly string[];
}

export interface TalvyToolErrorOutput extends TalvyPublicErrorJson {
  readonly isError: true;
}

export type TalvyAiToolOutput = ToolCallOutput | TalvyToolErrorOutput;

export type TalvyAiToolSet = Record<
  string,
  Tool<Record<string, unknown>, TalvyAiToolOutput>
>;

/** Every entity that a call reaches. The runtime knows all entities, so a filtered tool set has to check them itself. */
function listRequestedEntities(
  { entity, kind }: TalvyToolDescriptor,
  args: Readonly<Record<string, unknown>>,
): readonly string[] {
  if (entity !== "*") {
    return [entity];
  }
  const listed: unknown = args["entities"];
  const batch: unknown = args["batch"];
  const candidates: readonly unknown[] = [
    args["entity"] ?? (kind === "act" ? STANDALONE_ENTITY : undefined),
    ...(Array.isArray(listed) ? listed : []),
    ...(Array.isArray(batch)
      ? batch.map((item: unknown) => (typeof item === "object" && item !== null && "entity" in item ? item.entity : undefined))
      : []),
  ];
  return candidates.filter((name) => typeof name === "string");
}

function aborted(): DOMException {
  return new DOMException("Tool call cancelled", "AbortError");
}

/** Cancellation stops waiting. A write already accepted by the runtime may still finish. */
async function waitForCall(call: Promise<ToolCallOutput>, signal: AbortSignal): Promise<ToolCallOutput> {
  // Prevent unhandled rejections if the in-flight call rejects after cancellation wins the race.
  call.catch(() => undefined);
  let onAbort = () => {};
  const cancelled = new Promise<never>((_, reject) => {
    onAbort = () => reject(aborted());
    signal.addEventListener("abort", onAbort, { once: true });
    if (signal.aborted) onAbort();
  });
  try {
    return await Promise.race([call, cancelled]);
  } finally {
    signal.removeEventListener("abort", onAbort);
  }
}

function isPromiseLike(value: unknown): value is PromiseLike<unknown> {
  return (
    (typeof value === "object" || typeof value === "function") &&
    value !== null &&
    "then" in value &&
    typeof value.then === "function"
  );
}

/** Fail-closed synchronous read check for `talvyToAiTools` (async callbacks fail closed without leaking rejections). */
function canReadEntitySync<TCtx extends TalvyContext>(
  entity: ReturnType<TalvyRuntime<TCtx>["getEntity"]>,
  ctx: TCtx | null,
): boolean {
  if (entity === undefined) {
    return false;
  }
  if (!hasSession(ctx)) {
    return entity.access === "public" && entity.authorizeRead === undefined;
  }
  if (entity.authorizeRead === undefined) {
    return true;
  }
  try {
    const decision = entity.authorizeRead(ctx);
    if (decision === true) {
      return true;
    }
    if (isPromiseLike(decision)) {
      void Promise.resolve(decision).catch(() => undefined);
    }
    return false;
  } catch {
    return false;
  }
}

export function talvyToAiTools<TCtx extends TalvyContext = TalvyContext>(
  input: TalvyToAiToolsInput<TCtx>,
): TalvyAiToolSet {
  const { runtime } = input;
  const authenticated = hasSession(input.ctx);
  const ctx: TCtx | null = authenticated ? input.ctx : null;
  const publicOnly = !authenticated;
  const candidateEntityNames =
    input.entities !== undefined
      ? input.entities.filter((name) => name !== STANDALONE_ENTITY)
      : [...runtime.entities.keys()];
  const hasVisibleStandalone = [...runtime.actions.values()].some(
    (action) => authenticated || action.access === "public",
  );
  const includeStandalone =
    hasVisibleStandalone &&
    (input.entities === undefined || input.entities.includes(STANDALONE_ENTITY));

  const readableEntities: string[] = [];
  let filteredByAuth = false;
  for (const name of candidateEntityNames) {
    const entity = runtime.getEntity(name);
    if (entity === undefined) {
      continue;
    }
    if (canReadEntitySync(entity, ctx)) {
      readableEntities.push(entity.name);
    } else {
      filteredByAuth = true;
    }
  }

  const descriptorEntities = [...readableEntities];
  const descriptorEntitySet = new Set(descriptorEntities);
  // Evaluate unregistered many-to-many targets so relation filtering honors target access and authorizeRead.
  for (const entityName of readableEntities) {
    const entity = runtime.getEntity(entityName);
    if (entity === undefined) {
      continue;
    }
    for (const rel of Object.values(entity.relationMeta)) {
      if (
        rel.manyToMany !== true ||
        rel.targetEntity === undefined ||
        runtime.entities.has(rel.targetEntity) ||
        descriptorEntitySet.has(rel.targetEntity)
      ) {
        continue;
      }
      if (!authenticated) {
        if (
          rel.access === "public" &&
          rel.targetAccess === "public" &&
          rel.targetAuthorizeRead === undefined
        ) {
          descriptorEntitySet.add(rel.targetEntity);
          descriptorEntities.push(rel.targetEntity);
        }
        continue;
      }
      if (rel.targetAuthorizeRead === undefined) {
        descriptorEntitySet.add(rel.targetEntity);
        descriptorEntities.push(rel.targetEntity);
        continue;
      }
      try {
        const decision = rel.targetAuthorizeRead(ctx);
        if (decision === true) {
          descriptorEntitySet.add(rel.targetEntity);
          descriptorEntities.push(rel.targetEntity);
        } else if (isPromiseLike(decision)) {
          void Promise.resolve(decision).catch(() => undefined);
        }
      } catch {
        // Fail closed when target authorizeRead throws.
      }
    }
  }

  const effectiveEntities = includeStandalone
    ? [...readableEntities, STANDALONE_ENTITY]
    : readableEntities;
  const effectiveDescriptorEntities = includeStandalone
    ? [...descriptorEntities, STANDALONE_ENTITY]
    : descriptorEntities;
  const applyEntityFilter = input.entities !== undefined || filteredByAuth || publicOnly;
  const allowedEntities = applyEntityFilter ? new Set(effectiveEntities) : undefined;
  const tools: TalvyAiToolSet = {};

  for (const descriptor of runtime.getToolDescriptors(
    applyEntityFilter || publicOnly
      ? {
          ...(applyEntityFilter ? { entities: effectiveDescriptorEntities } : {}),
          ...(publicOnly ? { publicOnly: true } : {}),
        }
      : undefined,
  )) {
    if (
      allowedEntities !== undefined &&
      descriptor.entity !== "*" &&
      !allowedEntities.has(descriptor.entity)
    ) {
      continue;
    }

    tools[descriptor.name] = tool({
      description: descriptor.description,
      inputSchema: descriptor.inputSchema,
      toModelOutput: ({ output }) => ({
        type: "json",
        value: modelValue(output),
      }),
      execute: async (args, { abortSignal }): Promise<TalvyAiToolOutput> => {
        if (abortSignal?.aborted) throw aborted();
        try {
          if (!args || typeof args !== "object" || Array.isArray(args)) {
            throw new TalvyError("INVALID_INPUT", "Tool arguments must be an object");
          }
          const parsed = descriptor.inputSchema.safeParse(args);
          if (allowedEntities !== undefined) {
            const forbidden = listRequestedEntities(descriptor, parsed.success ? parsed.data : args).find(
              (name) => !allowedEntities.has(name),
            );
            if (forbidden !== undefined) {
              if (publicOnly) {
                throw new TalvyError("UNAUTHORIZED", "Authentication required");
              }
              throw new TalvyError("FORBIDDEN", `Entity "${forbidden}" is not enabled for this tool set`);
            }
          }
          if (!parsed.success) {
            throw new TalvyError("INVALID_INPUT", `Invalid arguments for tool "${descriptor.name}"`, {
              hint: describeIssues(parsed.error),
            });
          }
          const call = runtime.callTool(ctx, descriptor.name, parsed.data);
          return await (abortSignal ? waitForCall(call, abortSignal) : call);
        } catch (error) {
          if (abortSignal?.aborted) throw aborted();
          const failure = toPublicError(error);
          if (failure instanceof TalvyPostCommitError) {
            return { isError: true, ...failure.toPublicJson() };
          }
          if (failure.code === "INTERNAL_ERROR" || failure.httpStatus >= 500) return internalError();
          return { isError: true, ...failure.toPublicJson() };
        }
      },
    });
  }

  return tools;
}
