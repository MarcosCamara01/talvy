import { jsonSchema, tool, type JSONSchema7, type ToolSet } from "ai";
import type { Browser, BrowserContext, Page, Request } from "playwright";
import { z } from "zod";
import { loadPlaywright } from "./playwright.js";
import type { BenchmarkToolCallLog, BenchmarkToolkit } from "./types.js";

export interface BrowserToolkitOptions {
  readonly appUrl: string;
  readonly cookieHeader?: string;
  readonly headless?: boolean;
  readonly viewport?: {
    readonly width: number;
    readonly height: number;
  };
}

export interface BrowserControlOption {
  readonly value: string;
  readonly label: string;
  readonly selected: boolean;
}

export interface BrowserControlDescriptor {
  readonly ref: string;
  readonly tag: string;
  readonly type?: string;
  readonly name?: string;
  readonly label?: string;
  readonly text?: string;
  readonly value?: string;
  readonly redacted?: boolean;
  readonly checked?: boolean;
  readonly disabled?: boolean;
  readonly href?: string;
  readonly options?: readonly BrowserControlOption[];
}

export interface BrowserPageSnapshot {
  readonly url: string;
  readonly title: string;
  readonly headings: readonly string[];
  readonly text: string;
  readonly controls: readonly BrowserControlDescriptor[];
}

export interface BrowserActionErrorResult {
  readonly error: string;
  readonly snapshot: BrowserPageSnapshot;
}

export type BrowserToolResult = BrowserPageSnapshot | BrowserActionErrorResult;

const MAX_SNAPSHOT_TEXT_CHARS = 8_000;
const BROWSER_ACTION_TIMEOUT_MS = 3_000;
/** A page counts as settled after this long without requests. */
const QUIET_MS = 150;
const MAX_SETTLE_MS = 5_000;

function isBrowserActionErrorResult(
  value: BrowserToolResult,
): value is BrowserActionErrorResult {
  return "error" in value && typeof value.error === "string";
}

const refPattern = /^e\d+$/;

const fillArgsSchema = z.object({
  ref: z.string().regex(refPattern, "ref must match e<number>"),
  value: z.string(),
  submit: z.boolean().optional(),
});

const selectArgsSchema = z.object({
  ref: z.string().regex(refPattern, "ref must match e<number>"),
  value: z.string(),
});

const checkArgsSchema = z.object({
  ref: z.string().regex(refPattern, "ref must match e<number>"),
  checked: z.boolean().optional(),
});

const clickArgsSchema = z.object({
  ref: z.string().regex(refPattern, "ref must match e<number>"),
});

/**
 * A control keeps its ref from one snapshot to the next while it is the same element with the same name.
 * Any other control gets a number that was never used before, so an old ref can't reach something else.
 */
