import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import {
  TalvyError,
  createMemorySessionStore,
  createScopeRequest,
  createSourceEntity,
  createTalvyRuntime,
  defineAction,
  getScopeRequest,
  requireScope,
  resolveScope,
  type ActionRisk,
  type ScopeCheck,
  type ScopeQuestion,
  type TalvyContext,
} from "../src/index.js";

const checkText = (value: unknown): ScopeCheck<string> =>
  typeof value === "string" ? { ok: true, scope: value } : { ok: false, reason: "a value that is not text" };

const resolve = (evaluate: () => unknown): string =>
  requireScope({ owner: 'entity "orders"', allowAll: '"all"', evaluate, check: checkText });

function catchTalvyError(run: () => unknown): TalvyError {
  try {
    run();
  } catch (error) {
    if (error instanceof TalvyError) {
      return error;
    }
    throw error;
  }
  throw new Error("Expected the scope to be denied");
}

describe("requireScope", () => {
  it("returns the condition the adapter accepted", () => {
    expect(resolve(() => "tenant = 'acme'")).toBe("tenant = 'acme'");
  });

  it.each([
    ["undefined", () => undefined, "returned undefined"],
    ["null", () => null, "returned null"],
    ["a value the adapter rejects", () => true, "returned a value that is not text"],
    ["a promise", async () => "tenant = 'acme'", "returned a Promise"],
    // An unhandled rejection fails the whole test run, so this case also proves the promise is settled.
    ["a rejected promise", () => Promise.reject(new Error("down")), "returned a Promise"],
  ])("denies access when the scope returns %s", (_label, evaluate, expected) => {
    const error = catchTalvyError(() => resolve(evaluate));
    expect(error.code).toBe("FORBIDDEN");
    expect(error.message).toContain(`entity "orders" ${expected}`);
    expect(error.hint).toContain('To allow every row on purpose, return "all".');
  });

  it("denies access when the scope throws, and keeps the reason on the server", () => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const cause = new Error("connect postgres://admin:hunter2@db");
    const error = catchTalvyError(() =>
      resolve(() => {
        throw cause;
      }),
    );
    expect(error.code).toBe("FORBIDDEN");
    expect(error.cause).toBe(cause);
    expect(JSON.stringify([error.toPublicJson(), error.toJSON()])).not.toContain("hunter2");
    // Handlers answer a 403 without printing it, so nobody would notice that the permission service is down.
    expect(logged).toHaveBeenCalledExactlyOnceWith(error);
    logged.mockRestore();
  });

  it("passes on a TalvyError that the scope threw on purpose", () => {
    const signedOut = new TalvyError("UNAUTHORIZED", "Sign in first");
    expect(
      catchTalvyError(() =>
        resolve(() => {
          throw signedOut;
        }),
      ),
    ).toBe(signedOut);
  });
});

describe("resolveScope", () => {
  const resolveLater = (evaluate: () => unknown): Promise<string> =>
    resolveScope({ owner: 'entity "orders"', allowAll: '"all"', evaluate, check: checkText });

  it.each([
    ["sync", () => "tenant = 'acme'"],
    ["async", async () => "tenant = 'acme'"],
  ])("returns the condition of a scope that is %s", async (_label, evaluate) => {
    expect(await resolveLater(evaluate)).toBe("tenant = 'acme'");
  });

  it.each([
    ["resolves to undefined", async () => undefined, "returned undefined"],
    ["resolves to null", async () => null, "returned null"],
    ["resolves to a value the adapter rejects", async () => true, "returned a value that is not text"],
    ["returns undefined", () => undefined, "returned undefined"],
    ["rejects", () => Promise.reject(new Error("connect postgres://admin:hunter2@db")), "failed"],
    [
      "throws",
      () => {
        throw new Error("connect postgres://admin:hunter2@db");
      },
      "failed",
    ],
  ])("denies access when the scope %s", async (_label, evaluate, expected) => {
    const error: unknown = await resolveLater(evaluate).catch((reason: unknown) => reason);
    expect(error).toMatchObject({
      code: "FORBIDDEN",
      message: `Row-level scope for entity "orders" ${expected}, so access is denied`,
    });
    expect(error instanceof TalvyError && JSON.stringify(error.toPublicJson())).not.toContain("hunter2");
  });

  it("passes on a TalvyError that the scope rejected with on purpose", async () => {
    const signedOut = new TalvyError("UNAUTHORIZED", "Sign in first");
    await expect(resolveLater(() => Promise.reject(signedOut))).rejects.toBe(signedOut);
  });
});

const ana: TalvyContext = { tenantId: "acme", userId: "ana", sessionId: "s1", roles: ["clerk"] };
const zoe: TalvyContext = { ...ana, tenantId: "zeta", userId: "zoe" };

