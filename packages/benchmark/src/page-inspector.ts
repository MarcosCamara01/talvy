import type { APIRequest, Browser, BrowserContext, CDPSession } from "playwright";
import { z } from "zod";
import { loadPlaywright } from "./playwright.js";

export interface PageManifestEndpoints {
  readonly mcp?: string;
  readonly index?: string;
  readonly llms?: string;
}

export interface PageManifestAction {
  readonly name: string;
  readonly description?: string;
}

export interface PageManifest {
  readonly name: string;
  readonly transport?: "rpc" | "static" | "client";
  readonly mcpEndpoint: string | null;
  readonly endpoints?: PageManifestEndpoints;
  readonly entities: ReadonlyArray<{
    readonly name: string;
    readonly exposedFields: readonly string[];
  }>;
  readonly actions?: readonly PageManifestAction[];
}

export interface PageInspection {
  /** Where the page ended up after redirects, without credentials, query or hash. */
  readonly url: string;
  readonly title: string;
  /** Size of the rendered document, which is what an agent that reads HTML receives. */
  readonly htmlBytes: number;
  /** Characters of the accessibility snapshot, which is what most browser agents read. */
  readonly snapshotChars: number;
  readonly interactiveControls: number;
  /** The tools this page offers to agents, or null when the installed browser has no WebMCP to ask. */
  readonly webMcpTools: readonly string[] | null;
  /** True when the page exposes a `window.talvy` browser agent surface. */
  readonly hasTalvySurface?: boolean;
  readonly manifest: PageManifest | null;
}

export interface InspectPageOptions {
  readonly url: string;
  /** Limit for the whole inspection. The browser is closed when it runs out. */
  readonly timeoutMs?: number;
}

const DEFAULT_TIMEOUT_MS = 45_000;
const NAVIGATION_TIMEOUT_MS = 20_000;
const SETTLE_TIMEOUT_MS = 3_000;
const MANIFEST_TIMEOUT_MS = 5_000;
const MANIFEST_PATH = "/.well-known/talvy.json";
const MAX_NAVIGATION_REDIRECTS = 5;
const MAX_MANIFEST_REDIRECTS = 3;
const MAX_MANIFEST_BYTES = 512 * 1024;
const REDIRECT_STATUS_CODES = new Set([301, 302, 303, 307, 308]);

/** WebMCP is in an origin trial, for scripts and for forms. Browsers that do not know these names ignore them. */
const BROWSER_ARGS = ["--enable-blink-features=WebMCP,DeclarativeWebMCP"];

const INTERACTIVE_ROLE_PATTERN =
  /^\s*- ['"]?(?:button|checkbox|combobox|link|listbox|menuitem|menuitemcheckbox|menuitemradio|radio|searchbox|slider|spinbutton|switch|tab|textbox)\b/gm;

const manifestSchema = z.object({
  name: z.string(),
  transport: z.enum(["rpc", "static", "client"]).optional(),
  endpoints: z.object({
    mcp: z.string().optional(),
    index: z.string().optional(),
    llms: z.string().optional(),
  }),
  entities: z.array(z.object({ name: z.string(), exposedFields: z.array(z.string()) })),
  actions: z
    .array(
      z.object({
        name: z.string(),
        description: z.string().optional(),
      }),
    )
    .optional(),
});

function isHttpProtocol(url: URL): boolean {
  return url.protocol === "http:" || url.protocol === "https:";
}

export function parsePageUrl(raw: string): URL {
  const url = URL.canParse(raw) ? new URL(raw) : null;
  if (url === null || !isHttpProtocol(url)) {
    throw new Error(`Invalid page address "${raw}": it must start with http:// or https://.`);
  }
  return url;
}

function toPublicAddress(url: URL): string {
  return `${url.origin}${url.pathname}`;
}

function describeFailure(error: unknown): string {
  const [firstLine = ""] = (error instanceof Error ? error.message : String(error)).split("\n");
  // Playwright repeats the full address, which can hold credentials or tokens.
  return firstLine.replace(/\s+at\s+https?:\S+/g, "");
}

function hasHeader(headers: Readonly<Record<string, string>>, name: string): boolean {
  const target = name.toLowerCase();
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === target && value.trim() !== "") {
      return true;
    }
  }
  return false;
}

function normalizeHost(host: string): string {
  return host.toLowerCase().replace(/^\[|\]$/g, "");
}