async function capturePageSnapshot(
  page: Page,
  refStartCounter: number,
  previousControls: readonly BrowserControlDescriptor[],
): Promise<{ readonly snapshot: BrowserPageSnapshot; readonly nextCounter: number }> {
  return page.evaluate(
    ({
      maxTextChars,
      startCounter,
      previous,
    }: {
      readonly maxTextChars: number;
      readonly startCounter: number;
      readonly previous: readonly BrowserControlDescriptor[];
    }): { readonly snapshot: BrowserPageSnapshot; readonly nextCounter: number } => {
      const unclaimed = new Map(previous.map((control) => [control.ref, control]));
      const oldRefs = new Map<Element, string | null>();
      for (const element of document.querySelectorAll("[data-agent-ref]")) {
        oldRefs.set(element, element.getAttribute("data-agent-ref"));
        element.removeAttribute("data-agent-ref");
      }

      const isVisible = (element: Element): boolean => {
        if (!element.isConnected) {
          return false;
        }
        if (element instanceof HTMLInputElement && element.type.toLowerCase() === "hidden") {
          return false;
        }
        const style = window.getComputedStyle(element);
        if (
          style.display === "none" ||
          style.visibility === "hidden" ||
          style.opacity === "0"
        ) {
          return false;
        }
        const rect = element.getBoundingClientRect();
        return rect.width > 0 && rect.height > 0;
      };

      const resolveLabel = (element: Element): string | undefined => {
        const ariaLabel = element.getAttribute("aria-label")?.trim();
        if (ariaLabel !== undefined && ariaLabel.length > 0) {
          return ariaLabel;
        }
        if (element.id.length > 0) {
          const linked = document.querySelector(`label[for="${CSS.escape(element.id)}"]`);
          const linkedText = linked?.textContent?.trim();
          if (linkedText !== undefined && linkedText.length > 0) {
            return linkedText;
          }
        }
        const wrappingLabel = element.closest("label");
        // The text of a label includes the options of a select inside it.
        const wrapText = wrappingLabel?.textContent?.replace(element.textContent ?? "", "").trim();
        if (wrapText !== undefined && wrapText.length > 0) {
          return wrapText.replace(/\s+/g, " ");
        }
        if (
          (element instanceof HTMLInputElement ||
            element instanceof HTMLTextAreaElement) &&
          element.placeholder.trim().length > 0
        ) {
          return element.placeholder.trim();
        }
        return undefined;
      };

      const candidates = document.querySelectorAll(
        "button, input, select, textarea, a[href]",
      );
      const controls: BrowserControlDescriptor[] = [];
      let counter = startCounter;

      for (const element of candidates) {
        if (!isVisible(element)) {
          continue;
        }
        const tag = element.tagName.toLowerCase();
        const label = resolveLabel(element);
        const text =
          element instanceof HTMLButtonElement || element instanceof HTMLAnchorElement
            ? (element.textContent ?? "").replace(/\s+/g, " ").trim()
            : "";

        const known = unclaimed.get(oldRefs.get(element) ?? "");
        let ref: string;
        if (known !== undefined && known.label === label && (known.text ?? "") === text) {
          ref = known.ref;
          unclaimed.delete(ref);
        } else {
          counter += 1;
          ref = `e${counter}`;
        }
        element.setAttribute("data-agent-ref", ref);

        if (element instanceof HTMLInputElement) {
          const inputType = element.type.toLowerCase();
          const isCheckable = inputType === "checkbox" || inputType === "radio";
          const isPassword = inputType === "password";
          controls.push({
            ref,
            tag,
            type: inputType,
            ...(element.name.length > 0 ? { name: element.name } : {}),
            ...(label !== undefined ? { label } : {}),
            ...(!isCheckable && !isPassword ? { value: element.value } : {}),
            ...(isPassword ? { redacted: true } : {}),
            ...(isCheckable ? { checked: element.checked } : {}),
            ...(element.disabled ? { disabled: true } : {}),
          });
        } else if (element instanceof HTMLSelectElement) {
          const options: BrowserControlOption[] = Array.from(element.options).map(
            (option) => ({
              value: option.value,
              label: (option.textContent ?? option.label).trim(),
              selected: option.selected,
            }),
          );
          controls.push({
            ref,
            tag,
            ...(element.name.length > 0 ? { name: element.name } : {}),
            ...(label !== undefined ? { label } : {}),
            value: element.value,
            ...(element.disabled ? { disabled: true } : {}),
            options,
          });
        } else if (element instanceof HTMLTextAreaElement) {
          controls.push({
            ref,
            tag,
            ...(element.name.length > 0 ? { name: element.name } : {}),
            ...(label !== undefined ? { label } : {}),
            value: element.value,
            ...(element.disabled ? { disabled: true } : {}),
          });
        } else if (element instanceof HTMLButtonElement) {
          controls.push({
            ref,
            tag,
            type: element.type.toLowerCase(),
            ...(element.name.length > 0 ? { name: element.name } : {}),
            ...(label !== undefined ? { label } : {}),
            ...(text.length > 0 ? { text } : {}),
            ...(element.disabled ? { disabled: true } : {}),
          });
        } else if (element instanceof HTMLAnchorElement) {
          const href = element.getAttribute("href") ?? element.href;
          controls.push({
            ref,
            tag,
            ...(label !== undefined ? { label } : {}),
            ...(text.length > 0 ? { text } : {}),
            href,
          });
        }
      }

      const headings: string[] = [];
      for (const heading of document.querySelectorAll("h1, h2, h3")) {
        if (!isVisible(heading)) {
          continue;
        }
        const text = (heading.textContent ?? "").replace(/\s+/g, " ").trim();
        if (text.length > 0) {
          headings.push(text);
        }
      }

      const rawText = (document.body?.innerText ?? "")
        .replace(/\n{3,}/g, "\n\n")
        .trim();
      const text =
        rawText.length > maxTextChars
          ? `${rawText.slice(0, maxTextChars)}...`
          : rawText;

      return {
        snapshot: {
          url: window.location.href,
          title: document.title,
          headings,
          text,
          controls,
        },
        nextCounter: counter,
      };
    },
    { maxTextChars: MAX_SNAPSHOT_TEXT_CHARS, startCounter: refStartCounter, previous: previousControls },
  );
}

const emptyObjectSchema: JSONSchema7 = {
  type: "object",
  properties: {},
  additionalProperties: false,
};

