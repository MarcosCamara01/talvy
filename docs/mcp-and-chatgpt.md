# MCP, ChatGPT and WebMCP

You connect agents that aren't on your machine to the shop from a quickstart ([Drizzle](quickstart-drizzle.md) or [Prisma](quickstart-prisma.md)). Every part works on its own, so read the one you need.

- [A token for Claude and Cursor](#a-token-for-claude-and-cursor)
- [Sign-in for ChatGPT](#sign-in-for-chatgpt)
- [Approvals](#approvals)
- [The manifest](#the-manifest)
- [WebMCP](#webmcp)

`talvy init` already wrote the MCP server in `app/api/mcp/route.ts`. It still has to learn who an agent works for. Agents don't send the cookies of your site, so `getMcpContext` in `talvy/mcp-context.ts` reads a token instead.

If your app has a `src` folder, `app`, `components` and `talvy` are in there.

## A token for Claude and Cursor

Claude, Claude Code and Cursor send any token that you give them. Hand one to each person.

```ts
// talvy/mcp-context.ts
import { createHash } from "node:crypto";
import type { TalvyContext } from "@talvy/core";

/** The session that keeps what agents asked for. Every request needs the same one, and so does the approvals page. */
export const MCP_SESSION_ID = "mcp";

// Look the hash up in a table of your own. This guide knows one token.
async function findOwner(tokenHash: string) {
  return tokenHash === process.env.ANAS_TOKEN_HASH ? { tenantId: "acme", userId: "ana", roles: ["admin"] } : null;
}

export async function getMcpContext(req: Request): Promise<TalvyContext | null> {
  const token = /^Bearer (.+)$/i.exec(req.headers.get("authorization") ?? "")?.[1];
  if (token === undefined) return null;
  const owner = await findOwner(createHash("sha256").update(token).digest("hex"));
  return owner === null ? null : { ...owner, sessionId: MCP_SESSION_ID };
}
```

```bash
export SHOP_TOKEN=$(openssl rand -hex 32)
echo "ANAS_TOKEN_HASH=$(printf %s "$SHOP_TOKEN" | openssl dgst -sha256 -r | cut -d ' ' -f 1)" >> .env.local
```

Your app only keeps the hash, so a copy of its data opens nothing. Without the token, agents now get a 401.

Make a token that only opens `/api/mcp`. If your app has API keys of its own, don't reuse one that can change data. The agent could call your API with it, and nobody would approve anything.

For Claude Code, replace the server from the quickstart.

```bash
claude mcp remove shop
claude mcp add --transport http shop http://localhost:3000/api/mcp --header "Authorization: Bearer $SHOP_TOKEN"
```

Cursor and Grok Build read `.cursor/mcp.json`.

```json
{
  "mcpServers": {
    "shop": {
      "url": "http://localhost:3000/api/mcp",
      "headers": { "Authorization": "Bearer ${env:SHOP_TOKEN}" }
    }
  }
}
```

On claude.ai, add `/api/mcp` of your deployed site as a custom connector and [enter the token as a request header](https://claude.com/docs/connectors/custom/add-unlisted#authenticate-with-request-headers). On a team plan everyone would share that token, so use the sign-in below instead.

## Sign-in for ChatGPT

ChatGPT accepts no fixed token. It sends people to your sign-in page and gets a token for each of them, with OAuth. The code takes a few minutes. You also need:

- **A public HTTPS address.** Deploy first, or reach your machine through [OpenAI's tunnel](https://developers.openai.com/api/docs/guides/secure-mcp-tunnels).
- **A sign-in provider that works with MCP.** It has to support PKCE with `S256`, write the address of your MCP server into the token as its audience, and sign tokens that your app can check (JWT). [OpenAI's guide](https://developers.openai.com/plugins/build/auth) explains the details and names some providers.

Take `issuer` and `jwks_uri` from the metadata of your provider.

```dotenv
# .env.local
APP_URL=https://shop.example.com
AUTH_ISSUER=https://auth.example.com
AUTH_JWKS_URL=https://auth.example.com/.well-known/jwks.json
```

First, say where people sign in.

```ts
// app/.well-known/oauth-protected-resource/api/mcp/route.ts
import { connection } from "next/server";

export async function GET() {
  // Read the variables while the server runs, not while it builds.
  await connection();
  return Response.json({
    resource: `${process.env.APP_URL}/api/mcp`,
    authorization_servers: [process.env.AUTH_ISSUER],
  });
}
```

Every 401 has to point there, because that's how ChatGPT finds it.

```ts
// app/api/mcp/route.ts, inside createTalvyMcpHttpHandler
  resourceMetadataUrl: `${process.env.APP_URL}/.well-known/oauth-protected-resource/api/mcp`,
```

Then check the tokens that come back.

```bash
npm install jose
```

```ts
// talvy/mcp-context.ts
import type { TalvyContext } from "@talvy/core";
import { createRemoteJWKSet, errors, jwtVerify, type JWTVerifyGetKey } from "jose";

/** The session that keeps what agents asked for. Every request needs the same one, and so does the approvals page. */
export const MCP_SESSION_ID = "mcp";

// Look the person up in your own tables. This guide knows one.
async function findMember(userId: string | undefined) {
  return userId === "ana" ? { tenantId: "acme", userId, roles: ["admin"] } : null;
}

let keys: JWTVerifyGetKey | undefined;

export async function getMcpContext(req: Request): Promise<TalvyContext | null> {
  const token = /^Bearer (.+)$/i.exec(req.headers.get("authorization") ?? "")?.[1];
  if (token === undefined) return null;

  const { APP_URL, AUTH_ISSUER, AUTH_JWKS_URL } = process.env;
  if (!APP_URL || !AUTH_ISSUER || !AUTH_JWKS_URL) throw new Error("Set APP_URL, AUTH_ISSUER and AUTH_JWKS_URL");
  keys ??= createRemoteJWKSet(new URL(AUTH_JWKS_URL));
  try {
    const { payload } = await jwtVerify(token, keys, {
      issuer: AUTH_ISSUER,
      audience: `${APP_URL}/api/mcp`,
      requiredClaims: ["sub", "exp"],
    });
    const member = await findMember(payload.sub);
    return member === null ? null : { ...member, sessionId: MCP_SESSION_ID };
  } catch (error) {
    if (!(error instanceof errors.JOSEError)) throw error;
    // Expired, meant for another app, or not signed by your provider. The message says which.
    console.warn("Refused a token:", error.message);
    return null;
  }
}
```

After you deploy, connect ChatGPT:

1. Open [chatgpt.com/plugins](https://chatgpt.com/plugins), select the plus button and then **Add custom MCP server**.
2. Enter `https://shop.example.com/api/mcp` as the server URL and choose OAuth.
3. Select **Create as a plugin**, install it, and type `@` in a chat to use it.

ChatGPT reads on its own and asks before it runs an action. The same sign-in works in Claude and Claude Code. Add the server there without a header.

Data that everyone may read needs none of this. Return the same context for every request and choose **No authentication** in ChatGPT.

## Approvals

An irreversible action changes nothing by itself. The agent gets a link to `app/approvals/[id]/page.tsx` and passes it on. That page asks `getTalvyContext` who is signed in on your site, and only shows requests that this person's agents made.

- Return the same `tenantId` and `userId` from `talvy/context.ts` and `talvy/mcp-context.ts`. Otherwise the page finds no request.
- After you approve, ask the agent what happened. It has a tool for that, `talvy_check`, which approves nothing.
- Requests expire after five minutes. `confirmationTtlMs: 15 * 60_000` in `talvy/runtime.ts` leaves people more time to switch apps.
- An agent that controls a browser where the person is signed in can press the button itself. No code in your app can tell the difference.

## The manifest

`/.well-known/talvy.json` tells agents what your app offers and where. WebMCP needs it too. `talvy init` wrote its route, so you only add a description.

```ts
// app/.well-known/talvy.json/route.ts, inside createTalvyWellKnownHandler
  description: "Products with their prices",
```

If your files are from an older version, run `npx @talvy/cli init` again. It only writes the ones that are missing.

The handler requires a session by default. Set `requireAuthForCatalog: false` only for an intentionally public catalog. It lists entities, fields, filters and actions, never rows. An action with `discoverable: false` stays out.

## WebMCP

[WebMCP](https://developer.chrome.com/docs/ai/webmcp) gives your tools to an agent in the visitor's own browser. It works as the person who is signed in on the page, so it needs no token.

```tsx
// components/talvy/WebMcpTools.tsx
"use client";

import { createTalvyClient } from "@talvy/client";
import { registerTalvyWebMcp } from "@talvy/client/webmcp";
import type { PendingConfirmationView } from "@talvy/core/client";
import { useEffect, useState } from "react";

const client = createTalvyClient();

export function WebMcpTools() {
  const [requests, setRequests] = useState<readonly PendingConfirmationView[]>([]);
  const [notice, setNotice] = useState<string | null>(null);

  useEffect(() => {
    const page = new AbortController();
    registerTalvyWebMcp({
      client,
      signal: page.signal,
      onConfirmationRequired: (next) => setRequests((waiting) => [...waiting, next]),
    }).catch(console.error);
    return () => page.abort();
  }, []);

  const [request] = requests;
  if (request === undefined) {
    return notice === null ? null : <p role="status" className="p-4">{notice}</p>;
  }
  return (
    <div key={request.confirmationId} role="alertdialog" aria-label="Approve what an agent asked for" className="space-x-2 p-4">
      <p>{request.summary}</p>
      <button
        className="rounded border px-3 py-1"
        onClick={async () => {
          try {
            const result = await client.confirm(request.confirmationId);
            setRequests((waiting) => waiting.slice(1));
            if (result.status === "outcome_unknown") {
              setNotice("Nobody knows whether this was done. Check the record before you try again.");
            } else if (result.status === "guard_rejected") {
              setNotice(`Not done. ${result.reason}`);
            } else {
              location.reload();
            }
          } catch (error) {
            setRequests((waiting) => waiting.slice(1));
            setNotice(error instanceof Error ? error.message : "Not done.");
          }
        }}
      >
        Approve
      </button>
      <button className="rounded border px-3 py-1" onClick={() => setRequests((waiting) => waiting.slice(1))}>
        Dismiss
      </button>
    </div>
  );
}
```

```tsx
// app/page.tsx
import { StarterCard } from "@/components/talvy/StarterCard";
import { WebMcpTools } from "@/components/talvy/WebMcpTools";

export default function Page() {
  return (
    <>
      <StarterCard />
      <WebMcpTools />
    </>
  );
}
```

Chrome only has WebMCP behind a flag. Turn on `chrome://flags/#enable-webmcp-testing`, restart Chrome, and list the tools of the page in its console.

```js
await document.modelContext.getTools()
```

Your visitors get it when your site joins [Chrome's origin trial](https://developer.chrome.com/origintrials/#/register_trial/4163014905550602241). In other browsers the component does nothing.

## Check it

```bash
npx @talvy/cli audit
```

The audit finds the MCP route and the manifest. It can also open the deployed site in a browser and check what agents find there.

```bash
npx -p @talvy/cli -p playwright talvy audit --url https://shop.example.com
```