function cookieAppliesToOrigin(
  cookie: { readonly domain: string; readonly secure: boolean },
  targetUrl: URL,
): boolean {
  const targetHost = normalizeHost(targetUrl.hostname);
  const rawDomain = normalizeHost(cookie.domain);
  const domainMatches = rawDomain.startsWith(".")
    ? targetHost === rawDomain.slice(1) || targetHost.endsWith(rawDomain)
    : targetHost === rawDomain;
  if (!domainMatches) {
    return false;
  }
  if (!cookie.secure) {
    return true;
  }
  return (
    targetUrl.protocol === "https:" ||
    targetHost === "localhost" ||
    targetHost.endsWith(".localhost") ||
    targetHost === "127.0.0.1" ||
    targetHost === "::1"
  );
}

async function hasCookiesForTarget(context: BrowserContext, targetUrl: URL): Promise<boolean> {
  const allCookies = await context.cookies();
  if (allCookies.length === 0) {
    return false;
  }
  if (allCookies.some((cookie) => cookieAppliesToOrigin(cookie, targetUrl))) {
    return true;
  }
  const directCookies = await context.cookies([targetUrl.href]);
  return directCookies.length > 0;
}

async function attachNavigationGuard(
  cdp: CDPSession,
  context: BrowserContext,
  initialUrl: URL,
): Promise<{ readonly getFailure: () => string | null }> {
  const { frameTree } = await cdp.send("Page.getFrameTree");
  const mainFrameId = frameTree.frame.id;

  let currentOrigin = initialUrl.origin;
  let hasCredentials = initialUrl.username !== "" || initialUrl.password !== "";
  let hasStartedMainRequest = false;
  let redirectCount = 0;
  let navigationFailure: string | null = null;

  const setFailure = (reason: string): void => {
    if (navigationFailure === null) {
      navigationFailure = reason;
    }
  };

  cdp.on("Fetch.requestPaused", (event) => {
    void (async () => {
      const isResponseStage =
        event.responseStatusCode !== undefined || event.responseErrorReason !== undefined;

      const continuePaused = async (): Promise<void> => {
        if (!isResponseStage) {
          await cdp.send("Fetch.continueRequest", { requestId: event.requestId });
          return;
        }
        if (event.responseErrorReason !== undefined) {
          await cdp.send("Fetch.failRequest", {
            requestId: event.requestId,
            errorReason: event.responseErrorReason,
          });
          return;
        }
        await cdp.send("Fetch.continueResponse", { requestId: event.requestId });
      };

      const block = async (reason: string): Promise<void> => {
        setFailure(reason);
        await cdp.send("Fetch.failRequest", {
          requestId: event.requestId,
          errorReason: "BlockedByClient",
        });
      };

      try {
        if (event.frameId !== mainFrameId) {
          await continuePaused();
          return;
        }
        if (navigationFailure !== null) {
          await block(navigationFailure);
          return;
        }

        if (!isResponseStage) {
          const reqUrl = URL.canParse(event.request.url) ? new URL(event.request.url) : null;
          if (reqUrl === null || !isHttpProtocol(reqUrl)) {
            await block(`refused navigation to unsupported URL scheme "${reqUrl?.protocol ?? "unknown"}".`);
            return;
          }
          if (hasHeader(event.request.headers, "authorization")) {
            hasCredentials = true;
          }
          if (!hasStartedMainRequest) {
            hasStartedMainRequest = true;
            currentOrigin = reqUrl.origin;
            await continuePaused();
            return;
          }
          if (event.redirectedRequestId === undefined) {
            redirectCount += 1;
            if (redirectCount > MAX_NAVIGATION_REDIRECTS) {
              await block(`too many navigation redirects (limit: ${MAX_NAVIGATION_REDIRECTS}).`);
              return;
            }
          }
          if (reqUrl.origin !== currentOrigin) {
            if (hasCredentials || reqUrl.username !== "" || reqUrl.password !== "") {
              await block("refused cross-origin redirect carrying credentials.");
              return;
            }
            if (
              hasHeader(event.request.headers, "cookie") ||
              (await hasCookiesForTarget(context, reqUrl))
            ) {
              await block("refused cross-origin redirect carrying cookies.");
              return;
            }
          }
          currentOrigin = reqUrl.origin;
          await continuePaused();
          return;
        }

        if (
          event.responseErrorReason !== undefined ||
          event.responseStatusCode === undefined ||
          !REDIRECT_STATUS_CODES.has(event.responseStatusCode)
        ) {
          await continuePaused();
          return;
        }

        const locationHeaders = (event.responseHeaders ?? []).filter(
          (header) => header.name.toLowerCase() === "location",
        );
        if (locationHeaders.length === 0) {
          await continuePaused();
          return;
        }
        if (locationHeaders.length > 1) {
          await block("refused redirect with ambiguous Location headers.");
          return;
        }
        const rawLocation = locationHeaders[0]?.value.trim() ?? "";
        if (rawLocation === "") {
          await continuePaused();
          return;
        }

        const reqUrl = URL.canParse(event.request.url) ? new URL(event.request.url) : null;
        if (reqUrl === null || !isHttpProtocol(reqUrl)) {
          await block(`refused navigation to unsupported URL scheme "${reqUrl?.protocol ?? "unknown"}".`);
          return;
        }
        // Strip userinfo from the resolution base so relative redirects do not look like newly injected credentials.
        const cleanBase = new URL(`${reqUrl.origin}${reqUrl.pathname}${reqUrl.search}`);
        const targetUrl = URL.canParse(rawLocation, cleanBase) ? new URL(rawLocation, cleanBase) : null;
        if (targetUrl === null) {
          await block("refused redirect with invalid Location header.");
          return;
        }
        if (!isHttpProtocol(targetUrl)) {
          await block(`refused redirect to unsupported URL scheme "${targetUrl.protocol}".`);
          return;
        }

        redirectCount += 1;
        if (redirectCount > MAX_NAVIGATION_REDIRECTS) {
          await block(`too many navigation redirects (limit: ${MAX_NAVIGATION_REDIRECTS}).`);
          return;
        }

        if (
          targetUrl.username !== "" ||
          targetUrl.password !== "" ||
          hasHeader(event.request.headers, "authorization")
        ) {
          hasCredentials = true;
        }

        if (targetUrl.origin !== reqUrl.origin) {
          if (hasCredentials) {
            await block("refused cross-origin redirect carrying credentials.");
            return;
          }
          if (await hasCookiesForTarget(context, targetUrl)) {
            await block("refused cross-origin redirect carrying cookies.");
            return;
          }
        }

        await continuePaused();
      } catch {
        setFailure("failed to verify navigation redirect.");
        await cdp
          .send("Fetch.failRequest", {
            requestId: event.requestId,
            errorReason: "BlockedByClient",
          })
          .catch(() => undefined);
      }
    })().catch(() => undefined);
  });

  await cdp.send("Fetch.enable", {
    patterns: [
      { resourceType: "Document", requestStage: "Request" },
      { resourceType: "Document", requestStage: "Response" },
    ],
  });

  return { getFailure: () => navigationFailure };
}

