import { describe, expect, it } from "vitest";
import { TalvyError, requireScope, resolveScope, type ScopeCheck } from "../src/index.js";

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
    const cause = new Error("connect postgres://admin:hunter2@db");
    const error = catchTalvyError(() =>
      resolve(() => {
        throw cause;
      }),
    );
    expect(error.code).toBe("FORBIDDEN");
    expect(error.cause).toBe(cause);
    expect(JSON.stringify([error.toPublicJson(), error.toJSON()])).not.toContain("hunter2");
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
