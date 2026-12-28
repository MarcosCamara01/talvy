import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { ReactElement } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { runInitCommand } from "../src/index.js";

const cliPackageDir = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const closers: Array<() => Promise<unknown>> = [];

afterEach(async () => {
  await Promise.all(closers.splice(0).map((close) => close()));
});

async function writeFiles(dir: string, files: Readonly<Record<string, string>>): Promise<void> {
  for (const [path, content] of Object.entries(files)) {
    await mkdir(dirname(join(dir, path)), { recursive: true });
    await writeFile(join(dir, path), content, "utf8");
  }
}

interface PageProps {
  readonly params: Promise<{ readonly id: string }>;
  readonly searchParams: Promise<{ readonly result?: string }>;
}

interface PageModule {
  readonly default: (props: PageProps) => ReactElement<{
    readonly children: ReactElement<
      PageProps,
      (props: PageProps) => Promise<ReactElement<{ readonly action: () => Promise<void> }>>
    >;
  }>;
}

interface PostRoute {
  readonly POST: (req: Request, props?: unknown) => Promise<Response>;
}

/** The files of `talvy init --source` as written, with a session read from a cookie and three actions. */
async function startApp() {
  closers.push(async () => void Reflect.deleteProperty(globalThis, "talvySessionStore"));
  const dir = await mkdtemp(join(tmpdir(), "talvy-redteam-g-"));
  closers.push(() => rm(dir, { recursive: true, force: true }));
  await symlink(join(cliPackageDir, "node_modules"), join(dir, "node_modules"), "dir");
  await writeFiles(dir, {
    "package.json": JSON.stringify({ name: "shop", type: "module", dependencies: { next: "*" } }),
    "tsconfig.json": `{ "compilerOptions": { "jsx": "react-jsx" } }`,
    "app/page.tsx": "export default function Page() { return null; }",
  });
  await runInitCommand({ dir, source: true });
  const entities = await readFile(join(dir, "talvy/entities.ts"), "utf8");
  await writeFiles(dir, {
    "talvy/entities.ts": `import { defineAction, TalvyError } from "@talvy/core";
      export const done: string[] = [];
      ${entities.replace(
        /\n\}\);\n$/,
        `
        actions: {
          rename: defineAction({
            execution: "external", risk: "reversible", params: {}, authorize: () => true,
            execute: async ({ ids }) => void done.push("rename " + ids.join()),
          }),
          remove: defineAction({
            execution: "external", risk: "irreversible", params: {}, authorize: () => true,
            execute: async ({ ids }) => void done.push("remove " + ids.join()),
          }),
          refund: defineAction({
            execution: "external", risk: "irreversible", params: {}, authorize: () => true,
            execute: async () => { throw new TalvyError("CONFLICT", "Already refunded"); },
          }),
        },
      });`,
      )}`,
    "talvy/mcp-context.ts": (await readFile(join(dir, "talvy/mcp-context.ts"), "utf8"))
      .replace("return null;", 'return _token === "valid" ? { tenantId: "acme", userId: "ana", sessionId: "browser", roles: [] } : null;'),
    "talvy/context.ts": `
      export const getTalvyContext = async (req: { headers: Headers }) => {
        const userId = /^session=(.+)$/.exec(req.headers.get("cookie") ?? "")?.[1];
        return userId === undefined ? null : { tenantId: "acme", userId, sessionId: "browser", roles: [] };
      };`,
  });

  const cookie = "session=ana";
  vi.doMock("next/headers", () => ({ headers: async () => new Headers({ cookie }) }));
  vi.doMock("next/navigation", () => ({
    notFound: () => {
      throw new Error("404");
    },
    redirect: (to: string) => {
      throw new Error(to);
    },
  }));
  closers.push(async () => {
    vi.doUnmock("next/headers");
    vi.doUnmock("next/navigation");
  });

  const { POST: mcp }: PostRoute = await import(join(dir, "app/api/mcp/route.ts"));
  const { POST: rpc }: PostRoute = await import(join(dir, "app/api/talvy/[...talvy]/route.ts"));
  const { done }: { readonly done: readonly string[] } = await import(join(dir, "talvy/entities.ts"));
  const { default: ApprovalPage }: PageModule = await import(join(dir, "app/approvals/[id]/page.tsx"));

  const act = (action: string, headers: Readonly<Record<string, string>> = { "content-type": "application/json" }) =>
    mcp(
      new Request("http://localhost:3000/api/mcp", {
        method: "POST",
        headers: { cookie, accept: "application/json, text/event-stream", ...headers },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name: "talvy_act", arguments: { entity: "tasks", action, ids: ["1"] } },
        }),
      }),
    );
  return {
    done,
    act,
    rpc,
    ask: async (action: string): Promise<string> => {
      const answer = await (await act(action, { authorization: "Bearer valid", "content-type": "application/json" })).text();
      const id = /\/approvals\/([\w-]+)/.exec(answer)?.[1];
      if (id === undefined) throw new Error(`No link to approve: ${answer}`);
      return id;
    },
    open: (id: string, result?: string) => {
      const { type: Approval, props } = ApprovalPage({
        params: Promise.resolve({ id }),
        searchParams: Promise.resolve(result === undefined ? {} : { result }),
      }).props.children;
      return Approval(props);
    },
  };
}

describe("a link to the approvals page that an agent wrote", () => {
  it("can't say that an action was not done after it was", async () => {
    const { ask, open, done } = await startApp();
    const id = await ask("remove");
    await expect((await open(id)).props.action()).rejects.toThrow("result=done");
    expect(done).toEqual(["remove 1"]);
    expect(JSON.stringify((await open(id, "CONFIRMATION_EXPIRED")).props)).not.toContain("Not done");
  });

  it("can't say that an action was done after it was refused", async () => {
    const { ask, open, done } = await startApp();
    const id = await ask("refund");
    await expect((await open(id)).props.action()).rejects.toThrow("result=CONFLICT");
    expect(done).toEqual([]);
    expect(JSON.stringify((await open(id, "done")).props)).not.toContain("Approved and done");
  });

  it("can't say that a waiting request was already used", async () => {
    const { ask, open } = await startApp();
    const id = await ask("remove");
    expect(JSON.stringify((await open(id, "CONFIRMATION_CONSUMED")).props)).not.toContain("already used");
  });
});

describe("the MCP route that init writes, with only the cookie of the site", () => {
  it("runs nothing for a page of another site", async () => {
    const { act, done } = await startApp();
    // Both headers pass without a preflight, so any page can send them with `mode: "no-cors"`.
    const response = await act("rename", {
      origin: "https://evil.example",
      "sec-fetch-site": "cross-site",
      "content-type": "text/plain; a=application/json",
    });
    expect({ status: response.status, done }).toEqual({ status: 401, done: [] });
  });

  it("differs from the RPC route, which refuses it", async () => {
    const { rpc, done } = await startApp();
    const response = await rpc(
      new Request("http://localhost:3000/api/talvy/act", {
        method: "POST",
        headers: { cookie: "session=ana", origin: "https://evil.example", "content-type": "application/json" },
        body: JSON.stringify({ entity: "tasks", action: "rename", ids: ["1"], params: {} }),
      }),
      { params: Promise.resolve({ talvy: ["act"] }) },
    );
    expect(response.status).toBe(403);
    expect(done).toEqual([]);
  });
});
