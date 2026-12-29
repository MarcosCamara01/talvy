import { createClient } from "@libsql/client";
import { UnauthorizedError, type OAuthClientProvider } from "@modelcontextprotocol/sdk/client/auth.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { createTalvyRuntime, defineAction, TalvyError, type ActionRisk } from "@talvy/core";
import { createDrizzleSessionStore, drizzleEntity } from "@talvy/drizzle";
import { drizzle } from "drizzle-orm/libsql";
import { integer, sqliteTable } from "drizzle-orm/sqlite-core";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { createTalvyMcpHttpHandler } from "../src/index.js";

const MCP_URL = "https://shop.test/api/mcp";
// Not one of the paths that clients try on their own, so they only find it through the challenge.
const METADATA_URL = "https://shop.test/sign-in/mcp.json";
const ISSUER = "https://auth.test";
const ana = { tenantId: "acme", userId: "ana", sessionId: "mcp", roles: [] };

// Listing tools and refusing a request don't read from it.
const db = drizzle(createClient({ url: ":memory:" }));

function createProducts(name: string, risks: readonly ActionRisk[]) {
  return drizzleEntity({
    name,
    db,
    table: sqliteTable("products", { id: integer("id").primaryKey() }),
    schema: z.object({ id: z.number() }),
    expose: ["id"],
    actions: Object.fromEntries(
      risks.map((risk) => [risk, defineAction({ risk, params: {}, authorize: () => true, execute: async () => ({}) })]),
    ),
  });
}

const runtime = createTalvyRuntime({
  entities: [createProducts("drafts", ["reversible"]), createProducts("products", ["reversible", "irreversible"])],
  store: createDrizzleSessionStore(db),
});

const createHandler = (getContext: Parameters<typeof createTalvyMcpHttpHandler>[0]["getContext"]) =>
  createTalvyMcpHttpHandler({
    name: "shop",
    version: "1.0.0",
    runtime,
    getContext,
    resourceMetadataUrl: METADATA_URL,
  });

/** A sign-in server that accepts everyone, next to the MCP route of a shop that only accepts its tokens. */
function createNetwork() {
  const requests: string[] = [];
  const shop = createHandler((req) => (req.headers.get("authorization") === "Bearer anas-token" ? ana : null));
  const routes: Readonly<Record<string, (req: Request) => Promise<Response> | Response>> = {
    [MCP_URL]: shop,
    [METADATA_URL]: () => Response.json({ resource: MCP_URL, authorization_servers: [ISSUER] }),
    [`${ISSUER}/.well-known/oauth-authorization-server`]: () =>
      Response.json({
        issuer: ISSUER,
        authorization_endpoint: `${ISSUER}/authorize`,
        token_endpoint: `${ISSUER}/token`,
        registration_endpoint: `${ISSUER}/register`,
        response_types_supported: ["code"],
        code_challenge_methods_supported: ["S256"],
        token_endpoint_auth_methods_supported: ["none"],
      }),
    [`${ISSUER}/register`]: async (req) =>
      Response.json({ ...z.looseObject({}).parse(await req.json()), client_id: "chat" }, { status: 201 }),
    [`${ISSUER}/token`]: async (req) => {
      const form = new URLSearchParams(await req.text());
      return form.get("code") === "anas-code" && form.has("code_verifier") && form.get("resource") === MCP_URL
        ? Response.json({ access_token: "anas-token", token_type: "Bearer" })
        : Response.json({ error: "invalid_grant" }, { status: 400 });
    },
  };
  const fetch = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const req = new Request(input, init);
    requests.push(req.url);
    return (await routes[req.url]?.(req)) ?? new Response(null, { status: 404 });
  };
  return { fetch, requests };
}

function createSignIn() {
  let client: Awaited<ReturnType<OAuthClientProvider["clientInformation"]>>;
  let tokens: Awaited<ReturnType<OAuthClientProvider["tokens"]>>;
  let verifier = "";
  const visited: URL[] = [];
  const provider: OAuthClientProvider = {
    redirectUrl: "https://chat.test/callback",
    clientMetadata: { redirect_uris: ["https://chat.test/callback"], token_endpoint_auth_method: "none" },
    clientInformation: () => client,
    saveClientInformation: (saved) => void (client = saved),
    tokens: () => tokens,
    saveTokens: (saved) => void (tokens = saved),
    redirectToAuthorization: (url) => void visited.push(url),
    saveCodeVerifier: (saved) => void (verifier = saved),
    codeVerifier: () => verifier,
  };
  return { provider, visited };
}