describe("createScopeRequest", () => {
  it("asks one question once, also when two scopes ask it at the same time", async () => {
    const lookup = vi.fn(async (ctx: TalvyContext) => [ctx.userId]);
    const request = createScopeRequest(ana);

    const [first, second] = await Promise.all([request.once(lookup), request.once(lookup)]);

    expect(first).toEqual(["ana"]);
    expect(second).toBe(first);
    expect(await request.once(lookup)).toBe(first);
    expect(lookup).toHaveBeenCalledTimes(1);
  });

  it("does not mix up two questions", async () => {
    const request = createScopeRequest(ana);
    expect(await request.once((ctx) => ctx.tenantId)).toBe("acme");
    expect(await request.once((ctx) => ctx.userId)).toBe("ana");
  });

  it("repeats a denial and a failure, and never turns them into an answer", async () => {
    const request = createScopeRequest(ana);
    const deny = vi.fn(async () => undefined);
    const fail = vi.fn(async () => {
      throw new Error("policy service is down");
    });

    for (let read = 0; read < 2; read += 1) {
      const scope = (evaluate: () => unknown) =>
        resolveScope({ owner: 'entity "orders"', allowAll: '"all"', evaluate, check: checkText });
      await expect(scope(() => request.once(deny))).rejects.toMatchObject({ code: "FORBIDDEN" });
      await expect(scope(() => request.once(fail))).rejects.toMatchObject({ code: "FORBIDDEN" });
    }
    expect(deny).toHaveBeenCalledTimes(1);
    expect(fail).toHaveBeenCalledTimes(1);
  });

  it("gives no answer to a read of another caller", async () => {
    const request = createScopeRequest(ana);
    const tenant = (ctx: TalvyContext) => ctx.tenantId;
    await request.once(tenant);

    expect(getScopeRequest({ ctx: ana, request })).toBe(request);
    expect(await getScopeRequest({ ctx: zoe, request }).once(tenant)).toBe("zeta");
    // The same caller in another object may carry other roles, so it does not count as the same one.
    expect(getScopeRequest({ ctx: { ...ana }, request })).not.toBe(request);
    expect(getScopeRequest({ ctx: ana })).not.toBe(request);
  });
});

describe("one scope answer per call", () => {
  interface Case {
    readonly id: string;
    readonly tenantId: string;
    readonly title: string;
  }
  const CASES: readonly Case[] = [
    { id: "c1", tenantId: "acme", title: "Rent" },
    { id: "c2", tenantId: "acme", title: "Fine" },
    { id: "z1", tenantId: "zeta", title: "Loan" },
  ];

  /** Two entities whose rows belong to the cases that a permission service lists for the caller. */
  function openOffice(risk: ActionRisk = "reversible") {
    const granted = new Set(CASES.map(({ id }) => id));
    const listCases = vi.fn(async (ctx: TalvyContext): Promise<readonly string[] | undefined> => {
      const visible = CASES.filter(({ id, tenantId }) => tenantId === ctx.tenantId && granted.has(id));
      return visible.length === 0 ? undefined : visible.map(({ id }) => id);
    });
    const execute = vi.fn(async () => ({ closed: true }));
    const scope: ScopeQuestion<{ ids: readonly string[] } | undefined> = async (_ctx, request) => {
      const ids = await request.once(listCases);
      return ids === undefined ? undefined : { ids };
    };
    const define = (name: string) =>
      createSourceEntity({
        name,
        schema: z.object({ id: z.string(), title: z.string() }),
        expose: ["id", "title"],
        // Every entity has a scope function of its own, as in an app with one file per entity.
        scope: (ctx, request) => scope(ctx, request),
        source: { list: async ({ scope: { ids } }) => CASES.filter(({ id }) => ids.includes(id)) },
        actions: { close: defineAction({ risk, params: {}, authorize: () => true, execute }) },
      });
    const runtime = createTalvyRuntime({
      entities: [define("cases"), define("hearings")],
      store: createMemorySessionStore(),
    });
    return { runtime, listCases, execute, revoke: () => granted.clear() };
  }

  it.each([
    ["ids", { ids: ["c1"] }],
    ["where", { where: { title: "Rent" }, expect: "unique" as const }],
  ])("asks once for an action on %s", async (_target, input) => {
    const { runtime, listCases, execute } = openOffice();
    expect(await runtime.executeAction(ana, "cases", "close", input)).toMatchObject({ status: "executed", ids: ["c1"] });
    expect(execute).toHaveBeenCalledTimes(1);
    expect(listCases).toHaveBeenCalledTimes(1);
  });

  it("shares a lookup between the entities of a batch", async () => {
    const { runtime, listCases } = openOffice();
    const batch = [{ entity: "cases" }, { entity: "hearings" }, { entity: "cases", where: { title: "Rent" } }];

    const answer = await runtime.callTool(ana, "talvy_query", { batch });

    expect(answer).toMatchObject({ results: [{ count: 2 }, { count: 2 }, { count: 1 }] });
    expect(listCases).toHaveBeenCalledTimes(1);
  });

  it("shares nothing between calls, also when they carry the same context at the same time", async () => {
    const { runtime, listCases } = openOffice();
    const read = async (ctx: TalvyContext) => (await runtime.query(ctx, "cases")).card.ids;

    expect(await Promise.all([read(ana), read(zoe), read(ana)])).toEqual([["c1", "c2"], ["z1"], ["c1", "c2"]]);
    expect(listCases).toHaveBeenCalledTimes(3);
  });

  it("asks again when a person approves, before the confirmation is spent", async () => {
    const { runtime, listCases, execute, revoke } = openOffice("irreversible");
    const stage = async () => {
      const staged = await runtime.executeAction(ana, "cases", "close", { ids: ["c1"] });
      if (staged.status !== "awaiting_human_confirmation") {
        throw new Error(`Expected a confirmation but got ${staged.status}`);
      }
      return staged.confirmation.confirmationId;
    };

    const kept = await stage();
    const lost = await stage();
    listCases.mockClear();
    expect(await runtime.confirmAction(ana, kept)).toMatchObject({ status: "executed" });
    expect(listCases).toHaveBeenCalledTimes(1);

    revoke();
    await expect(runtime.confirmAction(ana, lost)).rejects.toMatchObject({ code: "FORBIDDEN" });
    expect(execute).toHaveBeenCalledTimes(1);
    expect(await runtime.store.getConfirmation(ana, lost)).toMatchObject({ status: "pending" });
  });
});