const fillInputSchema: JSONSchema7 = {
  type: "object",
  properties: {
    ref: {
      type: "string",
      description: "Control reference from the latest snapshot (e.g. e1).",
    },
    value: {
      type: "string",
      description: "Text value to enter into the input or textarea.",
    },
    submit: {
      type: "boolean",
      description: "Press Enter afterwards, for example to run a search. Defaults to false.",
    },
  },
  required: ["ref", "value"],
  additionalProperties: false,
};

const selectInputSchema: JSONSchema7 = {
  type: "object",
  properties: {
    ref: {
      type: "string",
      description: "Select control reference from the latest snapshot (e.g. e2).",
    },
    value: {
      type: "string",
      description: "Option value to select.",
    },
  },
  required: ["ref", "value"],
  additionalProperties: false,
};

const checkInputSchema: JSONSchema7 = {
  type: "object",
  properties: {
    ref: {
      type: "string",
      description: "Checkbox or radio reference from the latest snapshot (e.g. e3).",
    },
    checked: {
      type: "boolean",
      description: "Desired checked state. Defaults to true.",
    },
  },
  required: ["ref"],
  additionalProperties: false,
};

const clickInputSchema: JSONSchema7 = {
  type: "object",
  properties: {
    ref: {
      type: "string",
      description: "Button or link reference from the latest snapshot (e.g. e4).",
    },
  },
  required: ["ref"],
  additionalProperties: false,
};