describe("MCP clients that sign people in, such as ChatGPT", () => {
  it("find the sign-in from the 401 and read as the person who signed in", async () => {
    const { fetch, requests } = createNetwork();
    const { provider, visited } = createSignIn();
    const open = () => new StreamableHTTPClientTransport(new URL(MCP_URL), { authProvider: provider, fetch });
    const createChat = () => new Client({ name: "chat", version: "1.0.0" });

    const signedOut = open();
    await expect(createChat().connect(signedOut)).rejects.toThrow(UnauthorizedError);
    expect(requests.slice(0, 2)).toEqual([MCP_URL, METADATA_URL]);
    expect(visited.map((url) => [url.origin, url.searchParams.get("resource")])).toEqual([[ISSUER, MCP_URL]]);

    await signedOut.finishAuth("anas-code");
    const chat = createChat();
    await chat.connect(open());
    expect((await chat.listTools()).tools.map((tool) => tool.name)).toContain("talvy_query");
    await chat.close();
  });

  it("get the same challenge when the app rejects a token itself", async () => {
    const handler = createHandler(() => {
      throw new TalvyError("UNAUTHORIZED", "The token expired");
    });
    const response = await handler(new Request(MCP_URL, { method: "POST" }));

    expect(response.status).toBe(401);
    expect(response.headers.get("www-authenticate")).toBe(`Bearer resource_metadata="${METADATA_URL}"`);
  });

  it("get no challenge for other errors", async () => {
    const handler = createHandler(() => {
      throw new TalvyError("FORBIDDEN", "This plan has no API access");
    });
    const response = await handler(new Request(MCP_URL, { method: "POST" }));

    expect(response.status).toBe(403);
    expect(response.headers.has("www-authenticate")).toBe(false);
  });

  it("know which tools only read and which can destroy something", async () => {
    const handler = createHandler(() => ana);
    const chat = new Client({ name: "chat", version: "1.0.0" });
    const transport = new StreamableHTTPClientTransport(new URL(MCP_URL), {
      fetch: (input, init) => handler(new Request(input, init)),
    });
    await chat.connect(transport);
    const { tools } = await chat.listTools();
    await chat.close();

    const reads = { readOnlyHint: true, openWorldHint: false };
    const reversible = { readOnlyHint: false, destructiveHint: false };
    const irreversible = { readOnlyHint: false, destructiveHint: true };
    expect(Object.fromEntries(tools.map((tool) => [tool.name, tool.annotations]))).toEqual({
      talvy_query: reads,
      talvy_act: irreversible,
      talvy_check: reads,
    });

    const entityRuntime = createTalvyRuntime({
      entities: [createProducts("drafts", ["reversible"]), createProducts("products", ["reversible", "irreversible"])],
      store: createDrizzleSessionStore(db),
      toolMode: "entity",
    });
    const entityHandler = createTalvyMcpHttpHandler({
      name: "shop-entity",
      version: "1.0.0",
      runtime: entityRuntime,
      getContext: () => ana,
      resourceMetadataUrl: METADATA_URL,
    });
    const entityChat = new Client({ name: "chat", version: "1.0.0" });
    await entityChat.connect(
      new StreamableHTTPClientTransport(new URL(MCP_URL), {
        fetch: (input, init) => entityHandler(new Request(input, init)),
      }),
    );
    const { tools: entityTools } = await entityChat.listTools();
    await entityChat.close();
    expect(Object.fromEntries(entityTools.map((tool) => [tool.name, tool.annotations]))).toEqual({
      drafts_select: reads,
      drafts_act: reversible,
      products_select: reads,
      products_act: irreversible,
      talvy_check: reads,
    });
  });

  it("rejects unsafe resourceMetadataUrl values eagerly to prevent WWW-Authenticate injection", () => {
    for (const bad of [
      'https://shop.test/meta"\r\nX-Injected: true',
      'https://shop.test/meta" evil',
      "javascript:alert(1)",
      "//evil.test/meta.json",
    ]) {
      expect(
        () =>
          createTalvyMcpHttpHandler({
            name: "shop",
            version: "1.0.0",
            runtime,
            getContext: () => null,
            resourceMetadataUrl: bad,
          }),
        `expected unsafe resourceMetadataUrl "${bad}" to throw`,
      ).toThrow();
    }
  });

  it("supports RFC 6750 Bearer challenges and invalid_token errors on rejected credentials", async () => {
    const withMetadata = createHandler(() => null);
    const badMetaRes = await withMetadata(
      new Request(MCP_URL, {
        method: "POST",
        headers: { authorization: "Bearer expired-token" },
      }),
    );
    expect(badMetaRes.status).toBe(401);
    expect(badMetaRes.headers.get("www-authenticate")).toBe(
      `Bearer resource_metadata="${METADATA_URL}", error="invalid_token"`,
    );
    expect(badMetaRes.headers.get("cache-control")).toBe("no-store");

    const plainBearer = createTalvyMcpHttpHandler({
      name: "shop",
      version: "1.0.0",
      runtime,
      getContext: (req) => {
        if (req.headers.get("x-deny") === "1") {
          throw new TalvyError("FORBIDDEN", "Access denied");
        }
        return null;
      },
      bearerChallenge: true,
    });

    const missingCreds = await plainBearer(new Request(MCP_URL, { method: "POST" }));
    expect(missingCreds.status).toBe(401);
    expect(missingCreds.headers.get("www-authenticate")).toBe("Bearer");
    expect(missingCreds.headers.get("cache-control")).toBe("no-store");

    const rejectedCreds = await plainBearer(
      new Request(MCP_URL, {
        method: "POST",
        headers: { authorization: "Bearer revoked-token" },
      }),
    );
    expect(rejectedCreds.status).toBe(401);
    expect(rejectedCreds.headers.get("www-authenticate")).toBe('Bearer error="invalid_token"');
    expect(rejectedCreds.headers.get("cache-control")).toBe("no-store");

    const basicCreds = await plainBearer(
      new Request(MCP_URL, {
        method: "POST",
        headers: { authorization: "Basic dXNlcjpwYXNz" },
      }),
    );
    expect(basicCreds.status).toBe(401);
    expect(basicCreds.headers.get("www-authenticate")).toBe("Bearer");

    const forbidden = await plainBearer(
      new Request(MCP_URL, {
        method: "POST",
        headers: { "x-deny": "1" },
      }),
    );
    expect(forbidden.status).toBe(403);
    expect(forbidden.headers.has("www-authenticate")).toBe(false);

    const noChallenge = createTalvyMcpHttpHandler({
      name: "shop",
      version: "1.0.0",
      runtime,
      getContext: () => null,
    });
    const noChallengeRes = await noChallenge(new Request(MCP_URL, { method: "POST" }));
    expect(noChallengeRes.status).toBe(401);
    expect(noChallengeRes.headers.has("www-authenticate")).toBe(false);
  });
});
