import { jsonSchema, tool, type JSONSchema7, type ToolSet } from "ai";
import type { Browser, BrowserContext, Page } from "playwright";
import { z } from "zod";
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

const MAX_RESULT_PREVIEW_CHARS = 300;
const MAX_SNAPSHOT_TEXT_CHARS = 8_000;
const BROWSER_ACTION_TIMEOUT_MS = 3_000;

function isBrowserActionErrorResult(
  value: BrowserToolResult,
): value is BrowserActionErrorResult {
  return "error" in value && typeof value.error === "string";
}

const refPattern = /^e\d+$/;

const fillArgsSchema = z.object({
  ref: z.string().regex(refPattern, "ref must match e<number>"),
  value: z.string(),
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

function formatPreview(value: unknown): string {
  try {
    const raw = typeof value === "string" ? value : JSON.stringify(value);
    if (raw === undefined) {
      return "";
    }
    return raw.length > MAX_RESULT_PREVIEW_CHARS
      ? `${raw.slice(0, MAX_RESULT_PREVIEW_CHARS)}...`
      : raw;
  } catch {
    return "[unserializable]";
  }
}

async function capturePageSnapshot(
  page: Page,
  refStartCounter: number,
): Promise<{ readonly snapshot: BrowserPageSnapshot; readonly nextCounter: number }> {
  return page.evaluate(
    ({
      maxTextChars,
      startCounter,
    }: {
      readonly maxTextChars: number;
      readonly startCounter: number;
    }): { readonly snapshot: BrowserPageSnapshot; readonly nextCounter: number } => {
      const existing = document.querySelectorAll("[data-agent-ref]");
      for (const element of existing) {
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
        const wrapText = wrappingLabel?.textContent?.trim();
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
        counter += 1;
        const ref = `e${counter}`;
        element.setAttribute("data-agent-ref", ref);

        const tag = element.tagName.toLowerCase();
        const label = resolveLabel(element);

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
          const text = (element.textContent ?? "").replace(/\s+/g, " ").trim();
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
          const text = (element.textContent ?? "").replace(/\s+/g, " ").trim();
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
    { maxTextChars: MAX_SNAPSHOT_TEXT_CHARS, startCounter: refStartCounter },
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
  let playwrightModule: typeof import("playwright");
  try {
    playwrightModule = await import("playwright");
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new Error(
      `Playwright is required for the browser benchmark runner. Install 'playwright' to use it. (${detail})`,
    );
  }

  let browser: Browser | undefined;
  let context: BrowserContext | undefined;
  let page: Page | undefined;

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
    await page.goto(options.appUrl, { waitUntil: "load" });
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

  const takeSnapshot = async (): Promise<BrowserPageSnapshot> => {
    const captured = await capturePageSnapshot(activePage, nextRefCounter);
    nextRefCounter = captured.nextCounter;
    return captured.snapshot;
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
      return takeSnapshot();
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
      return takeSnapshot();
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
      return takeSnapshot();
    },
    browser_click: async (args) => {
      const parsed = clickArgsSchema.parse(args);
      const resolved = await resolveActiveRef(parsed.ref);
      if (!resolved.ok) {
        return resolved.result;
      }
      await resolved.locator.click({ timeout: BROWSER_ACTION_TIMEOUT_MS });
      await activePage.waitForLoadState("networkidle", { timeout: 1500 }).catch(() => undefined);
      await activePage.waitForTimeout(150);
      return takeSnapshot();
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
      const durationMs = performance.now() - startedAt;
      const errored = isBrowserActionErrorResult(result);
      toolCalls.push({
        name,
        args: { ...args },
        durationMs,
        isError: errored,
        resultPreview: formatPreview(errored ? result.error : result),
      });
      return result;
    } catch (error) {
      const durationMs = performance.now() - startedAt;
      const message = error instanceof Error ? error.message : String(error);
      toolCalls.push({
        name,
        args: { ...args },
        durationMs,
        isError: true,
        resultPreview: formatPreview(message),
      });
      throw error;
    }
  };

  const tools: ToolSet = {
    browser_snapshot: tool({
      description:
        "Capture the current page text, headings, and interactive controls with fresh e1..eN references.",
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
    clearToolCalls: () => {
      toolCalls.length = 0;
    },
    resetPage: async () => {
      nextRefCounter = 0;
      await activePage.goto(options.appUrl, { waitUntil: "load" });
    },
    close: async () => {
      await activePage.close().catch(() => undefined);
      await activeContext.close().catch(() => undefined);
      await activeBrowser.close().catch(() => undefined);
    },
  };
}