function toPageManifest(data: z.infer<typeof manifestSchema>): PageManifest {
  const { name, transport, endpoints, entities, actions } = data;
  const hasStaticEndpoints = endpoints.index !== undefined || endpoints.llms !== undefined;
  return {
    name,
    mcpEndpoint: endpoints.mcp ?? null,
    entities,
    ...(transport !== undefined ? { transport } : {}),
    ...(hasStaticEndpoints
      ? {
          endpoints: {
            ...(endpoints.mcp !== undefined ? { mcp: endpoints.mcp } : {}),
            ...(endpoints.index !== undefined ? { index: endpoints.index } : {}),
            ...(endpoints.llms !== undefined ? { llms: endpoints.llms } : {}),
          },
        }
      : {}),
    ...(actions !== undefined
      ? {
          actions: actions.map((action) => ({
            name: action.name,
            ...(action.description !== undefined ? { description: action.description } : {}),
          })),
        }
      : {}),
  };
}

async function fetchManifest(
  apiRequest: APIRequest,
  pageOrigin: string,
): Promise<PageManifest | null> {
  const requestContext = await apiRequest.newContext();
  try {
    let currentUrl = new URL(MANIFEST_PATH, pageOrigin);
    const deadline = Date.now() + MANIFEST_TIMEOUT_MS;

    for (let redirectCount = 0; ; redirectCount += 1) {
      const remainingMs = deadline - Date.now();
      if (remainingMs <= 0) {
        return null;
      }

      const response = await requestContext.get(currentUrl.href, {
        maxRedirects: 0,
        timeout: remainingMs,
      });

      try {
        const status = response.status();
        if (REDIRECT_STATUS_CODES.has(status)) {
          if (redirectCount >= MAX_MANIFEST_REDIRECTS) {
            return null;
          }
          const locationHeaders = response
            .headersArray()
            .filter((header) => header.name.toLowerCase() === "location");
          if (locationHeaders.length !== 1) {
            return null;
          }
          const rawLocation = locationHeaders[0]?.value.trim() ?? "";
          if (rawLocation === "") {
            return null;
          }
          const nextUrl = URL.canParse(rawLocation, currentUrl)
            ? new URL(rawLocation, currentUrl)
            : null;
          if (
            nextUrl === null ||
            !isHttpProtocol(nextUrl) ||
            nextUrl.origin !== pageOrigin ||
            nextUrl.username !== "" ||
            nextUrl.password !== ""
          ) {
            return null;
          }
          await requestContext.clearCookies();
          currentUrl = nextUrl;
          continue;
        }

        if (!response.ok()) {
          return null;
        }
        const responseUrl = URL.canParse(response.url()) ? new URL(response.url()) : null;
        if (responseUrl === null || !isHttpProtocol(responseUrl) || responseUrl.origin !== pageOrigin) {
          return null;
        }
        const declaredLength = response.headers()["content-length"];
        if (declaredLength !== undefined) {
          const parsedLength = Number(declaredLength);
          if (Number.isFinite(parsedLength) && parsedLength > MAX_MANIFEST_BYTES) {
            return null;
          }
        }
        const body = await response.body();
        if (body.byteLength > MAX_MANIFEST_BYTES) {
          return null;
        }
        const parsedJson: unknown = JSON.parse(body.toString("utf8"));
        const validated = manifestSchema.safeParse(parsedJson);
        return validated.success ? toPageManifest(validated.data) : null;
      } finally {
        await response.dispose().catch(() => undefined);
      }
    }
  } catch {
    return null;
  } finally {
    await requestContext.dispose().catch(() => undefined);
  }
}

