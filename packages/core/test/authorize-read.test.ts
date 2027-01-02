import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { createTalvyFetchHandler } from "../src/http.js";
import {
  createMemorySessionStore,
  createSourceEntity,
  createTalvyRuntime,
  defineAction,
  isTalvyError,
  type TalvyContext,
} from "../src/index.js";
import { ana, openShop, post } from "./helpers/shop.js";

const admin: TalvyContext = { ...ana, userId: "admin", roles: ["admin"] };

describe("authorizeRead", () => {
  it.each(["runtime", "http"])("also covers the rows that a staged action returns over %s", async (channel) => {
    const { runtime } = openShop({ authorizeRead: (ctx) => ctx.roles.includes("admin") });
    await expect(runtime.query(ana, "orders")).rejects.toMatchObject({ code: "FORBIDDEN" });

    const input = { ids: ["o1"], params: { cents: 5 } };
    const text =
      channel === "http"
        ? await (
            await createTalvyFetchHandler({ runtime, getContext: () => ana })(
              post("action", { entity: "orders", action: "refund", ...input }),
            )
          ).text()
        : JSON.stringify(await runtime.executeAction(ana, "orders", "refund", input).catch(() => null));

    expect(text).not.toContain("private diagnosis");
  });

  it("enforces authorizeRead in talvy_describe (including throwing guards) and strips hidden manyToMany relations", async () => {
    const secretTags = createSourceEntity({
      name: "secretTags",
      schema: z.object({ id: z.string(), code: z.string() }),
      expose: ["id", "code"],
      authorizeRead: (ctx) => ctx.roles.includes("admin"),
      source: { list: async () => [] },
    });
    const brokenEntity = createSourceEntity({
      name: "brokenEntity",
      schema: z.object({ id: z.string() }),
      expose: ["id"],
      authorizeRead: () => {
        throw new Error("policy offline");
      },
      source: { list: async () => [] },
    });
    const documents = createSourceEntity({
      name: "documents",
      schema: z.object({ id: z.string(), title: z.string() }),
      expose: ["id", "title"],
      relations: {
        secretTags: {
          kind: "manyToMany",
          target: secretTags,
          through: async () => [],
        },
      },
      source: { list: async () => [] },
    });
    const runtime = createTalvyRuntime({
      entities: [documents, secretTags, brokenEntity],
      describeThreshold: 1,
      store: createMemorySessionStore(),
    });

    await expect(
      runtime.callTool(ana, "talvy_describe", { entities: ["secretTags"] }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });

    await expect(
      runtime.callTool(admin, "talvy_describe", { entities: ["brokenEntity"] }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });

    const memberDescribe = await runtime.callTool(ana, "talvy_describe", { entities: ["documents"] });
    expect(JSON.stringify(memberDescribe)).not.toContain("secretTags");

    const adminDescribe = await runtime.callTool(admin, "talvy_describe", {
      entities: ["documents", "secretTags"],
    });
    expect(JSON.stringify(adminDescribe)).toContain("secretTags");
  });

  it("checks authorizeRead before loadByIds in executeAction so ids cannot be used as an existence oracle", async () => {
    const loadByIdsSpy = vi.fn(async ({ ids }: { readonly ids: readonly (string | number)[] }) =>
      ids.filter((id) => id === "o1").map((id) => ({ id: String(id), secret: "classified" })),
    );
    const records = createSourceEntity({
      name: "records",
      schema: z.object({ id: z.string(), secret: z.string() }),
      expose: ["id", "secret"],
      authorizeRead: (ctx) => ctx.roles.includes("admin"),
      source: {
        query: async () => [{ id: "o1", secret: "classified" }],
        byIds: loadByIdsSpy,
      },
      actions: {
        archive: defineAction({
          risk: "reversible",
          params: {},
          authorize: ({ ctx }) => ctx.roles.includes("admin"),
          execute: async () => ({ ok: true }),
        }),
      },
    });
    const runtime = createTalvyRuntime({
      entities: [records],
      store: createMemorySessionStore(),
    });

    for (const id of ["o1", "does-not-exist"]) {
      await expect(
        runtime.executeAction(ana, "records", "archive", { ids: [id] }),
      ).rejects.toMatchObject({ code: "FORBIDDEN" });
    }
    expect(loadByIdsSpy).not.toHaveBeenCalled();
  });

  it("re-checks authorizeRead in confirmAction before re-executing uniqueWhere or executing actions", async () => {
    let canRead = true;
    const executed: string[] = [];
    const orders = createSourceEntity({
      name: "orders",
      schema: z.object({ id: z.string(), code: z.string() }),
      expose: ["id", "code"],
      authorizeRead: () => canRead,
      source: { list: async () => [{ id: "o1", code: "ORD-1" }] },
      actions: {
        cancel: defineAction({
          risk: "irreversible",
          params: {},
          authorize: () => true,
          execute: async ({ ids }) => {
            executed.push(...ids.map(String));
            return { ok: true };
          },
        }),
      },
    });
    const runtime = createTalvyRuntime({
      entities: [orders],
      store: createMemorySessionStore(),
    });

    const stagedByWhere = await runtime.executeAction(ana, "orders", "cancel", {
      where: { code: "ORD-1" },
      expect: "unique",
    });
    const stagedById = await runtime.executeAction(ana, "orders", "cancel", { ids: ["o1"] });
    if (
      stagedByWhere.status !== "awaiting_human_confirmation" ||
      stagedById.status !== "awaiting_human_confirmation"
    ) {
      throw new Error("Expected confirmations");
    }

    canRead = false;
    await expect(
      runtime.confirmAction(ana, stagedByWhere.confirmation.confirmationId),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(
      runtime.confirmAction(ana, stagedById.confirmation.confirmationId),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    expect(executed).toEqual([]);
  });

  it("filters restricted entity names out of unknown-entity and missing-entity error hints", async () => {
    const publicEntity = createSourceEntity({
      name: "catalog",
      schema: z.object({ id: z.string() }),
      expose: ["id"],
      source: { list: async () => [] },
    });
    const adminEntity = createSourceEntity({
      name: "payrollSecrets",
      schema: z.object({ id: z.string() }),
      expose: ["id"],
      authorizeRead: (ctx) => ctx.roles.includes("admin"),
      source: { list: async () => [] },
      actions: {
        runPayroll: defineAction({
          risk: "reversible",
          params: {},
          authorize: ({ ctx }) => ctx.roles.includes("admin"),
          execute: async () => ({ ok: true }),
        }),
      },
    });
    const runtime = createTalvyRuntime({
      entities: [publicEntity, adminEntity],
      store: createMemorySessionStore(),
    });

    const captureError = async (promise: Promise<unknown>) => {
      try {
        await promise;
      } catch (err) {
        return err;
      }
      throw new Error("Expected error");
    };

    const unknownErr = await captureError(runtime.query(ana, "nonexistent"));
    expect(isTalvyError(unknownErr) && unknownErr.hint).toContain("catalog");
    expect(isTalvyError(unknownErr) && unknownErr.hint).not.toContain("payrollSecrets");

    const unknownToolQueryErr = await captureError(
      runtime.callTool(ana, "talvy_query", { entity: "nonexistent" }),
    );
    expect(isTalvyError(unknownToolQueryErr) && unknownToolQueryErr.hint).toContain("catalog");
    expect(isTalvyError(unknownToolQueryErr) && unknownToolQueryErr.hint).not.toContain("payrollSecrets");
    expect(
      isTalvyError(unknownToolQueryErr) ? JSON.stringify(unknownToolQueryErr.details) : "",
    ).not.toContain("payrollSecrets");

    const missingEntityErr = await captureError(runtime.callTool(ana, "talvy_query", {}));
    expect(isTalvyError(missingEntityErr) && missingEntityErr.hint).toContain("catalog");
    expect(isTalvyError(missingEntityErr) && missingEntityErr.hint).not.toContain("payrollSecrets");

    const standaloneHintErr = await captureError(
      runtime.callTool(ana, "talvy_act", { action: "runPayroll" }),
    );
    expect(isTalvyError(standaloneHintErr) && standaloneHintErr.hint).not.toContain("payrollSecrets");
    expect(
      isTalvyError(standaloneHintErr) ? JSON.stringify(standaloneHintErr.details) : "",
    ).not.toContain("payrollSecrets");

    const directStandaloneErr = await captureError(
      runtime.executeAction(ana, "__talvy_standalone__", "runPayroll", {}),
    );
    expect(isTalvyError(directStandaloneErr) ? (directStandaloneErr.hint ?? "") : "").not.toContain(
      "payrollSecrets",
    );

    const adminUnknownErr = await captureError(runtime.query(admin, "nonexistent"));
    expect(isTalvyError(adminUnknownErr) && adminUnknownErr.hint).toContain("payrollSecrets");
  });
});
