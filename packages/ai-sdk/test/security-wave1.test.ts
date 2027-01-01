import {
  createMemorySessionStore,
  createSourceEntity,
  createTalvyRuntime,
  type TalvyContext,
} from "@talvy/core";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { modelValue } from "../src/output.js";
import { talvyToAiTools } from "../src/tools.js";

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