export async function createBrowserToolkit(
  options: BrowserToolkitOptions,
): Promise<BenchmarkToolkit> {
  const playwrightModule = await loadPlaywright("the browser benchmark runner");

  let browser: Browser | undefined;
  let context: BrowserContext | undefined;
  let page: Page | undefined;
  const openRequests = new Set<Request>();

  try {
    browser = await playwrightModule.chromium.launch({
      headless: options.headless ?? true,
    });
    context = await browser.newContext({
      viewport: options.viewport ?? { width: 1280, height: 800 },
    });
    if (options.cookieHeader !== undefined && options.cookieHeader.trim().length > 0) {
      const origin = new URL(options.appUrl).origin;
      const cookies = options.cookieHeader
        .split(";")
        .map((pair) => pair.trim())
        .filter((pair) => pair.includes("="))
        .map((pair) => {
          const eqIdx = pair.indexOf("=");
          return {
            name: pair.slice(0, eqIdx).trim(),
            value: pair.slice(eqIdx + 1).trim(),
            url: origin,
          };
        });
      if (cookies.length > 0) {
        await context.addCookies(cookies);
      }
    }
    page = await context.newPage();
    page.on("request", (request) => {
      // An event stream stays open for as long as the page does.
      if (request.resourceType() !== "eventsource") {
        openRequests.add(request);
      }
    });
    page.on("requestfinished", (request) => openRequests.delete(request));
    page.on("requestfailed", (request) => openRequests.delete(request));
    const response = await page.goto(options.appUrl, { waitUntil: "load" });
    if (response !== null && !response.ok()) {
      const { origin, pathname } = new URL(options.appUrl);
      throw new Error(`${origin}${pathname} answered with HTTP ${response.status()}.`);
    }
  } catch (error) {
    await page?.close().catch(() => undefined);
    await context?.close().catch(() => undefined);
    await browser?.close().catch(() => undefined);
    throw error;
  }

  const activePage = page;
  const activeContext = context;
  const activeBrowser = browser;
  const toolCalls: BenchmarkToolCallLog[] = [];
  let nextRefCounter = 0;
  let latestControls: readonly BrowserControlDescriptor[] = [];

  const takeSnapshot = async (): Promise<BrowserPageSnapshot> => {
    const captured = await capturePageSnapshot(activePage, nextRefCounter, latestControls);
    nextRefCounter = captured.nextCounter;
    latestControls = captured.snapshot.controls;
    return captured.snapshot;
  };

  /** Many pages load data after a click or a new filter. A snapshot taken before it arrives shows the old page. */
  const snapshotWhenSettled = async (): Promise<BrowserPageSnapshot> => {
    const startedAt = performance.now();
    let quietSince = startedAt;
    while (performance.now() - quietSince < QUIET_MS && performance.now() - startedAt < MAX_SETTLE_MS) {
      await activePage.waitForTimeout(25);
      if (openRequests.size > 0) {
        quietSince = performance.now();
      }
    }
    return takeSnapshot();
  };

  const locateByRef = (ref: string) => activePage.locator(`[data-agent-ref="${ref}"]`);

  const resolveActiveRef = async (
    ref: string,
  ): Promise<
    | { readonly ok: true; readonly locator: ReturnType<Page["locator"]> }
    | { readonly ok: false; readonly result: BrowserActionErrorResult }
  > => {
    const locator = locateByRef(ref);
    if ((await locator.count()) === 0) {
      const snapshot = await takeSnapshot();
      return {
        ok: false,
        result: {
          error: `Ref "${ref}" is stale or missing. Use a ref from the latest snapshot.`,
          snapshot,
        },
      };
    }
    return { ok: true, locator };
  };

  const handlers: Readonly<
    Record<string, (args: Record<string, unknown>) => Promise<BrowserToolResult>>
  > = {
    browser_snapshot: async () => takeSnapshot(),
    browser_fill: async (args) => {
      const parsed = fillArgsSchema.parse(args);
      const resolved = await resolveActiveRef(parsed.ref);
      if (!resolved.ok) {
        return resolved.result;
      }
      await resolved.locator.fill(parsed.value, { timeout: BROWSER_ACTION_TIMEOUT_MS });
      if (parsed.submit === true) {
        await resolved.locator.press("Enter", { timeout: BROWSER_ACTION_TIMEOUT_MS });
      }
      return snapshotWhenSettled();
    },
    browser_select: async (args) => {
      const parsed = selectArgsSchema.parse(args);
      const resolved = await resolveActiveRef(parsed.ref);
      if (!resolved.ok) {
        return resolved.result;
      }
      await resolved.locator.selectOption(parsed.value, {
        timeout: BROWSER_ACTION_TIMEOUT_MS,
      });
      return snapshotWhenSettled();
    },
    browser_check: async (args) => {
      const parsed = checkArgsSchema.parse(args);
      const resolved = await resolveActiveRef(parsed.ref);
      if (!resolved.ok) {
        return resolved.result;
      }
      await resolved.locator.setChecked(parsed.checked ?? true, {
        timeout: BROWSER_ACTION_TIMEOUT_MS,
      });
      return snapshotWhenSettled();
    },
    browser_click: async (args) => {
      const parsed = clickArgsSchema.parse(args);
      const resolved = await resolveActiveRef(parsed.ref);
      if (!resolved.ok) {
        return resolved.result;
      }
      await resolved.locator.click({ timeout: BROWSER_ACTION_TIMEOUT_MS });
      return snapshotWhenSettled();
    },
  };

  const executeTracked = async (
    name: string,
    args: Record<string, unknown>,
  ): Promise<unknown> => {
    const handler = handlers[name];
    if (handler === undefined) {
      throw new Error(`Unknown browser tool: ${name}`);
    }
    const startedAt = performance.now();
    try {
      const result = await handler(args);
      toolCalls.push({
        name,
        args: { ...args },
        durationMs: performance.now() - startedAt,
        isError: isBrowserActionErrorResult(result),
        result: JSON.stringify(result),
      });
      return result;
    } catch (error) {
      toolCalls.push({
        name,
        args: { ...args },
        durationMs: performance.now() - startedAt,
        isError: true,
        result: error instanceof Error ? error.message : String(error),
      });
      throw error;
    }
  };

  const tools: ToolSet = {
    browser_snapshot: tool({
      description:
        "Capture the current page text, headings, and interactive controls. Each control has a ref such as e1 and keeps it while it stays on the page.",
      inputSchema: jsonSchema<Record<string, unknown>>(emptyObjectSchema),
      execute: async (args) => executeTracked("browser_snapshot", args),
    }),
    browser_fill: tool({
      description:
        "Fill a text input or textarea identified by its snapshot ref and return an updated page snapshot.",
      inputSchema: jsonSchema<Record<string, unknown>>(fillInputSchema),
      execute: async (args) => executeTracked("browser_fill", args),
    }),
    browser_select: tool({
      description:
        "Select an option in a select element identified by its snapshot ref and return an updated page snapshot.",
      inputSchema: jsonSchema<Record<string, unknown>>(selectInputSchema),
      execute: async (args) => executeTracked("browser_select", args),
    }),
    browser_check: tool({
      description:
        "Check or uncheck a checkbox or radio control identified by its snapshot ref and return an updated page snapshot.",
      inputSchema: jsonSchema<Record<string, unknown>>(checkInputSchema),
      execute: async (args) => executeTracked("browser_check", args),
    }),
    browser_click: tool({
      description:
        "Click a button or link identified by its snapshot ref and return an updated page snapshot.",
      inputSchema: jsonSchema<Record<string, unknown>>(clickInputSchema),
      execute: async (args) => executeTracked("browser_click", args),
    }),
  };

  return {
    tools,
    callTool: executeTracked,
    getToolCalls: () => [...toolCalls],
    close: async () => {
      await activePage.close().catch(() => undefined);
      await activeContext.close().catch(() => undefined);
      await activeBrowser.close().catch(() => undefined);
    },
  };
}