async function readPage(
  browser: Browser,
  apiRequest: APIRequest,
  url: URL,
): Promise<PageInspection> {
  const context = await browser.newContext();
  let cdp: CDPSession | null = null;
  try {
    const page = await context.newPage();
    cdp = await context.newCDPSession(page);
    const guard = await attachNavigationGuard(cdp, context, url);

    let response;
    try {
      response = await page.goto(url.href, { waitUntil: "load", timeout: NAVIGATION_TIMEOUT_MS });
    } catch (error) {
      const blockedReason = guard.getFailure();
      if (blockedReason !== null) {
        throw new Error(blockedReason);
      }
      throw error;
    }

    const blockedAfterGoto = guard.getFailure();
    if (blockedAfterGoto !== null) {
      throw new Error(blockedAfterGoto);
    }
    if (response !== null && response.status() >= 400) {
      throw new Error(`the server answered with HTTP ${response.status()}.`);
    }
    // Many apps render and register their tools after load. Pages that keep polling never become idle.
    await page.waitForLoadState("networkidle", { timeout: SETTLE_TIMEOUT_MS }).catch(() => undefined);

    const blockedAfterSettle = guard.getFailure();
    if (blockedAfterSettle !== null) {
      throw new Error(blockedAfterSettle);
    }

    const rawFinalUrl = page.url();
    const finalUrl = URL.canParse(rawFinalUrl) ? new URL(rawFinalUrl) : null;
    if (finalUrl === null || !isHttpProtocol(finalUrl)) {
      throw new Error(
        `refused page with unsupported URL scheme "${finalUrl?.protocol ?? "unknown"}".`,
      );
    }

    const snapshot = await page.locator("body").ariaSnapshot();
    const { webMcpTools, hasTalvySurface } = await page.evaluate(
      async (): Promise<{
        readonly webMcpTools: string[] | null;
        readonly hasTalvySurface: boolean;
      }> => {
        const isDomClobber = (candidate: unknown): boolean => {
          if (typeof candidate !== "object" || candidate === null) {
            return false;
          }
          try {
            if (
              candidate === window ||
              (typeof Node === "function" && candidate instanceof Node) ||
              (typeof HTMLCollection === "function" && candidate instanceof HTMLCollection) ||
              (typeof Window === "function" && candidate instanceof Window)
            ) {
              return true;
            }
            return Reflect.get(candidate, "window") === candidate;
          } catch {
            return true;
          }
        };

        const detectTalvySurface = (): boolean => {
          try {
            const surface: unknown = Reflect.get(window, "talvy");
            if (typeof surface !== "object" || surface === null || isDomClobber(surface)) {
              return false;
            }
            return (["query", "act", "describe"] as const).some((method) => {
              try {
                return typeof Reflect.get(surface, method) === "function";
              } catch {
                return false;
              }
            });
          } catch {
            return false;
          }
        };

        const detectedSurface = detectTalvySurface();

        if (!window.isSecureContext) {
          return { webMcpTools: [], hasTalvySurface: detectedSurface };
        }

        const hasGetTools = (
          candidate: unknown,
        ): candidate is { readonly getTools: () => Promise<unknown> | unknown } => {
          if (typeof candidate !== "object" || candidate === null || isDomClobber(candidate)) {
            return false;
          }
          try {
            return typeof Reflect.get(candidate, "getTools") === "function";
          } catch {
            return false;
          }
        };

        const readNavigatorModelContext = (): unknown => {
          try {
            const candidate: unknown = Reflect.get(navigator, "modelContext");
            return isDomClobber(candidate) ? null : candidate;
          } catch {
            return null;
          }
        };

        const readDocumentModelContext = (): unknown => {
          try {
            const descriptor = Object.getOwnPropertyDescriptor(Document.prototype, "modelContext");
            if (descriptor?.get !== undefined) {
              return descriptor.get.call(document);
            }
            const candidate: unknown = Reflect.get(document, "modelContext");
            return isDomClobber(candidate) ? null : candidate;
          } catch {
            return null;
          }
        };

        const navContext = readNavigatorModelContext();
        const docContext = readDocumentModelContext();
        const modelContext = hasGetTools(navContext)
          ? navContext
          : hasGetTools(docContext)
            ? docContext
            : null;
        if (modelContext === null) {
          return { webMcpTools: null, hasTalvySurface: detectedSurface };
        }
        try {
          const tools: unknown = await modelContext.getTools();
          const names = Array.isArray(tools)
            ? tools
                .map((tool: unknown) => {
                  if (typeof tool === "object" && tool !== null && "name" in tool) {
                    return String(Reflect.get(tool, "name"));
                  }
                  return String(tool);
                })
                .sort()
            : null;
          return { webMcpTools: names, hasTalvySurface: detectedSurface };
        } catch {
          return { webMcpTools: null, hasTalvySurface: detectedSurface };
        }
      },
    );

    const parsedManifest = await fetchManifest(apiRequest, finalUrl.origin);

    return {
      url: toPublicAddress(finalUrl),
      title: await page.title(),
      htmlBytes: Buffer.byteLength(await page.content(), "utf8"),
      snapshotChars: snapshot.length,
      interactiveControls: snapshot.match(INTERACTIVE_ROLE_PATTERN)?.length ?? 0,
      webMcpTools,
      hasTalvySurface,
      manifest: parsedManifest,
    };
  } finally {
    await cdp?.send("Fetch.disable").catch(() => undefined);
    await cdp?.detach().catch(() => undefined);
    await context.close().catch(() => undefined);
  }
}

/** Opens a page in a headless browser and measures what an agent would have to read to use it. */
export async function inspectPage(options: InspectPageOptions): Promise<PageInspection> {
  const url = parsePageUrl(options.url);
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const playwright = await loadPlaywright("the live page audit");

  let browser: Browser;
  try {
    browser = await playwright.chromium.launch({ headless: true, args: BROWSER_ARGS });
  } catch (error) {
    throw new Error(
      `Could not start Chromium. Run "npx playwright install chromium" and try again. (${describeFailure(error)})`,
    );
  }

  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    // Closing the browser rejects whatever is still waiting on it.
    void browser.close().catch(() => undefined);
  }, timeoutMs);

  try {
    return await readPage(browser, playwright.request, url);
  } catch (error) {
    const reason = timedOut ? `it took longer than ${timeoutMs / 1000} s.` : describeFailure(error);
    throw new Error(`Could not inspect ${toPublicAddress(url)}: ${reason}`);
  } finally {
    clearTimeout(timer);
    await browser.close().catch(() => undefined);
  }
}
