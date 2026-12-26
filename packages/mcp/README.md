# @talvy/mcp

Serves [Talvy](https://www.npmjs.com/package/@talvy/core) entities to MCP clients such as Claude Code, Cursor and ChatGPT, over Streamable HTTP or stdio.

```bash
npm install @talvy/core @talvy/mcp @modelcontextprotocol/sdk
```

The HTTP handler takes a `Request` and returns a `Response`, so it runs in Next.js, Hono, Astro, Bun and Deno.

```ts
// src/app/api/mcp/route.ts
import { createTalvyMcpHttpHandler } from "@talvy/mcp";
import { findApiToken } from "@/lib/api-tokens";
import { talvyRuntime } from "@/talvy/runtime";

const handler = createTalvyMcpHttpHandler({
  name: "acme-catalog",
  version: "1.0.0",
  runtime: talvyRuntime,
  getContext: async (req) => {
    const bearer = /^Bearer (.+)$/i.exec(req.headers.get("authorization") ?? "")?.[1];
    const token = bearer === undefined ? null : await findApiToken(bearer);
    if (token === null) return null; // Answers 401
    // Keep sessionId the same for every request, or refs and approvals get lost between them.
    return { tenantId: token.orgId, userId: token.userId, sessionId: "mcp", roles: [token.role] };
  },
  // The agent gets this link with every action that needs approval, so it can pass it on.
  approvalUrl: (id) => `${process.env["APP_URL"] ?? "http://localhost:3000"}/approvals/${id}`,
});

export { handler as DELETE, handler as GET, handler as POST };
```

```bash
claude mcp add --transport http acme http://localhost:3000/api/mcp --header "Authorization: Bearer $TOKEN"
```

Compact mode lists fields and descriptions inline for up to 12 entities. Irreversible actions add `talvy_check`.

| Tool | Use |
| --- | --- |
| `talvy_query` | Filter, sort, page and sum the rows of an entity, with its lazy relations in `include`. `batch` runs several queries in one call. Returns the rows and a `ref` to them |
| `talvy_act` | Run an action on a list of `ids`, on the rows of an earlier `ref`, or on the only row that matches `where`. Without `entity`, it runs an action that belongs to no entity |
| `talvy_describe` | Read the fields and action parameters of some entities. Above 12 entities, `talvy_query` summarizes each one instead of listing every field |
| `talvy_check` | Tell what became of an irreversible action, by its `confirmationId`: `waiting`, `executed`, `outcome_unknown`, `no_receipt`, `expired` or `refused`. It approves nothing |

For one `{entity}_select` and one `{entity}_act` per entity instead, pass `toolMode: "entity"` to `createTalvyRuntime`.

To decline a pending request, call `runtime.cancelConfirmation(ctx, id, reason)` in the signed-in person's handler. Only enable `elicitation: true` for MCP clients you trust to show an approval form. Clients without form support receive the configured `approvalUrl` or `/approvals/<id>`.

By default an irreversible action returns `awaiting_human_confirmation`. There is no tool to approve it, so your app needs a page where the signed-in person can. Afterwards the agent reads the result with `talvy_check`. `npx @talvy/cli init` writes that page for Next.js.

ChatGPT takes no fixed token. It signs people in with OAuth, which it finds through a header on every 401. Set `resourceMetadataUrl` to the address of your [protected resource metadata](https://www.rfc-editor.org/rfc/rfc9728) to send it, and check the tokens in `getContext`.

## stdio

For a server that the client starts itself. It acts as one fixed user.

```ts
// scripts/mcp-stdio.mts
import { startTalvyMcpStdio } from "@talvy/mcp";
import { talvyRuntime } from "@/talvy/runtime";

const tenantId = process.env["TALVY_TENANT_ID"];
const userId = process.env["TALVY_USER_ID"];
if (!tenantId || !userId) throw new Error("Set TALVY_TENANT_ID and TALVY_USER_ID");

await startTalvyMcpStdio({
  name: "acme-catalog",
  version: "1.0.0",
  runtime: talvyRuntime,
  resolveContext: () => ({ tenantId, userId, sessionId: "mcp", roles: ["member"] }),
});
```

```bash
claude mcp add acme -e TALVY_TENANT_ID=org_a -e TALVY_USER_ID=alice -- npx tsx scripts/mcp-stdio.mts
```

stdout carries the protocol, so log with `console.error`.

`createTalvyMcpServer` takes the same options and returns the SDK's `McpServer`, to add tools of your own or to connect another transport.

ESM only. Needs Node 22.12 or later, Zod 4.5 or later and version 1.25 or later of the MCP SDK. For the full guide, run `npx @talvy/cli skill print references/mcp-webmcp.md`.
