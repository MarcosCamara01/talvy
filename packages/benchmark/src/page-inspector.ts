import type { Browser } from "playwright";
import { z } from "zod";
import { loadPlaywright } from "./playwright.js";

export interface PageManifest {
  readonly name: string;
  readonly mcpEndpoint: string | null;
  readonly entities: ReadonlyArray<{
    readonly name: string;
    readonly exposedFields: readonly string[];
  }>;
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
  endpoints: z.object({ mcp: z.string().optional() }),
  entities: z.array(z.object({ name: z.string(), exposedFields: z.array(z.string()) })),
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
  const webMcpTools = await page.evaluate(async (): Promise<string[] | null> => {
    if (!window.isSecureContext) {
      return [];
    }
    const context: unknown = Reflect.get(document, "modelContext");
    if (
      typeof context !== "object" ||
      context === null ||
      !("getTools" in context) ||
      typeof context.getTools !== "function"
    ) {
      return null;
    }
    const tools: unknown = await context.getTools();
    return Array.isArray(tools) ? tools.map((tool) => String(tool.name)).sort() : null;
  });

  const manifest = await page.request
    .get(new URL(MANIFEST_PATH, finalUrl).href, { timeout: MANIFEST_TIMEOUT_MS })
    .then(async (answer) => (answer.ok() ? manifestSchema.safeParse(await answer.json()) : null))
    .catch(() => null);

  return {
    url: toPublicAddress(finalUrl),
    title: await page.title(),
    htmlBytes: Buffer.byteLength(await page.content(), "utf8"),
    snapshotChars: snapshot.length,
    interactiveControls: snapshot.match(INTERACTIVE_ROLE_PATTERN)?.length ?? 0,
    webMcpTools,
    manifest:
      manifest?.success === true
        ? {
            name: manifest.data.name,
            mcpEndpoint: manifest.data.endpoints.mcp ?? null,
            entities: manifest.data.entities,
          }
        : null,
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
