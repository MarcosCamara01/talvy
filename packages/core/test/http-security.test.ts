import { describe, expect, it } from "vitest";
import { createTalvyFetchHandler, validateOrigin } from "../src/http.js";
import { ana, openShop } from "./helpers/shop.js";

describe("@talvy/core validateOrigin hardening", () => {
  it("rejects malformed Origin headers containing paths, trailing slashes, queries, fragments, userinfo, or non-HTTP schemes", () => {
    const badOrigins = [
      "http://localhost:3000/",
      "http://localhost:3000/api",
      "http://localhost:3000?a=1",
      "http://localhost:3000#hash",
      "http://user:pass@localhost:3000",
      "ws://localhost:3000",
      "ftp://localhost:3000",
      "javascript:alert(1)",
      "https://localhost:3000",
      "",
      "null",
    ];

    for (const origin of badOrigins) {
      const req = new Request("http://localhost:3000/api/talvy/query", {
        method: "POST",
        headers: { origin },
      });
      expect(validateOrigin(req), `expected Origin "${origin}" to be rejected`).toBe(false);
    }
  });

  it("normalizes trailing slashes in allowedOrigins while rejecting malformed allowedOrigins", () => {
    const req = new Request("http://localhost:3000/api/talvy/query", {
      method: "POST",
      headers: { origin: "https://app.talvy.dev" },
    });

    expect(validateOrigin(req, ["https://app.talvy.dev/"])).toBe(true);
    expect(validateOrigin(req, ["https://app.talvy.dev//"])).toBe(false);
    expect(validateOrigin(req, ["https://app.talvy.dev/subpath"])).toBe(false);
    expect(validateOrigin(req, ["https://user:pass@app.talvy.dev"])).toBe(false);
    expect(validateOrigin(req, ["ws://app.talvy.dev"])).toBe(false);
  });

  it("treats explicit allowedOrigins as an exclusive allowlist to block DNS rebinding while preserving default same-origin fallback", () => {
    const dnsRebindReq = new Request("http://127.0.0.1:3000/api/talvy/query", {
      method: "POST",
      headers: {
        host: "evil.rebind.test:3000",
        origin: "http://evil.rebind.test:3000",
      },
    });
    expect(
      validateOrigin(dnsRebindReq, ["http://127.0.0.1:3000"], { requireOrigin: true }),
    ).toBe(false);
    expect(validateOrigin(dnsRebindReq, ["http://127.0.0.1:3000"])).toBe(false);
    expect(validateOrigin(dnsRebindReq, [])).toBe(false);

    const unlistedOwnOriginReq = new Request("http://127.0.0.1:3000/api/talvy/query", {
      method: "POST",
      headers: { origin: "http://127.0.0.1:3000" },
    });
    expect(validateOrigin(unlistedOwnOriginReq, ["http://127.0.0.1:3000"], { requireOrigin: true })).toBe(true);
    expect(validateOrigin(unlistedOwnOriginReq, ["https://app.talvy.dev"])).toBe(false);
    expect(validateOrigin(unlistedOwnOriginReq, [])).toBe(false);

    const sameOriginRefererReq = new Request("http://127.0.0.1:3000/api/talvy/query", {
      method: "POST",
      headers: {
        host: "evil.rebind.test:3000",
        referer: "http://evil.rebind.test:3000/page",
      },
    });
    expect(validateOrigin(sameOriginRefererReq, ["http://127.0.0.1:3000"])).toBe(false);
    expect(validateOrigin(sameOriginRefererReq, [])).toBe(false);

    const unlistedOwnRefererReq = new Request("http://127.0.0.1:3000/api/talvy/query", {
      method: "POST",
      headers: { referer: "http://127.0.0.1:3000/dashboard" },
    });
    expect(validateOrigin(unlistedOwnRefererReq, ["https://app.talvy.dev"])).toBe(false);
    expect(validateOrigin(unlistedOwnRefererReq, ["http://127.0.0.1:3000"])).toBe(true);

    // Omitting allowedOrigins preserves the server's own origin and Host fallback.
    expect(validateOrigin(unlistedOwnOriginReq)).toBe(true);
    expect(validateOrigin(unlistedOwnRefererReq)).toBe(true);
    expect(validateOrigin(dnsRebindReq)).toBe(true);
  });

  it("handles IPv6 hosts and default ports accurately", () => {
    expect(
      validateOrigin(
        new Request("http://[::1]:3000/api/talvy/query", {
          method: "POST",
          headers: { origin: "http://[::1]:3000" },
        }),
      ),
    ).toBe(true);

    expect(
      validateOrigin(
        new Request("http://[::1]/api/talvy/query", {
          method: "POST",
          headers: { origin: "http://[::1]:80" },
        }),
      ),
    ).toBe(true);

    expect(
      validateOrigin(
        new Request("https://[::1]/api/talvy/query", {
          method: "POST",
          headers: { origin: "https://[::1]:443" },
        }),
      ),
    ).toBe(true);

    expect(
      validateOrigin(
        new Request("http://[::1]:3000/api/talvy/query", {
          method: "POST",
          headers: { origin: "http://[::1]:3001" },
        }),
      ),
    ).toBe(false);
  });

  it("ignores forwarded headers and rejects malformed Host headers", () => {
    const spoofedForwarded = new Request("http://localhost:3000/api/talvy/query", {
      method: "POST",
      headers: {
        origin: "https://evil.example",
        "x-forwarded-host": "evil.example",
        "x-forwarded-proto": "https",
      },
    });
    expect(validateOrigin(spoofedForwarded)).toBe(false);

    const trailingColonHost = new Request("http://localhost:3000/api/talvy/query", {
      method: "POST",
      headers: {
        host: "evil.example:",
        origin: "http://evil.example",
      },
    });
    expect(validateOrigin(trailingColonHost)).toBe(false);

    const commaHost = new Request("http://localhost:3000/api/talvy/query", {
      method: "POST",
      headers: {
        host: "localhost:3000, evil.example",
        origin: "http://evil.example",
      },
    });
    expect(validateOrigin(commaHost)).toBe(false);
  });

  it("validates Referer and Sec-Fetch-Site fail-closed when Origin is absent", () => {
    expect(
      validateOrigin(
        new Request("http://localhost:3000/api/talvy/query", {
          method: "POST",
          headers: { referer: "https://evil.example/csrf.html" },
        }),
      ),
    ).toBe(false);

    expect(
      validateOrigin(
        new Request("http://localhost:3000/api/talvy/query", {
          method: "POST",
          headers: { referer: "not-a-valid-url" },
        }),
      ),
    ).toBe(false);

    const sameOriginReferer = new Request("http://localhost:3000/api/talvy/query", {
      method: "POST",
      headers: { referer: "http://localhost:3000/dashboard" },
    });
    expect(validateOrigin(sameOriginReferer)).toBe(true);
    expect(validateOrigin(sameOriginReferer, undefined, { requireOrigin: true })).toBe(false);

    expect(
      validateOrigin(
        new Request("http://localhost:3000/api/talvy/query", {
          method: "POST",
          headers: { "sec-fetch-site": "cross-site" },
        }),
      ),
    ).toBe(false);
  });

  it("validates Origin on non-POST mutating HTTP methods while allowing safe methods", () => {
    for (const method of ["PUT", "PATCH", "DELETE"]) {
      const foreign = new Request("http://localhost:3000/api/talvy/action", {
        method,
        headers: { origin: "https://evil.example" },
      });
      expect(validateOrigin(foreign), `expected ${method} with foreign Origin to fail`).toBe(false);
    }

    for (const method of ["GET", "HEAD", "OPTIONS"]) {
      const safe = new Request("http://localhost:3000/api/talvy/state", {
        method,
        headers: { origin: "https://evil.example" },
      });
      expect(validateOrigin(safe), `expected ${method} to pass`).toBe(true);
    }
  });

  it("rejects cross-site Sec-Fetch-Site, foreign Referer, and malformed Origin in createTalvyFetchHandler", async () => {
    const { runtime } = openShop();
    const handler = createTalvyFetchHandler({
      runtime,
      getContext: () => ana,
    });

    const cases: readonly Record<string, string>[] = [
      { "content-type": "application/json", "sec-fetch-site": "cross-site" },
      { "content-type": "application/json", referer: "https://evil.example/page" },
      { "content-type": "application/json", origin: "http://localhost:3000/subpath" },
    ];

    for (const headers of cases) {
      const res = await handler(
        new Request("http://localhost:3000/api/talvy/query", {
          method: "POST",
          headers,
          body: JSON.stringify({ entity: "orders" }),
        }),
      );
      expect(res.status).toBe(403);
    }
  });

  it("enforces Content-Type: application/json on JSON POST routes with 415 and returns null body on HEAD reads", async () => {
    const { runtime } = openShop();
    const handler = createTalvyFetchHandler({
      runtime,
      getContext: () => ana,
    });

    for (const contentType of [
      "text/plain",
      "text/plain; charset=utf-8",
      "application/x-www-form-urlencoded",
      "application/json; charset=latin1",
    ]) {
      const res = await handler(
        new Request("http://localhost:3000/api/talvy/query", {
          method: "POST",
          headers: { "content-type": contentType, origin: "http://localhost:3000" },
          body: JSON.stringify({ entity: "orders" }),
        }),
      );
      expect(res.status, `expected ${contentType} to return 415`).toBe(415);
    }

    const validCharsetRes = await handler(
      new Request("http://localhost:3000/api/talvy/query", {
        method: "POST",
        headers: {
          "content-type": "Application/JSON; Charset=UTF-8",
          origin: "http://localhost:3000",
        },
        body: JSON.stringify({ entity: "orders" }),
      }),
    );
    expect(validCharsetRes.status).toBe(200);

    for (const route of ["state", "ui-state"]) {
      const headRes = await handler(
        new Request(`http://localhost:3000/api/talvy/${route}`, { method: "HEAD" }),
      );
      expect(headRes.status).toBe(200);
      expect(headRes.body).toBeNull();
      expect(await headRes.text()).toBe("");
    }
  });
});
