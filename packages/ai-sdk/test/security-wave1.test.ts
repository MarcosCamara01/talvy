import {
  createMemorySessionStore,
  createSourceEntity,
  createTalvyRuntime,
  type TalvyContext,
} from "@talvy/core";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { modelValue } from "../src/output.js";
import { talvyToAiTools, type TalvyAiToolOutput } from "../src/tools.js";

interface RoleCtx extends TalvyContext {
  readonly role: "admin" | "viewer";
}

describe("AI SDK security and correctness regressions", () => {
  it("omits authorizeRead-restricted entities from talvyToAiTools automatically", () => {
    const publicEntity = createSourceEntity({
      name: "items",
      schema: z.object({ id: z.string(), name: z.string() }),
      expose: ["id", "name"],
      scope: (ctx: RoleCtx) => ({ tenantId: ctx.tenantId }),
      source: { list: async () => [{ id: "1", name: "Chair" }] },
    });
    const restrictedEntity = createSourceEntity({
      name: "salary_bands",
      schema: z.object({ id: z.string(), level: z.enum(["exec_secret", "ic"]) }),
      expose: ["id", "level"],
      scope: (ctx: RoleCtx) => ({ tenantId: ctx.tenantId }),
      authorizeRead: (ctx: RoleCtx) => ctx.role === "admin",
      source: { list: async () => [{ id: "1", level: "exec_secret" }] },
    });

    const runtime = createTalvyRuntime<RoleCtx>({
      entities: [publicEntity, restrictedEntity],
      store: createMemorySessionStore(),
    });

    const viewerTools = talvyToAiTools({
      runtime,
      ctx: { tenantId: "t1", userId: "v1", sessionId: "s1", roles: ["viewer"], role: "viewer" },
    });
    const viewerDescriptions = Object.values(viewerTools)
      .map((tool) => tool.description ?? "")
      .join("\n");
    expect(viewerDescriptions).toContain("items");
    expect(viewerDescriptions).not.toContain("salary_bands");
    expect(viewerDescriptions).not.toContain("exec_secret");

    const adminTools = talvyToAiTools({
      runtime,
      ctx: { tenantId: "t1", userId: "a1", sessionId: "s2", roles: ["admin"], role: "admin" },
    });
    const adminDescriptions = Object.values(adminTools)
      .map((tool) => tool.description ?? "")
      .join("\n");
    expect(adminDescriptions).toContain("salary_bands");
  });

  it("returns null instead of internalError when modelValue receives undefined", () => {
    expect(modelValue(undefined)).toBeNull();
  });

  it("preserves legitimate domain stack fields while stripping Error and Error-like stack traces", async () => {
    // Legitimate domain payloads containing a "stack" field
    expect(modelValue({ id: "svc-1", stack: "TypeScript + Postgres" })).toEqual({
      id: "svc-1",
      stack: "TypeScript + Postgres",
    });
    expect(modelValue({ name: "web", message: "Ready", stack: "Next.js" })).toEqual({
      name: "web",
      message: "Ready",
      stack: "Next.js",
    });
    expect(modelValue({ stack: 42 })).toEqual({ stack: 42 });

    // Actual Error instance with enumerable stack and message
    const realError = new Error("secret failure");
    Object.defineProperties(realError, {
      message: { value: realError.message, enumerable: true },
      stack: { value: "Error: secret failure\n    at secret.ts:1:1", enumerable: true },
    });
    expect(modelValue({ failure: realError })).toEqual({
      failure: { message: "secret failure" },
    });

    // Serialized Error-like objects
    expect(
      modelValue({
        name: "TypeError",
        message: "boom",
        stack: "TypeError: boom\n    at secret.ts:1",
      }),
    ).toEqual({ name: "TypeError", message: "boom" });
    expect(
      modelValue({
        code: "ERR_DB",
        message: "fail",
        stack: "internal stack details",
      }),
    ).toEqual({ code: "ERR_DB", message: "fail" });
    expect(
      modelValue({
        nested: { isError: true, message: "fail", stack: "internal trace" },
      }),
    ).toEqual({ nested: { isError: true, message: "fail" } });
    expect(
      modelValue({
        message: "boom",
        stack: "    at secret.ts:1",
      }),
    ).toEqual({ message: "boom" });

    // Verify end-to-end via talvyToAiTools(...).talvy_query.toModelOutput(...)
    const services = createSourceEntity({
      name: "services",
      schema: z.object({
        id: z.string(),
        name: z.string(),
        message: z.string(),
        stack: z.string(),
      }),
      expose: ["id", "name", "message", "stack"],
      scope: (ctx: TalvyContext) => ({ tenantId: ctx.tenantId }),
      source: {
        list: async () => [
          {
            id: "svc-1",
            name: "web",
            message: "Ready",
            stack: "TypeScript + Postgres",
          },
        ],
      },
    });
    const runtime = createTalvyRuntime({
      entities: [services],
      store: createMemorySessionStore(),
    });
    const tools = talvyToAiTools({
      runtime,
      ctx: { tenantId: "t1", userId: "u1", sessionId: "s1", roles: [] },
    });
    const queryTool = tools["talvy_query"]!;

    const queryResult = await queryTool.execute!(
      { entity: "services" },
      { toolCallId: "call_stack_1", messages: [], context: undefined },
    );
    if (Symbol.asyncIterator in queryResult) {
      throw new Error("Expected single TalvyAiToolOutput from talvy_query");
    }
    const convertedQuery = await queryTool.toModelOutput?.({
      toolCallId: "call_stack_1",
      input: { entity: "services" },
      output: queryResult,
    });
    expect(convertedQuery).toEqual({
      type: "json",
      value: expect.objectContaining({
        entity: "services",
        cols: ["id", "name", "message", "stack"],
        rows: [["svc-1", "web", "Ready", "TypeScript + Postgres"]],
      }),
    });

    // Verify object-shaped payloads containing domain stacks vs error stacks through talvy_query.toModelOutput
    const mixedOutput: TalvyAiToolOutput = {
      entity: "services",
      cols: ["detail"],
      rows: [
        [
          { id: "svc-1", stack: "TypeScript + Postgres" },
          { name: "web", message: "Ready", stack: "Next.js" },
          { stack: 42 },
          realError,
          { name: "TypeError", message: "boom", stack: "TypeError: boom\n    at secret.ts:1" },
          { code: "ERR_DB", message: "fail", stack: "Error: fail\n    at db.ts:9" },
        ],
      ],
      count: 1,
      _talvyCard: {
        kind: "talvy_card",
        entity: "services",
        query: {},
        rows: [],
        ids: [],
        total: 1,
        aggregate: { kind: "count" },
        count: 1,
      },
    };
    const convertedMixed = await queryTool.toModelOutput?.({
      toolCallId: "call_stack_2",
      input: { entity: "services" },
      output: mixedOutput,
    });
    expect(convertedMixed).toEqual({
      type: "json",
      value: {
        entity: "services",
        cols: ["detail"],
        rows: [
          [
            { id: "svc-1", stack: "TypeScript + Postgres" },
            { name: "web", message: "Ready", stack: "Next.js" },
            { stack: 42 },
            { message: "secret failure" },
            { name: "TypeError", message: "boom" },
            { code: "ERR_DB", message: "fail" },
          ],
        ],
        count: 1,
      },
    });
  });

  it("does not leak an unhandled rejection when an aborted tool call later rejects", async () => {
    let rejectQuery!: (err: Error) => void;
    const slowEntity = createSourceEntity({
      name: "slow_items",
      schema: z.object({ id: z.string() }),
      expose: ["id"],
      scope: (ctx: TalvyContext) => ({ tenantId: ctx.tenantId }),
      source: {
        list: () =>
          new Promise<never>((_, reject) => {
            rejectQuery = reject;
          }),
      },
    });
    const runtime = createTalvyRuntime({
      entities: [slowEntity],
      store: createMemorySessionStore(),
    });
    const tools = talvyToAiTools({
      runtime,
      ctx: { tenantId: "t1", userId: "u1", sessionId: "s1", roles: [] },
    });
    const queryTool = tools["talvy_query"];
    expect(queryTool).toBeDefined();

    const controller = new AbortController();
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on("unhandledRejection", onUnhandled);
    try {
      const execPromise = queryTool!.execute!(
        { entity: "slow_items" },
        { toolCallId: "call_1", messages: [], abortSignal: controller.signal, context: undefined },
      );
      controller.abort();
      await expect(execPromise).rejects.toMatchObject({ name: "AbortError" });
      rejectQuery(new Error("late failure after abort"));
      await new Promise((resolve) => setTimeout(resolve, 25));
      expect(unhandled).toHaveLength(0);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });
});
