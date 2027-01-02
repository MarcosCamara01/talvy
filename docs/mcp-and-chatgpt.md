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
import { createBearerContext } from "@talvy/mcp";
import { verifyAgentToken } from "@/lib/auth";

export const getMcpContext = createBearerContext(async (token) => {
  const grant = await verifyAgentToken(token, { audience: "/api/mcp" });
  if (!grant) return null;
  return {
    tenantId: grant.tenantId,
    userId: grant.userId,
    sessionId: grant.sessionId,
    roles: grant.roles,
  };
});
```

Implement `verifyAgentToken` in the app. Check expiry, audience, revocation and current membership. Bind the grant to the actual login session that issued it and reject it when that session ends. The bearer credential must never open the approval page. Missing or malformed credentials return 401 without consulting cookies.

Issue a token through the app and put it in `SHOP_TOKEN` in your local shell.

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

import { findActiveGrant } from "@/lib/auth";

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
      requiredClaims: ["sub", "exp", "jti"],
    });
    return findActiveGrant(payload.sub, payload.jti);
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

Keep private agent endpoints authenticated. For sites that combine a public catalog with signed-in user data, mark only the public catalog entities, relations, and reversible actions with `access: "public"` in one hybrid runtime (or serve a separate read-only manifest for a fully public catalog). Behind a TLS-terminating reverse proxy, pass `allowedOrigins` to `createTalvyMcpHttpHandler`. It validates `Origin`, `Referer`, and cross-site `Sec-Fetch-Site` on both `POST` and `GET`, and treats `allowedOrigins` as an exclusive allowlist without falling back to `Host`.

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

The handler defaults `requireAuthForCatalog` to `!runtime.hasPublicSurface`. On authenticated-only runtimes, unauthenticated requests receive `401`. On hybrid runtimes with at least one `access: "public"` entity or standalone action, anonymous callers without an `Authorization` header receive only the public entities, public relations, and public reversible actions (with `Cache-Control: private, no-store`), while any non-empty invalid `Authorization` header fails closed with `401`. Set `requireAuthForCatalog: false` only for an intentionally public catalog without per-entity `access` flags. The manifest lists entities, fields, filters, and actions, never rows. An action with `discoverable: false` stays out.

## WebMCP

[WebMCP](https://developer.chrome.com/docs/ai/webmcp) gives your tools to an agent in the visitor's own browser. It works as the person who is signed in on the page, so it needs no token.

Mount the generated `<TalvyBrowser />` from `talvy/browser.tsx` once inside the Next.js root layout. It registers compact WebMCP and, on automated browsers, `window.talvy` in `api-only` mode so the DOM stays intact. Use `webMcp={false}` or `browser={false}` to disable either channel. The query parameter `?talvy_ui=human` disables both at mount. Allow the router to serve `/llms.txt`, `/.well-known/talvy.json` and `/.well-known/mcp/server-card.json`.

A browser action returns `result.confirmation.confirmationId`. MCP returns `structuredContent.confirmation.confirmationId`. Link to the server review page. RPC rejects every direct `confirm` call, including calls without an agent header. Only server code may approve or refuse. An agent controlling the signed-in browser can still click buttons. Require separate verification outside that browser for stronger assurance.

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
