import { TalvyError } from "@talvy/core";
import { z } from "zod";
import type {
  PrismaAggregateArgs,
  PrismaAggregateResult,
  PrismaBatchPayload,
  PrismaCountArgs,
  PrismaCreateArgs,
  PrismaDeleteManyArgs,
  PrismaFindFirstArgs,
  PrismaFindManyArgs,
  PrismaUpdateArgs,
  PrismaUpdateManyArgs,
  PrismaUpsertArgs,
} from "./types.js";

const batchPayloadSchema = z.object({
  count: z.number().int().nonnegative(),
});

export function isPlainRecord(
  value: unknown,
): value is Readonly<Record<string, unknown>> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export async function callDelegateMethod(
  delegate: object,
  methodName: string,
  args?: unknown,
): Promise<unknown> {
  const fn: unknown = Reflect.get(delegate, methodName);
  if (typeof fn !== "function") {
    throw new TalvyError(
      "INTERNAL_ERROR",
      `Prisma model delegate is missing required method "${methodName}"`,
    );
  }
  const result: unknown =
    args === undefined
      ? Reflect.apply(fn, delegate, [])
      : Reflect.apply(fn, delegate, [args]);
  return Promise.resolve(result);
}

export async function invokeFindMany(
  delegate: object,
  args?: PrismaFindManyArgs,
): Promise<readonly Readonly<Record<string, unknown>>[]> {
  const raw = await callDelegateMethod(delegate, "findMany", args);
  if (!Array.isArray(raw)) {
    throw new TalvyError("INTERNAL_ERROR", "Prisma findMany did not return an array");
  }
  const rows: Readonly<Record<string, unknown>>[] = [];
  for (const item of raw) {
    if (isPlainRecord(item)) {
      rows.push(item);
    }
  }
  return rows;
}

export async function invokeCount(delegate: object, args?: PrismaCountArgs): Promise<unknown> {
  return callDelegateMethod(delegate, "count", args);
}

export async function invokeFindFirst(
  delegate: object,
  args?: PrismaFindFirstArgs,
): Promise<Readonly<Record<string, unknown>> | null> {
  const raw = await callDelegateMethod(delegate, "findFirst", args);
  if (raw === null || raw === undefined) {
    return null;
  }
  if (!isPlainRecord(raw)) {
    throw new TalvyError("INTERNAL_ERROR", "Prisma findFirst returned a non-object row");
  }
  return raw;
}

export async function invokeCreate(
  delegate: object,
  args: PrismaCreateArgs,
): Promise<Readonly<Record<string, unknown>>> {
  const raw = await callDelegateMethod(delegate, "create", args);
  if (!isPlainRecord(raw)) {
    throw new TalvyError("INTERNAL_ERROR", "Prisma create returned a non-object row");
  }
  return raw;
}

export function isPrismaUniqueError(error: unknown): boolean {
  const code =
    typeof error === "object" && error !== null && "code" in error ? String(error.code) : "";
  const message = error instanceof Error ? error.message : String(error);
  return code === "P2002" || /Unique constraint failed|UNIQUE constraint failed|duplicate key/i.test(message);
}

export async function invokeUpsert(
  delegate: object,
  args: PrismaUpsertArgs,
): Promise<Readonly<Record<string, unknown>>> {
  // Prisma may look first and insert later. If another call inserts in between, the second try updates that row.
  const raw = await callDelegateMethod(delegate, "upsert", args).catch((error: unknown) => {
    if (isPrismaUniqueError(error)) return callDelegateMethod(delegate, "upsert", args);
    throw error;
  });
  if (!isPlainRecord(raw)) {
    throw new TalvyError("INTERNAL_ERROR", "Prisma upsert returned a non-object row");
  }
  return raw;
}

export async function invokeUpdate(
  delegate: object,
  args: PrismaUpdateArgs,
): Promise<Readonly<Record<string, unknown>>> {
  const raw = await callDelegateMethod(delegate, "update", args);
  if (!isPlainRecord(raw)) {
    throw new TalvyError("INTERNAL_ERROR", "Prisma update returned a non-object row");
  }
  return raw;
}

export async function invokeDeleteMany(delegate: object, args: PrismaDeleteManyArgs): Promise<void> {
  await callDelegateMethod(delegate, "deleteMany", args);
}

export async function invokeUpdateMany(
  delegate: object,
  args: PrismaUpdateManyArgs,
): Promise<PrismaBatchPayload> {
  const raw = await callDelegateMethod(delegate, "updateMany", args);
  const parsed = batchPayloadSchema.safeParse(raw);
  if (!parsed.success) {
    throw new TalvyError("INTERNAL_ERROR", "Prisma updateMany returned invalid payload", {
      details: parsed.error.issues,
    });
  }
  return parsed.data;
}

export async function invokeAggregate(
  delegate: object,
  args: PrismaAggregateArgs,
): Promise<PrismaAggregateResult> {
  const raw = await callDelegateMethod(delegate, "aggregate", args);
  if (!isPlainRecord(raw)) {
    throw new TalvyError("INTERNAL_ERROR", "Prisma aggregate returned invalid payload");
  }
  return raw as PrismaAggregateResult;
}
