# MCP servers, approvals and WebMCP

- [MCP over HTTP](#mcp-over-http)
- [Approving actions staged over MCP](#approving-actions-staged-over-mcp)
- [MCP over stdio](#mcp-over-stdio)
- [Discovery manifest](#discovery-manifest)
- [WebMCP](#webmcp)

## MCP over HTTP

```ts
// src/app/api/mcp/route.ts
import { createTalvyMcpHttpHandler } from "@talvy/mcp";
import { getMcpContext } from "@/talvy/mcp-context";
import { talvyRuntime } from "@/talvy/runtime";

const handler = createTalvyMcpHttpHandler({
  name: "acme-catalog",
  version: "1.0.0",
  runtime: talvyRuntime,
  getContext: getMcpContext,
});

export { handler as DELETE, handler as GET, handler as POST };
```

MCP clients send a bearer token, not the browser's cookie, so they need their own context function. Look the token up on the server and take the tenant, user and roles from that record. Store only a hash of the token.

```ts
// src/talvy/mcp-context.ts
import type { TalvyContext } from "@talvy/core";
import { findApiToken } from "@/lib/api-tokens";

// One fixed value for all MCP traffic. The store also keys on tenant and user, so people never share a session.
export const MCP_SESSION_ID = "mcp";

export async function getMcpContext(req: Request): Promise<TalvyContext | null> {
  const bearer = /^Bearer (.+)$/i.exec(req.headers.get("authorization") ?? "")?.[1];
  const token = bearer === undefined ? null : await findApiToken(bearer);
  if (!token?.orgId) return null;
  return {
    tenantId: token.orgId,
    userId: token.userId,
    sessionId: MCP_SESSION_ID,
    roles: [token.role],
  };
}
```

- **Don't generate `sessionId` per request.** Each MCP call is a separate HTTP request, so a random id makes every `ref` fail with `UNKNOWN_REF` and every approval with `NOT_FOUND`.
- An argument that a tool doesn't have fails, and the error lists the valid ones. A model that misspells a filter can correct itself.
- **Raise `previewLimit`** as in `SKILL.md`. Every result has a structured part with all rows and a text part that stops at `previewLimit`. Claude Code gives its model the first, Cursor the second.
- **Leave `optimization.deduplicate` off.** All of a person's MCP conversations share one Talvy session. With it on, rows from an earlier conversation are empty in the text part, as `{ id, _seen: true }`.

Check it without a client. Both headers are required:

```bash
curl -s http://localhost:3000/api/mcp \
  -H "authorization: Bearer $TOKEN" -H "content-type: application/json" \
  -H "accept: application/json, text/event-stream" \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/list","params":{}}'
```

To connect Claude Code: `claude mcp add --transport http acme https://app.example.com/api/mcp --header "Authorization: Bearer $TOKEN"`.

## Approving actions staged over MCP

An irreversible action called over MCP returns `awaiting_human_confirmation` and stops. There is no confirm tool, on purpose: the agent must not approve its own request. So the app needs a page where the signed-in person can.

```tsx
// src/app/approvals/[id]/page.tsx
import { isTalvyError } from "@talvy/core";
import { headers } from "next/headers";
import { notFound, redirect } from "next/navigation";
import { getTalvyContext } from "@/talvy/context";
import { MCP_SESSION_ID } from "@/talvy/mcp-context";
import { talvyRuntime } from "@/talvy/runtime";

// Only a code travels in the URL, so nobody can craft a link that shows their own text here.
const PROBLEMS: Record<string, string> = {
  CONFIRMATION_INVALID: "Not done. The record changed after this was requested. Ask your assistant to try again.",
  CONFIRMATION_EXPIRED: "Not done. This request has expired. Ask your assistant to try again.",
  CONFIRMATION_CONSUMED: "This request was already used.",
  FORBIDDEN: "Not done. You don't have permission to approve this.",
  GUARD: "Not done. The record is no longer in a state that allows it.",
};

// The person's own web login, pointed at the session where MCP staged the action.
async function getApprovalContext() {
  const ctx = await getTalvyContext({ headers: await headers() });
  return ctx === null ? null : { ...ctx, sessionId: MCP_SESSION_ID };
}

interface Props {
  params: Promise<{ id: string }>;
  searchParams: Promise<{ result?: string }>;
}

export default async function ApprovalPage({ params, searchParams }: Props) {
  const { id } = await params;
  const { result } = await searchParams;
  const ctx = await getApprovalContext();
  if (ctx === null) redirect("/login");
  const pending = await talvyRuntime.store.getConfirmation(ctx, id);
  if (pending === null) notFound();

  async function approve() {
    "use server";
    const actionCtx = await getApprovalContext();
    if (actionCtx === null) redirect("/login");
    let outcome = "done";
    try {
      const { status } = await talvyRuntime.confirmAction(actionCtx, id);
      if (status === "guard_rejected") outcome = "GUARD";
    } catch (error) {
      if (!isTalvyError(error)) throw error;
      outcome = error.code;
    }
    redirect(`/approvals/${id}?result=${outcome}`);
  }

  // "consumed" means that the approval was used, not that the action worked.
  const used = pending.status === "consumed";
  let message: string | null = null;
  if (result === "done" && used) message = "Approved and done.";
  else if (result !== undefined && result !== "done") message = PROBLEMS[result] ?? "Something went wrong. Check the record.";
  else if (used) message = "This request was already used.";
  else if (pending.expiresAt < Date.now()) message = "This request has expired. Ask your assistant to try again.";

  return (
    <form action={approve}>
      <p>{pending.summary}</p>
      {message === null ? <button>Approve</button> : <p role="status">{message}</p>}
    </form>
  );
}
```

Tell the agent where to send people, in the action's `description`: `Needs approval: give the user the link https://app.example.com/approvals/{confirmationId}`.

- Approvals expire after 5 minutes. MCP users have to switch apps, so raise `confirmationTtlMs` in `createTalvyRuntime`, for example to `15 * 60_000`.
- The approval is only as strong as the web login. An agent with a shell or a browser can approve its own request if it can sign in as the person, for example through a demo login. Tell the user when that's the case.
- Don't rely on the Confirm button inside MCP Apps cards. A card in someone else's MCP host runs on another origin, where it has no session cookie and the RPC route refuses it.

## MCP over stdio

For a local server started by the client. It acts as one fixed user, so take the identity from the environment and refuse to start without it.

```ts
// scripts/mcp-stdio.ts
import { startTalvyMcpStdio } from "@talvy/mcp";
import { MCP_SESSION_ID } from "@/talvy/mcp-context";
import { talvyRuntime } from "@/talvy/runtime";

const tenantId = process.env["TALVY_TENANT_ID"];
const userId = process.env["TALVY_USER_ID"];
if (!tenantId || !userId) throw new Error("Set TALVY_TENANT_ID and TALVY_USER_ID");

await startTalvyMcpStdio({
  name: "acme-catalog",
  version: "1.0.0",
  runtime: talvyRuntime,
  resolveContext: () => ({ tenantId, userId, sessionId: MCP_SESSION_ID, roles: ["member"] }),
});
```

stdout carries the protocol. Log with `console.error`, or the client drops the connection.

## Discovery manifest

```ts
// src/app/.well-known/talvy.json/route.ts
import { createTalvyWellKnownHandler } from "@talvy/next";
import { talvyRuntime } from "@/talvy/runtime";

const handler = createTalvyWellKnownHandler({
  runtime: talvyRuntime,
  name: "Acme Catalog",
  description: "Product catalog with supplier details",
  endpoints: { rpc: "/api/talvy", mcp: "/api/mcp" },
});

export const GET = () => handler();
```

The manifest is public. It lists entity names, exposed fields, filters and actions, never rows. Hide an action with `discoverable: false` in `defineAction`, or with `includeAction`. Leave `endpoints.mcp` out if there is no MCP route.

## WebMCP

This registers the same tools with the visitor's browser, so agents built into it can use the page. It needs the RPC route and the manifest.

```tsx
// src/components/webmcp-tools.tsx
"use client";

import { createTalvyClient } from "@talvy/client";
import { registerTalvyWebMcp } from "@talvy/client/webmcp";
import type { PendingConfirmationView } from "@talvy/core/client";
import { useEffect, useState } from "react";

const client = createTalvyClient();

export function WebMcpTools() {
  const [pending, setPending] = useState<PendingConfirmationView | null>(null);

  useEffect(() => {
    const controller = new AbortController();
    registerTalvyWebMcp({ client, signal: controller.signal, onConfirmationRequired: setPending }).catch(
      (error: unknown) => console.error("WebMCP registration failed", error),
    );
    return () => controller.abort();
  }, []);

  if (pending === null) return null;
  return (
    <div role="alertdialog" aria-label="Approve agent action">
      <p>{pending.summary}</p>
      <button onClick={() => void client.confirm(pending.confirmationId).finally(() => setPending(null))}>
        Approve
      </button>
      <button onClick={() => setPending(null)}>Dismiss</button>
    </div>
  );
}
```

- **Abort the `signal` in the cleanup.** React strict mode runs the effect again before the first registration ends, and a browser refuses a second tool with the same name. `dispose()` from the result comes too late for that. It is meant for pages without effects.
- **Test it in a real browser, not with a stand-in for the API.** Start Chrome or Playwright's Chromium with `--enable-features=WebMCP`. Then `await document.modelContext.getTools()` lists the tools, and `document.modelContext.executeTool(tool, {})` runs one like an agent would.
- Visitors only have it if the site takes part in Chrome's WebMCP origin trial. Tell the user that they need a token for their domain. Everywhere else the component does nothing, and the result says `supported: false`.
- Talvy registers on `document.modelContext`, tested up to Chromium 161. The WebMCP draft is moving that to `window.toolManager`. If a newer browser reports `supported: false`, look for an update of `@talvy/client`.
- When a call fails, the agent gets `{ isError: true, error: { code, message, hint } }`, so it can correct itself.
- Tools are named per action here (`products_archive`), unlike MCP and the AI SDK (`products_commit` with `action: "archive"`).
- Cards and lists on the page don't notice what an agent changes. Reload them after a write; [web-components.md](web-components.md#webmcp-without-react) shows one way.
- Some page has to handle `onConfirmationRequired`. Otherwise irreversible actions stay staged until they expire.
