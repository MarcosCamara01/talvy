import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { TalvyContext, TalvyRuntime } from "@talvy/core";
import { isValidElement, type ReactElement } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { planSourceFiles } from "../src/generate.js";

const cliPackageDir = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const ana: TalvyContext = { tenantId: "acme", userId: "ana", sessionId: "mcp", roles: [] };

type Approval = ReactElement<{ readonly action: () => Promise<void>; readonly children: unknown }>;

function findRefusal(node: unknown): () => Promise<void> {
  const queue = [node];
  while (queue.length) {
    const current = queue.shift();
    if (Array.isArray(current)) queue.push(...current);
    if (isValidElement<{ children: unknown; formAction?: () => Promise<void> }>(current)) {
      if (current.props.formAction) return current.props.formAction;
      queue.push(current.props.children);
    }
  }
  throw new Error("Missing refusal button");
}

let dir: string;
let runtime: TalvyRuntime<TalvyContext>;
let open: (id: string, result?: string) => Promise<Approval>;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "talvy-approval-"));
  await symlink(join(cliPackageDir, "node_modules"), join(dir, "node_modules"), "dir");
  const files = new Map(
    planSourceFiles({ framework: "nextjs", appName: "shop", sourceFolder: "", importExtensions: false }).map((file) => [
      file.relativePath,
      file.content,
    ]),
  );
  const entities = files.get("talvy/entities.ts") ?? "";
  files.set("tsconfig.json", `{ "compilerOptions": { "jsx": "react-jsx" } }`);
  files.set("package.json", `{ "type": "module" }`);
  files.set("talvy/context.ts", `export const getTalvyContext = async () => (${JSON.stringify({ ...ana, sessionId: "browser" })});`);
  files.set(
    "talvy/entities.ts",
    `import { defineAction, TalvyError } from "@talvy/core";\n${entities.replace(
      /\n\}\);\n$/,
      `
  actions: {
    pay: defineAction({
      execution: "external",
      risk: "irreversible",
      params: { amount: z.number(), to: z.string() },
      authorize: () => true,
      execute: async () => ({ paid: true }),
    }),
    refund: defineAction({
      execution: "external",
      risk: "irreversible",
      params: {},
      authorize: () => true,
      execute: async () => { throw new TalvyError("CONFLICT", "Already refunded"); },
    }),
    order: defineAction({
      execution: "external",
      risk: "irreversible",
      params: {},
      authorize: () => true,
      execute: async () => { throw new Error("The supplier did not answer"); },
    }),
  },
});
`,
    )}`,
  );
  for (const [path, content] of files) {
    await mkdir(dirname(join(dir, path)), { recursive: true });
    await writeFile(join(dir, path), content, "utf8");
  }
  delete (globalThis as { talvySessionStore?: unknown }).talvySessionStore;
  vi.doMock("next/headers", () => ({ headers: async () => new Headers() }));
  vi.doMock("next/navigation", () => ({
    notFound: () => {
      throw new Error("404");
    },
    redirect: (to: string) => {
      throw new Error(to);
    },
  }));
  ({ talvyRuntime: runtime } = await import(join(dir, "talvy/runtime.ts")));
  const { default: Page } = await import(join(dir, "app/approvals/[id]/page.tsx"));
  open = (id, result) => {
    const { type, props } = Page({
      params: Promise.resolve({ id }),
      searchParams: Promise.resolve(result === undefined ? {} : { result }),
    }).props.children;
    return type(props);
  };
});

afterEach(async () => {
  vi.restoreAllMocks();
  vi.doUnmock("next/headers");
  vi.doUnmock("next/navigation");
  await rm(dir, { recursive: true, force: true });
});

async function stage(action: string, params: Readonly<Record<string, unknown>>): Promise<string> {
  const staged = await runtime.executeAction(ana, "tasks", action, { ids: ["1"], params });
  if (staged.status !== "awaiting_human_confirmation") throw new Error("Expected a confirmation");
  return staged.confirmation.confirmationId;
}

const read = async (id: string, result?: string): Promise<string> => JSON.stringify((await open(id, result)).props);

describe("the approval page that talvy init writes", () => {
  it("refuses a pending payment and removes both buttons", async () => {
    const id = await stage("pay", { amount: 10, to: "Acme" });
    const refuse = findRefusal((await open(id)).props.children);
    await expect(refuse()).rejects.toThrow("result=refused");
    expect(await runtime.checkApproval(ana, id)).toMatchObject({ status: "refused" });
    expect(await read(id)).not.toContain("button");
    await expect(runtime.confirmAction(ana, id)).rejects.toThrow();
  });

  it("does not say that a paid request was not done because the link says so", async () => {
    const id = await stage("pay", { amount: 10, to: "Acme" });
    await expect((await open(id)).props.action()).rejects.toThrow("result=done");
    expect(await runtime.checkApproval(ana, id)).toMatchObject({ status: "executed" });

    expect(await read(id, "CONFIRMATION_INVALID")).not.toContain("Not done");
  });

  it("does not say that a request with an unknown outcome was done because the link says so", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const id = await stage("order", {});
    await expect((await open(id)).props.action()).rejects.toThrow("result=UNKNOWN");

    expect(await read(id, "done")).not.toContain("Approved and done");
  });

  it("still says that nobody knows the outcome when the link is opened again", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const id = await stage("order", {});
    await expect((await open(id)).props.action()).rejects.toThrow("result=UNKNOWN");

    expect(await read(id)).toContain("nobody knows");
  });

  it("does not say that a refused request was done because the link says so", async () => {
    const id = await stage("refund", {});
    await expect((await open(id)).props.action()).rejects.toThrow("result=CONFLICT");

    expect(await read(id, "done")).toContain("nothing says that it ran");
  });

  it("keeps the button of a waiting request, whatever the link says", async () => {
    const id = await stage("pay", { amount: 10, to: "Acme" });

    for (const result of ["done", "CONFIRMATION_CONSUMED", "NOT_FOUND"]) {
      const page = await read(id, result);
      expect(page).toContain("Approve");
      expect(page).not.toContain("already used");
      expect(page).not.toContain("Approved and done");
    }
  });

  it("offers nothing to press after the request has run", async () => {
    const id = await stage("pay", { amount: 10, to: "Acme" });
    await expect((await open(id)).props.action()).rejects.toThrow("result=done");

    const page = await read(id);
    expect(page).toContain("It was approved, and it ran.");
    expect(page).not.toContain("button");
  });
});
