import type { Browser } from "playwright";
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

export function parsePageUrl(raw: string): URL {
  const url = URL.canParse(raw) ? new URL(raw) : null;
  if (url === null || (url.protocol !== "http:" && url.protocol !== "https:")) {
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

async function readPage(browser: Browser, url: URL): Promise<PageInspection> {
  const page = await browser.newPage();
  const response = await page.goto(url.href, { waitUntil: "load", timeout: NAVIGATION_TIMEOUT_MS });
  if (response !== null && response.status() >= 400) {
    throw new Error(`the server answered with HTTP ${response.status()}.`);
  }
  // Many apps render and register their tools after load. Pages that keep polling never become idle.
  await page.waitForLoadState("networkidle", { timeout: SETTLE_TIMEOUT_MS }).catch(() => undefined);

  const finalUrl = new URL(page.url());
  const snapshot = await page.locator("body").ariaSnapshot();
  const { webMcpTools, hasTalvySurface } = await page.evaluate(
    async (): Promise<{ readonly webMcpTools: string[] | null; readonly hasTalvySurface: boolean }> => {
      const surface: unknown = Reflect.get(window, "talvy");
      const detectedSurface = typeof surface === "object" && surface !== null;

      if (!window.isSecureContext) {
        return { webMcpTools: [], hasTalvySurface: detectedSurface };
      }

      const navContext: unknown = Reflect.get(navigator, "modelContext");
      const docContext: unknown = Reflect.get(document, "modelContext");
      const hasGetTools = (
        candidate: unknown,
      ): candidate is { readonly getTools: () => Promise<unknown> | unknown } =>
        typeof candidate === "object" &&
        candidate !== null &&
        "getTools" in candidate &&
        typeof candidate.getTools === "function";

      const context = hasGetTools(navContext)
        ? navContext
        : hasGetTools(docContext)
          ? docContext
          : null;
      if (context === null) {
        return { webMcpTools: null, hasTalvySurface: detectedSurface };
      }
      const tools: unknown = await context.getTools();
      const names = Array.isArray(tools)
        ? tools
            .map((tool: unknown) =>
              typeof tool === "object" && tool !== null && "name" in tool
                ? String(tool.name)
                : String(tool),
            )
            .sort()
        : null;
      return { webMcpTools: names, hasTalvySurface: detectedSurface };
    },
  );

  const manifest = await page.request
    .get(new URL(MANIFEST_PATH, finalUrl).href, { timeout: MANIFEST_TIMEOUT_MS })
    .then(async (answer) => (answer.ok() ? manifestSchema.safeParse(await answer.json()) : null))
    .catch(() => null);

  let parsedManifest: PageManifest | null = null;
  if (manifest?.success === true) {
    const { name, transport, endpoints, entities, actions } = manifest.data;
    const hasStaticEndpoints = endpoints.index !== undefined || endpoints.llms !== undefined;
    parsedManifest = {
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
    return await readPage(browser, url);
  } catch (error) {
    const reason = timedOut ? `it took longer than ${timeoutMs / 1000} s.` : describeFailure(error);
    throw new Error(`Could not inspect ${toPublicAddress(url)}: ${reason}`);
  } finally {
    clearTimeout(timer);
    await browser.close().catch(() => undefined);
  }
}
