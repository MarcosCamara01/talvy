import {
  assertSafeStaticSitePath,
  sanitizeStaticInlineText,
  sanitizeStaticMarkdown,
  type StaticPageKind,
  type StaticPageRecord,
} from "@talvy/core";

export interface ExtractStaticPageInput {
  readonly html: string;
  readonly relativeHtmlPath: string;
  readonly id?: string;
  readonly basePath?: string;
  readonly siteName?: string;
}

export interface ExtractedStaticPage {
  readonly page: StaticPageRecord;
  readonly markdown: string;
  readonly rawTitle: string | null;
  readonly description: string | null;
}

interface TextNode {
  readonly kind: "text";
  readonly text: string;
}

interface ElementNode {
  readonly kind: "element";
  readonly tag: string;
  readonly attrs: Readonly<Record<string, string>>;
  readonly children: HtmlNode[];
}

type HtmlNode = TextNode | ElementNode;

const VOID_TAGS = new Set([
  "area",
  "base",
  "br",
  "col",
  "embed",
  "hr",
  "img",
  "input",
  "link",
  "meta",
  "param",
  "source",
  "track",
  "wbr",
]);

const RAW_TEXT_TAGS = new Set([
  "script",
  "style",
  "noscript",
  "iframe",
  "title",
  "textarea",
]);

const P_CLOSING_TAGS = new Set([
  "address",
  "article",
  "aside",
  "blockquote",
  "details",
  "dialog",
  "dir",
  "div",
  "dl",
  "fieldset",
  "figcaption",
  "figure",
  "footer",
  "form",
  "h1",
  "h2",
  "h3",
  "h4",
  "h5",
  "h6",
  "header",
  "hgroup",
  "hr",
  "main",
  "menu",
  "nav",
  "ol",
  "p",
  "pre",
  "search",
  "section",
  "table",
  "ul",
]);

const P_SCOPE_BARRIERS = new Set([
  "address",
  "article",
  "aside",
  "blockquote",
  "button",
  "caption",
  "dd",
  "details",
  "dialog",
  "div",
  "dt",
  "figure",
  "footer",
  "header",
  "hgroup",
  "li",
  "main",
  "nav",
  "search",
  "section",
  "table",
  "td",
  "template",
  "th",
]);

const LIST_SCOPE_BARRIERS = new Set(["ul", "ol", "menu", "table", "td", "th", "template"]);
const DL_SCOPE_BARRIERS = new Set(["dl", "table", "td", "th", "template"]);
const CELL_SCOPE_BARRIERS = new Set(["tr", "thead", "tbody", "tfoot", "table", "template"]);
const ROW_SCOPE_BARRIERS = new Set(["thead", "tbody", "tfoot", "table", "template"]);
const SECTION_SCOPE_BARRIERS = new Set(["table", "template"]);

const ALWAYS_STRIP_TAGS = new Set([
  "script",
  "style",
  "noscript",
  "template",
  "iframe",
  "object",
  "embed",
  "svg",
  "canvas",
  "form",
  "datalist",
  "title",
]);

const CHROME_STRIP_TAGS = new Set(["nav", "footer", "aside", "form"]);
const BODY_FALLBACK_STRIP_TAGS = new Set(["header", "nav", "footer", "aside", "form"]);

const NAMED_ENTITIES: Readonly<Record<string, string>> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
  ensp: "\u2002",
  emsp: "\u2003",
  thinsp: "\u2009",
  tab: "\t",
  newline: "\n",
  excl: "!",
  num: "#",
  dollar: "$",
  percnt: "%",
  lpar: "(",
  rpar: ")",
  ast: "*",
  midast: "*",
  plus: "+",
  comma: ",",
  period: ".",
  sol: "/",
  colon: ":",
  semi: ";",
  equals: "=",
  quest: "?",
  commat: "@",
  lsqb: "[",
  lbrack: "[",
  bsol: "\\",
  rsqb: "]",
  rbrack: "]",
  hat: "^",
  lowbar: "_",
  grave: "`",
  lcub: "{",
  lbrace: "{",
  verbar: "|",
  vert: "|",
  verticalline: "|",
  rcub: "}",
  rbrace: "}",
  mdash: "\u2014",
  ndash: "\u2013",
  hellip: "\u2026",
  copy: "\u00a9",
  reg: "\u00ae",
  trade: "\u2122",
  lsquo: "\u2018",
  rsquo: "\u2019",
  ldquo: "\u201c",
  rdquo: "\u201d",
  laquo: "\u00ab",
  raquo: "\u00bb",
  bull: "\u2022",
  middot: "\u00b7",
};

const ALWAYS_HIDDEN_CLASSES = new Set([
  "sr-only",
  "visually-hidden",
  "screen-reader-text",
]);

const RESPONSIVE_DISPLAY_SHOW_PATTERN =
  /^(?:sm|md|lg|xl|2xl):(?:block|inline|inline-block|flex|inline-flex|grid|inline-grid|table|table-row|table-cell|contents)$|^d-(?:sm|md|lg|xl|xxl)-(?:block|inline|inline-block|flex|inline-flex|grid|inline-grid|table|table-row|table-cell)$/;
const RESPONSIVE_VISIBLE_SHOW_PATTERN = /^(?:sm|md|lg|xl|2xl):visible$/;
const RESPONSIVE_OPACITY_SHOW_PATTERN = /^(?:sm|md|lg|xl|2xl):opacity-(?:[1-9]\d*|100)$/;

function hasHiddenClassName(className: string): boolean {
  const tokens = className.toLowerCase().split(/\s+/).filter((token) => token !== "");
  if (tokens.length === 0) {
    return false;
  }
  let hasDisplayHide = false;
  let hasDisplayShow = false;
  let hasInvisible = false;
  let hasVisibleShow = false;
  let hasOpacityZero = false;
  let hasOpacityShow = false;

  for (const token of tokens) {
    if (ALWAYS_HIDDEN_CLASSES.has(token)) {
      return true;
    }
    if (token === "hidden" || token === "d-none") {
      hasDisplayHide = true;
    } else if (RESPONSIVE_DISPLAY_SHOW_PATTERN.test(token)) {
      hasDisplayShow = true;
    } else if (token === "invisible") {
      hasInvisible = true;
    } else if (RESPONSIVE_VISIBLE_SHOW_PATTERN.test(token)) {
      hasVisibleShow = true;
    } else if (token === "opacity-0") {
      hasOpacityZero = true;
    } else if (RESPONSIVE_OPACITY_SHOW_PATTERN.test(token)) {
      hasOpacityShow = true;
    }
  }

  return (
    (hasDisplayHide && !hasDisplayShow) ||
    (hasInvisible && !hasVisibleShow) ||
    (hasOpacityZero && !hasOpacityShow)
  );
}

const CSS_NUMBER_UNIT_PATTERN = /^([+-]?(?:\d+(?:\.\d+)?|\.\d+)(?:e[+-]?\d+)?)([a-z%]*)$/;

const ISO_DATE_PREFIX = /^(\d{4}-\d{2}-\d{2})/;

/** Decodes common named and numeric HTML entities safely (including HTML5 semicolonless numeric entities). */
export function decodeHtmlEntities(input: string): string {
  return input.replace(
    /&(?:#[xX]([0-9a-fA-F]+);?|#([0-9]+);?|([a-zA-Z][a-zA-Z0-9]+);)/g,
    (match, hex, dec, name) => {
      if (typeof hex === "string") {
        const codePoint = Number.parseInt(hex, 16);
        if (
          Number.isFinite(codePoint) &&
          codePoint > 0 &&
          codePoint <= 0x10ffff &&
          !(codePoint >= 0xd800 && codePoint <= 0xdfff)
        ) {
          return String.fromCodePoint(codePoint);
        }
        return "";
      }
      if (typeof dec === "string") {
        const codePoint = Number.parseInt(dec, 10);
        if (
          Number.isFinite(codePoint) &&
          codePoint > 0 &&
          codePoint <= 0x10ffff &&
          !(codePoint >= 0xd800 && codePoint <= 0xdfff)
        ) {
          return String.fromCodePoint(codePoint);
        }
        return "";
      }
      if (typeof name === "string") {
        if (Object.hasOwn(NAMED_ENTITIES, name)) {
          return NAMED_ENTITIES[name]!;
        }
        const lower = name.toLowerCase();
        if (Object.hasOwn(NAMED_ENTITIES, lower)) {
          return NAMED_ENTITIES[lower]!;
        }
      }
      return match;
    },
  );
}

function stripCssComments(css: string): string {
  let out = "";
  let pos = 0;
  const len = css.length;
  while (pos < len) {
    const start = css.indexOf("/*", pos);
    if (start === -1) {
      out += css.slice(pos);
      break;
    }
    out += css.slice(pos, start);
    const end = css.indexOf("*/", start + 2);
    if (end === -1) {
      break;
    }
    pos = end + 2;
  }
  return out;
}

function isCssWhitespace(code: number): boolean {
  return (
    code === 0x20 ||
    code === 0x09 ||
    code === 0x0a ||
    code === 0x0d ||
    code === 0x0c
  );
}

function isCssIdentChar(code: number): boolean {
  return (
    (code >= 0x61 && code <= 0x7a) ||
    (code >= 0x41 && code <= 0x5a) ||
    (code >= 0x30 && code <= 0x39) ||
    code === 0x2d ||
    code === 0x5f
  );
}

function stripCssImportant(rawValue: string): string {
  let end = rawValue.length;
  while (end > 0 && isCssWhitespace(rawValue.charCodeAt(end - 1))) {
    end -= 1;
  }
  if (end >= 9 && rawValue.slice(end - 9, end).toLowerCase() === "important") {
    let bangPos = end - 9;
    while (bangPos > 0 && isCssWhitespace(rawValue.charCodeAt(bangPos - 1))) {
      bangPos -= 1;
    }
    if (bangPos > 0 && rawValue.charCodeAt(bangPos - 1) === 0x21) {
      end = bangPos - 1;
      while (end > 0 && isCssWhitespace(rawValue.charCodeAt(end - 1))) {
        end -= 1;
      }
      return rawValue.slice(0, end);
    }
  }
  return rawValue.slice(0, end);
}

function parseCssNumber(
  token: string,
): { readonly value: number; readonly unit: string } | null {
  const match = CSS_NUMBER_UNIT_PATTERN.exec(token);
  if (match === null || match[1] === undefined) {
    return null;
  }
  const value = Number(match[1]);
  if (!Number.isFinite(value)) {
    return null;
  }
  return { value, unit: match[2] ?? "" };
}

function isCssZeroNumber(token: string, allowAnyUnit: boolean): boolean {
  const parsed = parseCssNumber(token);
  if (parsed === null || parsed.value !== 0) {
    return false;
  }
  return allowAnyUnit || parsed.unit === "" || parsed.unit === "%";
}

function isCssAtMostOnePx(token: string): boolean {
  const parsed = parseCssNumber(token);
  if (parsed === null) {
    return false;
  }
  if (parsed.value === 0) {
    return true;
  }
  return parsed.unit === "px" && parsed.value > 0 && parsed.value <= 1;
}

function parseCssFunctions(
  value: string,
): Array<{ readonly name: string; readonly args: string }> {
  const fns: Array<{ readonly name: string; readonly args: string }> = [];
  const len = value.length;
  let i = 0;
  while (i < len) {
    while (i < len && !isCssIdentChar(value.charCodeAt(i))) {
      i += 1;
    }
    if (i >= len) {
      break;
    }
    const nameStart = i;
    while (i < len && isCssIdentChar(value.charCodeAt(i))) {
      i += 1;
    }
    const name = value.slice(nameStart, i);
    if (i < len && value.charCodeAt(i) === 0x28) {
      i += 1;
      const argsStart = i;
      let depth = 1;
      while (i < len && depth > 0) {
        const ch = value.charCodeAt(i);
        if (ch === 0x28) {
          depth += 1;
        } else if (ch === 0x29) {
          depth -= 1;
        }
        i += 1;
      }
      const argsEnd = depth === 0 ? i - 1 : i;
      fns.push({ name, args: value.slice(argsStart, argsEnd) });
    }
  }
  return fns;
}

function isHiddenClipPathInset(args: string): boolean {
  const tokens: string[] = [];
  const len = args.length;
  let i = 0;
  while (i < len) {
    while (i < len && isCssWhitespace(args.charCodeAt(i))) {
      i += 1;
    }
    if (i >= len) {
      break;
    }
    const start = i;
    while (i < len && !isCssWhitespace(args.charCodeAt(i))) {
      i += 1;
    }
    const token = args.slice(start, i);
    if (token === "round") {
      break;
    }
    tokens.push(token);
    if (tokens.length > 4) {
      return false;
    }
  }
  if (tokens.length === 0) {
    return false;
  }

  const top = parseCssNumber(tokens[0]!);
  const right = tokens.length >= 2 ? parseCssNumber(tokens[1]!) : top;
  const bottom = tokens.length >= 3 ? parseCssNumber(tokens[2]!) : top;
  const left = tokens.length >= 4 ? parseCssNumber(tokens[3]!) : right;
  if (top === null || right === null || bottom === null || left === null) {
    return false;
  }

  if (top.unit === "%" && top.value >= 100) return true;
  if (bottom.unit === "%" && bottom.value >= 100) return true;
  if (top.unit === "%" && bottom.unit === "%" && top.value + bottom.value >= 100) {
    return true;
  }
  if (left.unit === "%" && left.value >= 100) return true;
  if (right.unit === "%" && right.value >= 100) return true;
  if (left.unit === "%" && right.unit === "%" && left.value + right.value >= 100) {
    return true;
  }
  return false;
}

function isHiddenTransformValue(value: string): boolean {
  for (const fn of parseCssFunctions(value)) {
    if (fn.name === "scale") {
      const parts = fn.args
        .split(",")
        .map((part) => part.trim())
        .filter((part) => part !== "");
      if (parts.length >= 1 && parts.length <= 2 && parts.some((p) => isCssZeroNumber(p, false))) {
        return true;
      }
    } else if (fn.name === "scalex" || fn.name === "scaley") {
      const arg = fn.args.trim();
      if (arg !== "" && isCssZeroNumber(arg, false)) {
        return true;
      }
    } else if (fn.name === "scale3d") {
      const parts = fn.args
        .split(",")
        .map((part) => part.trim())
        .filter((part) => part !== "");
      if (
        parts.length >= 2 &&
        (isCssZeroNumber(parts[0]!, false) || isCssZeroNumber(parts[1]!, false))
      ) {
        return true;
      }
    }
  }
  return false;
}

function isHiddenClipValue(value: string): boolean {
  for (const fn of parseCssFunctions(value)) {
    if (fn.name !== "rect") {
      continue;
    }
    const tokens = fn.args
      .split(/[\s,]+/)
      .filter((token) => token !== "");
    if (tokens.length === 4 && tokens.every((token) => isCssAtMostOnePx(token))) {
      return true;
    }
  }
  return false;
}

function isHiddenClipPathValue(value: string): boolean {
  for (const fn of parseCssFunctions(value)) {
    if (fn.name === "inset" && isHiddenClipPathInset(fn.args)) {
      return true;
    }
    if (fn.name === "circle") {
      const firstToken = fn.args.trim().split(/\s+/)[0] ?? "";
      if (firstToken !== "" && isCssZeroNumber(firstToken, true)) {
        return true;
      }
    }
  }
  return false;
}

function hasHiddenInlineStyle(style: string): boolean {
  const cleaned = decodeCssEscapes(stripCssComments(style));
  let hasCollapsedWidth = false;
  let hasCollapsedHeight = false;
  let hasOverflowHidden = false;

  for (const decl of cleaned.split(";")) {
    const colonIdx = decl.indexOf(":");
    if (colonIdx === -1) {
      continue;
    }
    const prop = decl.slice(0, colonIdx).trim().toLowerCase();
    if (prop === "") {
      continue;
    }
    const value = stripCssImportant(decl.slice(colonIdx + 1).trim()).trim().toLowerCase();
    if (value === "") {
      continue;
    }

    if (prop === "display" && value === "none") {
      return true;
    }
    if (prop === "visibility" && (value === "hidden" || value === "collapse")) {
      return true;
    }
    if (prop === "content-visibility" && value === "hidden") {
      return true;
    }
    if (prop === "opacity" && isCssZeroNumber(value, false)) {
      return true;
    }
    if (prop === "font-size" && isCssZeroNumber(value, true)) {
      return true;
    }
    if (prop === "transform" && isHiddenTransformValue(value)) {
      return true;
    }
    if (prop === "scale") {
      const tokens = value.split(/\s+/).filter((token) => token !== "");
      if (tokens.length >= 1 && tokens.some((token) => isCssZeroNumber(token, false))) {
        return true;
      }
    }
    if (prop === "clip" && isHiddenClipValue(value)) {
      return true;
    }
    if (prop === "clip-path" && isHiddenClipPathValue(value)) {
      return true;
    }
    if ((prop === "width" || prop === "max-width") && isCssAtMostOnePx(value)) {
      hasCollapsedWidth = true;
    } else if ((prop === "height" || prop === "max-height") && isCssAtMostOnePx(value)) {
      hasCollapsedHeight = true;
    } else if (prop === "overflow" || prop === "overflow-x" || prop === "overflow-y") {
      const tokens = value.split(/\s+/).filter((token) => token !== "");
      if (tokens.some((token) => token === "hidden" || token === "clip")) {
        hasOverflowHidden = true;
      }
    }
  }

  return hasCollapsedWidth && hasCollapsedHeight && hasOverflowHidden;
}

function decodeCssEscapes(css: string): string {
  return css.replace(
    /\\(?:([0-9a-fA-F]{1,6})(?:\r\n|[ \t\r\n\f])?|([^\r\n\f]))/g,
    (_match, hex: string | undefined, literal: string | undefined) => {
      if (hex !== undefined) {
        const codePoint = Number.parseInt(hex, 16);
        if (
          Number.isFinite(codePoint) &&
          codePoint > 0 &&
          codePoint <= 0x10ffff &&
          !(codePoint >= 0xd800 && codePoint <= 0xdfff)
        ) {
          return String.fromCodePoint(codePoint);
        }
        return "\uFFFD";
      }
      return literal ?? "";
    },
  );
}

function findHtmlCommentEnd(html: string, lt: number): number {
  const len = html.length;
  const bodyStart = lt + 4;
  // HTML5 abrupt comment closing: <!--> and <!--->
  if (html[bodyStart] === ">") {
    return bodyStart + 1;
  }
  if (html[bodyStart] === "-" && html[bodyStart + 1] === ">") {
    return bodyStart + 2;
  }

  let searchPos = bodyStart;
  while (searchPos < len) {
    const dashDash = html.indexOf("--", searchPos);
    if (dashDash === -1) {
      return len;
    }
    const after = html[dashDash + 2];
    if (after === ">") {
      return dashDash + 3;
    }
    if (after === "!" && html[dashDash + 3] === ">") {
      return dashDash + 4;
    }
    searchPos = dashDash + 1;
  }
  return len;
}

function findRawTextClose(
  html: string,
  tag: string,
  fromIndex: number,
): { readonly start: number; readonly end: number } | null {
  const needle = `</${tag}`;
  const needleLen = needle.length;
  const len = html.length;
  let pos = fromIndex;

  while (pos < len) {
    const idx = html.indexOf("</", pos);
    if (idx === -1) {
      return null;
    }
    const afterTag = idx + needleLen;
    if (afterTag <= len && html.slice(idx, afterTag).toLowerCase() === needle) {
      const delim = html[afterTag];
      if (
        delim === ">" ||
        delim === "/" ||
        delim === " " ||
        delim === "\t" ||
        delim === "\n" ||
        delim === "\r" ||
        delim === "\f"
      ) {
        const closeGt = html.indexOf(">", afterTag);
        if (closeGt !== -1) {
          return { start: idx, end: closeGt + 1 };
        }
        return null;
      }
    }
    pos = idx + 2;
  }
  return null;
}

function autoCloseMatchingTag(
  stack: ElementNode[],
  popStackTo: (newLength: number) => void,
  targets: ReadonlySet<string>,
  barriers: ReadonlySet<string>,
): boolean {
  for (let i = stack.length - 1; i >= 1; i -= 1) {
    const openTag = stack[i]?.tag;
    if (openTag === undefined) {
      break;
    }
    if (targets.has(openTag)) {
      popStackTo(i);
      return true;
    }
    if (barriers.has(openTag)) {
      break;
    }
  }
  return false;
}

const TAG_P_SET = new Set(["p"]);
const TAG_LI_SET = new Set(["li"]);
const TAG_DT_DD_SET = new Set(["dt", "dd"]);
const TAG_TD_TH_SET = new Set(["td", "th"]);
const TAG_TR_SET = new Set(["tr"]);
const TAG_TABLE_SECTION_SET = new Set(["thead", "tbody", "tfoot"]);
const TAG_HEAD_SET = new Set(["head"]);
const TAG_HTML_SET = new Set(["html"]);

function autoCloseOptionalTags(
  stack: ElementNode[],
  popStackTo: (newLength: number) => void,
  nextTag: string,
): void {
  if (P_CLOSING_TAGS.has(nextTag)) {
    autoCloseMatchingTag(stack, popStackTo, TAG_P_SET, P_SCOPE_BARRIERS);
  }
  if (nextTag === "li") {
    autoCloseMatchingTag(stack, popStackTo, TAG_LI_SET, LIST_SCOPE_BARRIERS);
  } else if (nextTag === "dt" || nextTag === "dd") {
    autoCloseMatchingTag(stack, popStackTo, TAG_DT_DD_SET, DL_SCOPE_BARRIERS);
  } else if (nextTag === "td" || nextTag === "th") {
    autoCloseMatchingTag(stack, popStackTo, TAG_TD_TH_SET, CELL_SCOPE_BARRIERS);
  } else if (nextTag === "tr") {
    if (!autoCloseMatchingTag(stack, popStackTo, TAG_TR_SET, ROW_SCOPE_BARRIERS)) {
      autoCloseMatchingTag(stack, popStackTo, TAG_TD_TH_SET, ROW_SCOPE_BARRIERS);
    }
  } else if (nextTag === "thead" || nextTag === "tbody" || nextTag === "tfoot") {
    autoCloseMatchingTag(stack, popStackTo, TAG_TABLE_SECTION_SET, SECTION_SCOPE_BARRIERS);
  } else if (nextTag === "body") {
    autoCloseMatchingTag(stack, popStackTo, TAG_HEAD_SET, TAG_HTML_SET);
  }
}

function parseAttributes(rawAttrs: string): Record<string, string> {
  const attrs = Object.create(null) as Record<string, string>;
  let index = 0;
  const len = rawAttrs.length;

  while (index < len) {
    while (index < len && /[\s/]/.test(rawAttrs[index] ?? "")) {
      index += 1;
    }
    if (index >= len) {
      break;
    }

    const nameStart = index;
    while (index < len && !/[\s=/>]/.test(rawAttrs[index] ?? "")) {
      index += 1;
    }
    const name = rawAttrs.slice(nameStart, index).toLowerCase();
    if (name === "") {
      index += 1;
      continue;
    }

    while (index < len && /\s/.test(rawAttrs[index] ?? "")) {
      index += 1;
    }

    if (rawAttrs[index] !== "=") {
      if (!Object.hasOwn(attrs, name)) {
        attrs[name] = "";
      }
      continue;
    }

    index += 1; // skip '='
    while (index < len && /\s/.test(rawAttrs[index] ?? "")) {
      index += 1;
    }

    let value = "";
    const quote = rawAttrs[index];
    if (quote === '"' || quote === "'") {
      index += 1;
      const valueStart = index;
      while (index < len && rawAttrs[index] !== quote) {
        index += 1;
      }
      value = rawAttrs.slice(valueStart, index);
      if (index < len && rawAttrs[index] === quote) {
        index += 1;
      }
    } else {
      const valueStart = index;
      while (index < len && !/[\s>]/.test(rawAttrs[index] ?? "")) {
        index += 1;
      }
      value = rawAttrs.slice(valueStart, index);
    }

    if (!Object.hasOwn(attrs, name)) {
      attrs[name] = decodeHtmlEntities(value);
    }
  }

  return attrs;
}

function findTagEnd(html: string, start: number): number {
  let quote: string | null = null;
  for (let i = start; i < html.length; i += 1) {
    const ch = html[i];
    if (quote !== null) {
      if (ch === quote) {
        quote = null;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === ">") {
      return i;
    }
  }
  return -1;
}

function parseHtmlDocument(html: string): ElementNode {
  const root: ElementNode = {
    kind: "element",
    tag: "#document",
    attrs: Object.create(null) as Record<string, string>,
    children: [],
  };
  const stack: ElementNode[] = [root];
  const tagCounts = new Map<string, number>();
  let cursor = 0;
  const len = html.length;

  const pushElement = (node: ElementNode): void => {
    stack.push(node);
    tagCounts.set(node.tag, (tagCounts.get(node.tag) ?? 0) + 1);
  };

  const popStackTo = (newLength: number): void => {
    while (stack.length > newLength) {
      const popped = stack.pop();
      if (popped !== undefined) {
        const count = tagCounts.get(popped.tag) ?? 0;
        if (count <= 1) {
          tagCounts.delete(popped.tag);
        } else {
          tagCounts.set(popped.tag, count - 1);
        }
      }
    }
  };

  const pushText = (text: string): void => {
    if (text === "") {
      return;
    }
    const parent = stack[stack.length - 1];
    if (parent !== undefined) {
      parent.children.push({ kind: "text", text });
    }
  };

  while (cursor < len) {
    const lt = html.indexOf("<", cursor);
    if (lt === -1) {
      pushText(html.slice(cursor));
      break;
    }

    if (lt > cursor) {
      pushText(html.slice(cursor, lt));
    }

    // HTML5 comments (handles <!-->, <!--->, -->, and --!>)
    if (html.startsWith("<!--", lt)) {
      cursor = findHtmlCommentEnd(html, lt);
      continue;
    }

    // Declarations like <!DOCTYPE html> or processing instructions <?...?>
    const nextChar = html[lt + 1];
    if (nextChar === "!" || nextChar === "?") {
      const gt = html.indexOf(">", lt + 2);
      if (gt === -1) {
        break;
      }
      cursor = gt + 1;
      continue;
    }

    // Closing tag </tag>
    if (nextChar === "/") {
      const gt = html.indexOf(">", lt + 2);
      if (gt === -1) {
        break;
      }
      const closeName = html.slice(lt + 2, gt).trim().toLowerCase().split(/\s+/)[0] ?? "";
      if (closeName !== "" && (tagCounts.get(closeName) ?? 0) > 0) {
        for (let i = stack.length - 1; i >= 1; i -= 1) {
          const openTag = stack[i]?.tag;
          if (openTag === closeName) {
            popStackTo(i);
            break;
          }
          if (openTag === "template") {
            break;
          }
        }
      }
      cursor = gt + 1;
      continue;
    }

    // Check if this starts a valid tag name
    if (nextChar === undefined || !/[a-zA-Z]/.test(nextChar)) {
      pushText("<");
      cursor = lt + 1;
      continue;
    }

    const gt = findTagEnd(html, lt + 1);
    if (gt === -1) {
      pushText(html.slice(lt));
      break;
    }

    const inside = html.slice(lt + 1, gt);
    const nameMatch = /^([a-zA-Z][a-zA-Z0-9:-]*)/.exec(inside);
    if (nameMatch === null || nameMatch[1] === undefined) {
      pushText("<");
      cursor = lt + 1;
      continue;
    }

    const tag = nameMatch[1].toLowerCase();
    const rawAttrPart = inside.slice(nameMatch[1].length);
    const attrs = parseAttributes(rawAttrPart);

    // Handle raw-text elements (script, style, noscript, iframe, title, textarea).
    // In HTML5, "/>" NEVER self-closes raw-text elements.
    if (RAW_TEXT_TAGS.has(tag)) {
      const closeMatch = findRawTextClose(html, tag, gt + 1);
      const rawBody =
        closeMatch === null ? html.slice(gt + 1) : html.slice(gt + 1, closeMatch.start);
      const node: ElementNode = {
        kind: "element",
        tag,
        attrs,
        children: rawBody === "" ? [] : [{ kind: "text", text: rawBody }],
      };
      stack[stack.length - 1]?.children.push(node);
      cursor = closeMatch === null ? len : closeMatch.end;
      continue;
    }

    autoCloseOptionalTags(stack, popStackTo, tag);

    const node: ElementNode = {
      kind: "element",
      tag,
      attrs,
      children: [],
    };
    stack[stack.length - 1]?.children.push(node);

    // Only void elements are self-closing in HTML5; non-void tags with "/>" remain open.
    if (!VOID_TAGS.has(tag)) {
      pushElement(node);
    }
    cursor = gt + 1;
  }

  return root;
}

function isHiddenElement(node: ElementNode): boolean {
  if (Object.hasOwn(node.attrs, "hidden")) {
    return true;
  }
  if (node.tag === "dialog" && !Object.hasOwn(node.attrs, "open")) {
    return true;
  }
  const ariaHidden = node.attrs["aria-hidden"];
  if (ariaHidden !== undefined && ariaHidden.trim().toLowerCase() === "true") {
    return true;
  }
  const className = node.attrs["class"];
  if (className !== undefined && hasHiddenClassName(className)) {
    return true;
  }
  const style = node.attrs["style"];
  if (style !== undefined && hasHiddenInlineStyle(style)) {
    return true;
  }
  return false;
}

function pruneTree(root: ElementNode, extraStripTags: ReadonlySet<string>): ElementNode {
  const clonedRoot: ElementNode = {
    kind: "element",
    tag: root.tag,
    attrs: root.attrs,
    children: [],
  };
  const stack: Array<{ readonly src: ElementNode; readonly dst: ElementNode }> = [
    { src: root, dst: clonedRoot },
  ];

  while (stack.length > 0) {
    const frame = stack.pop()!;
    const childPairs: Array<{ readonly src: ElementNode; readonly dst: ElementNode }> = [];
    for (const child of frame.src.children) {
      if (child.kind === "text") {
        frame.dst.children.push(child);
        continue;
      }
      if (
        ALWAYS_STRIP_TAGS.has(child.tag) ||
        extraStripTags.has(child.tag) ||
        isHiddenElement(child)
      ) {
        continue;
      }
      const clonedChild: ElementNode = {
        kind: "element",
        tag: child.tag,
        attrs: child.attrs,
        children: [],
      };
      frame.dst.children.push(clonedChild);
      childPairs.push({ src: child, dst: clonedChild });
    }
    for (let i = childPairs.length - 1; i >= 0; i -= 1) {
      stack.push(childPairs[i]!);
    }
  }

  return clonedRoot;
}

const PRESERVED_DEEP_LEAF_TAGS = new Set([
  "p",
  "h1",
  "h2",
  "h3",
  "h4",
  "h5",
  "h6",
  "a",
  "code",
  "strong",
  "b",
  "em",
  "i",
  "br",
  "pre",
  "hr",
  "img",
]);

function createFlattenTarget(anchor: ElementNode): ElementNode {
  const emptyAttrs = Object.create(null) as Record<string, string>;
  if (anchor.tag === "ul" || anchor.tag === "ol" || anchor.tag === "menu") {
    const li: ElementNode = { kind: "element", tag: "li", attrs: emptyAttrs, children: [] };
    anchor.children.push(li);
    return li;
  }
  if (anchor.tag === "dl") {
    const dd: ElementNode = { kind: "element", tag: "dd", attrs: emptyAttrs, children: [] };
    anchor.children.push(dd);
    return dd;
  }
  if (anchor.tag === "tr") {
    const td: ElementNode = { kind: "element", tag: "td", attrs: emptyAttrs, children: [] };
    anchor.children.push(td);
    return td;
  }
  if (
    anchor.tag === "table" ||
    anchor.tag === "thead" ||
    anchor.tag === "tbody" ||
    anchor.tag === "tfoot"
  ) {
    const td: ElementNode = { kind: "element", tag: "td", attrs: emptyAttrs, children: [] };
    const tr: ElementNode = { kind: "element", tag: "tr", attrs: emptyAttrs, children: [td] };
    anchor.children.push(tr);
    return td;
  }
  return anchor;
}

function flattenSubtreeInto(srcChildren: readonly HtmlNode[], target: ElementNode): void {
  const stack: Array<HtmlNode | "space"> = [];
  for (let i = srcChildren.length - 1; i >= 0; i -= 1) {
    stack.push(srcChildren[i]!);
  }

  while (stack.length > 0) {
    const current = stack.pop()!;
    if (current === "space") {
      target.children.push({ kind: "text", text: " " });
      continue;
    }
    if (current.kind === "text") {
      target.children.push(current);
      continue;
    }

    const hasElementChild = current.children.some((child) => child.kind === "element");
    if (!hasElementChild && PRESERVED_DEEP_LEAF_TAGS.has(current.tag)) {
      target.children.push({
        kind: "element",
        tag: current.tag,
        attrs: current.attrs,
        children: [...current.children],
      });
      continue;
    }

    const addBoundarySpace = isPlainTextBlockSeparatorTag(current.tag);
    if (addBoundarySpace) {
      target.children.push({ kind: "text", text: " " });
      stack.push("space");
    }
    for (let i = current.children.length - 1; i >= 0; i -= 1) {
      stack.push(current.children[i]!);
    }
  }
}

function flattenDeepNodes(root: ElementNode, maxDepth = 128): ElementNode {
  const clonedRoot: ElementNode = {
    kind: "element",
    tag: root.tag,
    attrs: root.attrs,
    children: [],
  };
  const stack: Array<{
    readonly src: ElementNode;
    readonly dst: ElementNode;
    readonly depth: number;
  }> = [{ src: root, dst: clonedRoot, depth: 0 }];

  while (stack.length > 0) {
    const frame = stack.pop()!;
    if (frame.depth >= maxDepth) {
      const hasElementDescendant = frame.src.children.some((child) => child.kind === "element");
      if (!hasElementDescendant) {
        for (const child of frame.src.children) {
          frame.dst.children.push(child);
        }
      } else {
        const target = createFlattenTarget(frame.dst);
        flattenSubtreeInto(frame.src.children, target);
      }
      continue;
    }

    const nextFrames: Array<{
      readonly src: ElementNode;
      readonly dst: ElementNode;
      readonly depth: number;
    }> = [];
    for (const child of frame.src.children) {
      if (child.kind === "text") {
        frame.dst.children.push(child);
        continue;
      }
      const clonedChild: ElementNode = {
        kind: "element",
        tag: child.tag,
        attrs: child.attrs,
        children: [],
      };
      frame.dst.children.push(clonedChild);
      nextFrames.push({ src: child, dst: clonedChild, depth: frame.depth + 1 });
    }
    for (let i = nextFrames.length - 1; i >= 0; i -= 1) {
      stack.push(nextFrames[i]!);
    }
  }

  return clonedRoot;
}

function findFirstElement(node: ElementNode, tag: string): ElementNode | null {
  const stack: ElementNode[] = [];
  for (let i = node.children.length - 1; i >= 0; i -= 1) {
    const child = node.children[i];
    if (child?.kind === "element") {
      stack.push(child);
    }
  }
  while (stack.length > 0) {
    const current = stack.pop()!;
    if (current.tag === tag) {
      return current;
    }
    for (let i = current.children.length - 1; i >= 0; i -= 1) {
      const child = current.children[i];
      if (child?.kind === "element") {
        stack.push(child);
      }
    }
  }
  return null;
}

function findAllElements(node: ElementNode, tag: string, out: ElementNode[] = []): ElementNode[] {
  const stack: ElementNode[] = [];
  for (let i = node.children.length - 1; i >= 0; i -= 1) {
    const child = node.children[i];
    if (child?.kind === "element") {
      stack.push(child);
    }
  }
  while (stack.length > 0) {
    const current = stack.pop()!;
    if (current.tag === tag) {
      out.push(current);
    }
    for (let i = current.children.length - 1; i >= 0; i -= 1) {
      const child = current.children[i];
      if (child?.kind === "element") {
        stack.push(child);
      }
    }
  }
  return out;
}

function findTopLevelElements(
  node: ElementNode,
  tag: string,
  out: ElementNode[] = [],
): ElementNode[] {
  const stack: ElementNode[] = [];
  for (let i = node.children.length - 1; i >= 0; i -= 1) {
    const child = node.children[i];
    if (child?.kind === "element") {
      stack.push(child);
    }
  }
  while (stack.length > 0) {
    const current = stack.pop()!;
    if (current.tag === tag) {
      out.push(current);
      continue;
    }
    for (let i = current.children.length - 1; i >= 0; i -= 1) {
      const child = current.children[i];
      if (child?.kind === "element") {
        stack.push(child);
      }
    }
  }
  return out;
}

function sanitizeMetadataText(value: string): string {
  const stripped = value
    .replace(/<script\b[\s\S]*?(?:<\/script>|$)/gi, "")
    .replace(/<style\b[\s\S]*?(?:<\/style>|$)/gi, "")
    .replace(/<\/?[a-zA-Z][^>]*>/g, "");
  return sanitizeStaticInlineText(stripped);
}

function isPlainTextBlockSeparatorTag(tag: string): boolean {
  return (
    isBlockTag(tag) ||
    tag === "li" ||
    tag === "tr" ||
    tag === "dt" ||
    tag === "dd" ||
    tag === "td" ||
    tag === "th"
  );
}

function extractRawText(node: HtmlNode): string {
  const parts: string[] = [];
  const stack: HtmlNode[] = [node];
  while (stack.length > 0) {
    const current = stack.pop()!;
    if (current.kind === "text") {
      parts.push(current.text);
      continue;
    }
    for (let i = current.children.length - 1; i >= 0; i -= 1) {
      stack.push(current.children[i]!);
    }
  }
  return parts.join("");
}

function extractPlainText(node: HtmlNode): string {
  const parts: string[] = [];
  const stack: Array<HtmlNode | string> = [node];
  while (stack.length > 0) {
    const current = stack.pop()!;
    if (typeof current === "string") {
      parts.push(current);
      continue;
    }
    if (current.kind === "text") {
      parts.push(decodeHtmlEntities(current.text));
      continue;
    }
    if (current.tag === "br") {
      parts.push(" ");
      continue;
    }
    if (isPlainTextBlockSeparatorTag(current.tag)) {
      parts.push(" ");
      stack.push(" ");
    }
    for (let i = current.children.length - 1; i >= 0; i -= 1) {
      stack.push(current.children[i]!);
    }
  }
  return parts.join("");
}

function extractPlainTextExcluding(node: HtmlNode, excluded: ElementNode): string {
  const parts: string[] = [];
  const stack: Array<HtmlNode | string> = [node];
  while (stack.length > 0) {
    const current = stack.pop()!;
    if (typeof current === "string") {
      parts.push(current);
      continue;
    }
    if (current === excluded) {
      continue;
    }
    if (current.kind === "text") {
      parts.push(decodeHtmlEntities(current.text));
      continue;
    }
    if (current.tag === "br") {
      parts.push(" ");
      continue;
    }
    if (isBlockTag(current.tag)) {
      parts.push(" ");
      stack.push(" ");
    }
    for (let i = current.children.length - 1; i >= 0; i -= 1) {
      stack.push(current.children[i]!);
    }
  }
  return parts.join("");
}

function isDisallowedHrefCandidate(candidate: string): boolean {
  if (
    candidate.startsWith("//") ||
    candidate.startsWith("/\\") ||
    candidate.startsWith("\\")
  ) {
    return true;
  }
  const schemeMatch = /^([a-zA-Z][a-zA-Z0-9+.-]*):/.exec(candidate);
  if (schemeMatch !== null) {
    const scheme = schemeMatch[1]?.toLowerCase();
    return scheme !== "http" && scheme !== "https" && scheme !== "mailto";
  }
  return false;
}

function sanitizeHref(rawHref: string | undefined): string | null {
  if (rawHref === undefined || rawHref.includes("\\")) {
    return null;
  }
  const cleaned = sanitizeStaticInlineText(rawHref).replace(/\p{Cf}/gu, "").trim();
  if (cleaned === "" || cleaned.includes("\\")) {
    return null;
  }
  const compacted = cleaned.replace(/[\s\u0000-\u001f\u007f-\u009f\p{Cf}]+/gu, "");
  if (cleaned.startsWith("//") || isDisallowedHrefCandidate(compacted)) {
    return null;
  }
  const decodedCompacted = decodeHtmlEntities(compacted).replace(
    /[\s\u0000-\u001f\u007f-\u009f\p{Cf}]+/gu,
    "",
  );
  if (isDisallowedHrefCandidate(decodedCompacted)) {
    return null;
  }
  const hasAllowedScheme = /^(?:https?|mailto):/i.test(compacted);
  if (
    !hasAllowedScheme &&
    !compacted.startsWith("/") &&
    !compacted.startsWith("./") &&
    !compacted.startsWith("../") &&
    !compacted.startsWith("#") &&
    !compacted.startsWith("?")
  ) {
    const delimIdx = compacted.search(/[/?#]/);
    const prefix = delimIdx === -1 ? compacted : compacted.slice(0, delimIdx);
    if (prefix.includes("&")) {
      return null;
    }
  }
  return cleaned;
}

function escapeMarkdownLinkLabel(label: string): string {
  return label.replace(/[\\[\]]/g, "\\$&");
}

function wrapInlineEmphasis(raw: string, marker: "**" | "*"): string {
  const trimmed = raw.trim();
  if (trimmed === "") {
    return raw === "" ? "" : " ";
  }
  const lead = /^\s/.test(raw) ? " " : "";
  const trail = /\s$/.test(raw) ? " " : "";
  return `${lead}${marker}${trimmed}${marker}${trail}`;
}

function formatInlineCode(rawText: string): string {
  const code = sanitizeStaticInlineText(decodeHtmlEntities(rawText));
  if (code === "") {
    return "";
  }
  const backtickRuns = code.match(/`+/g);
  const maxRun =
    backtickRuns === null ? 0 : Math.max(...backtickRuns.map((run) => run.length));
  const fence = "`".repeat(maxRun + 1);
  const needsPadding = code.startsWith("`") || code.endsWith("`");
  return needsPadding ? `${fence} ${code} ${fence}` : `${fence}${code}${fence}`;
}

function formatCodeBlock(node: ElementNode): string {
  const firstChild = node.children.find(
    (child): child is ElementNode => child.kind === "element" && child.tag === "code",
  );
  const codeNode = firstChild ?? node;
  let lang = "";
  const className = codeNode.attrs["class"] ?? "";
  const langMatch = /(?:^|\s)(?:language|lang)-([a-zA-Z0-9_+-]+)/i.exec(className);
  if (langMatch?.[1] !== undefined) {
    lang = langMatch[1].toLowerCase();
  }

  const decoded = sanitizeStaticMarkdown(decodeHtmlEntities(extractRawText(codeNode)))
    .replace(/^\n+/, "")
    .replace(/\n+$/, "");

  const fenceRuns = decoded.match(/`{3,}/g);
  const maxTicks =
    fenceRuns === null ? 2 : Math.max(...fenceRuns.map((run) => run.length));
  const fence = "`".repeat(Math.max(3, maxTicks + 1));

  return `\n\n${fence}${lang}\n${decoded}\n${fence}\n\n`;
}

function renderInlineNodes(nodes: readonly HtmlNode[]): string {
  let out = "";
  for (const node of nodes) {
    out += renderInlineNode(node);
  }
  return out;
}

function renderInlineNode(node: HtmlNode): string {
  if (node.kind === "text") {
    return sanitizeStaticMarkdown(decodeHtmlEntities(node.text)).replace(/[ \t\n]+/g, " ");
  }

  switch (node.tag) {
    case "br":
      return "\n";
    case "code":
      return formatInlineCode(extractRawText(node));
    case "strong":
    case "b": {
      return wrapInlineEmphasis(renderInlineNodes(node.children), "**");
    }
    case "em":
    case "i": {
      return wrapInlineEmphasis(renderInlineNodes(node.children), "*");
    }
    case "a": {
      const rawLabel = renderInlineNodes(node.children);
      const label = sanitizeStaticInlineText(rawLabel);
      const safeHref = sanitizeHref(node.attrs["href"]);
      if (label === "") {
        return rawLabel === "" ? "" : " ";
      }
      const lead = /^\s/.test(rawLabel) ? " " : "";
      const trail = /\s$/.test(rawLabel) ? " " : "";
      if (safeHref === null) {
        return `${lead}${label}${trail}`;
      }
      const escapedLabel = escapeMarkdownLinkLabel(label);
      const escapedHref = safeHref
        .replace(/\(/g, "%28")
        .replace(/\)/g, "%29")
        .replace(/</g, "%3C")
        .replace(/>/g, "%3E")
        .replace(/\s/g, "%20");
      return `${lead}[${escapedLabel}](${escapedHref})${trail}`;
    }
    case "img": {
      const alt = sanitizeStaticInlineText(node.attrs["alt"] ?? "");
      return alt;
    }
    default:
      return renderInlineNodes(node.children);
  }
}

function renderTable(node: ElementNode): string {
  const rowNodes: ElementNode[] = [];
  let hasExplicitHeader = false;

  const collectRows = (container: ElementNode, inThead: boolean): void => {
    for (const child of container.children) {
      if (child.kind !== "element") {
        continue;
      }
      if (child.tag === "thead") {
        hasExplicitHeader = true;
        collectRows(child, true);
      } else if (child.tag === "tbody" || child.tag === "tfoot") {
        collectRows(child, false);
      } else if (child.tag === "tr") {
        if (inThead) {
          hasExplicitHeader = true;
        }
        rowNodes.push(child);
      }
    }
  };
  collectRows(node, false);

  const rows: string[][] = [];
  for (const tr of rowNodes) {
    const cells: string[] = [];
    for (const child of tr.children) {
      if (child.kind !== "element" || (child.tag !== "th" && child.tag !== "td")) {
        continue;
      }
      const cellText = sanitizeStaticInlineText(renderInlineNodes(child.children))
        .replace(/\|/g, "\\|");
      cells.push(cellText);
    }
    if (cells.length > 0) {
      rows.push(cells);
    }
  }

  if (rows.length === 0) {
    return "";
  }

  const columnCount = Math.max(...rows.map((row) => row.length));
  const padRow = (row: readonly string[]): string => {
    const padded = Array.from({ length: columnCount }, (_, i) => row[i] ?? "");
    return `| ${padded.join(" | ")} |`;
  };

  const headerRow = rows[0] ?? [];
  const separator = `| ${Array.from({ length: columnCount }, () => "---").join(" | ")} |`;
  const bodyRows = hasExplicitHeader || rows.length > 1 ? rows.slice(1) : [];

  const lines = [padRow(headerRow), separator, ...bodyRows.map(padRow)];
  return `\n\n${lines.join("\n")}\n\n`;
}

interface RenderContext {
  readonly headings: string[];
  readonly pageTitleLower: string;
  skippedFirstMatchingH1: boolean;
  firstParagraph: string | null;
}

function isListContainer(node: ElementNode): boolean {
  return (
    node.tag === "ul" ||
    node.tag === "ol" ||
    (node.tag === "menu" && node.children.some((c) => c.kind === "element" && c.tag === "li"))
  );
}

function renderList(node: ElementNode, ctx: RenderContext, depth: number): string {
  const ordered = node.tag === "ol";
  const indent = "  ".repeat(depth);
  const lines: string[] = [];
  let itemNumber = 1;

  for (const child of node.children) {
    if (child.kind !== "element" || child.tag !== "li") {
      continue;
    }

    const prefix = ordered ? `${itemNumber}. ` : "- ";
    const continuationIndent = " ".repeat(indent.length + prefix.length);
    itemNumber += 1;

    const segments: Array<
      { readonly kind: "nested_list"; readonly text: string } | { readonly kind: "block"; readonly text: string }
    > = [];
    let inlineParts: HtmlNode[] = [];

    const flushInline = (): void => {
      if (inlineParts.length === 0) {
        return;
      }
      const rendered = sanitizeStaticInlineText(renderInlineNodes(inlineParts));
      inlineParts = [];
      if (rendered !== "") {
        segments.push({ kind: "block", text: rendered });
      }
    };

    for (const liChild of child.children) {
      if (liChild.kind === "element" && isListContainer(liChild)) {
        flushInline();
        const renderedNested = renderList(liChild, ctx, depth + 1).trimEnd();
        if (renderedNested !== "") {
          segments.push({ kind: "nested_list", text: renderedNested });
        }
      } else if (liChild.kind === "element" && isBlockTag(liChild.tag)) {
        flushInline();
        const renderedBlock = renderBlockNode(liChild, ctx)
          .replace(/\n{3,}/g, "\n\n")
          .trim();
        if (renderedBlock !== "") {
          segments.push({ kind: "block", text: renderedBlock });
        }
      } else {
        inlineParts.push(liChild);
      }
    }
    flushInline();

    let emittedMarker = false;
    for (const segment of segments) {
      if (segment.kind === "nested_list") {
        lines.push(segment.text);
        continue;
      }

      const blockLines = segment.text.split("\n");
      if (!emittedMarker) {
        emittedMarker = true;
        const [firstLine = "", ...restLines] = blockLines;
        lines.push(`${indent}${prefix}${firstLine}`);
        for (const restLine of restLines) {
          lines.push(restLine === "" ? "" : `${continuationIndent}${restLine}`);
        }
      } else {
        lines.push("");
        for (const blockLine of blockLines) {
          lines.push(blockLine === "" ? "" : `${continuationIndent}${blockLine}`);
        }
      }
    }
  }

  if (lines.length === 0) {
    return "";
  }
  return depth === 0 ? `\n\n${lines.join("\n")}\n\n` : `\n${lines.join("\n")}`;
}

function renderDefinitionList(node: ElementNode): string {
  const lines: string[] = [];
  let currentTerm: string | null = null;

  for (const child of node.children) {
    if (child.kind !== "element") {
      continue;
    }
    if (child.tag === "dt") {
      const term = sanitizeStaticInlineText(renderInlineNodes(child.children));
      if (term !== "") {
        currentTerm = term;
      }
    } else if (child.tag === "dd") {
      const def = sanitizeStaticInlineText(renderInlineNodes(child.children));
      if (currentTerm !== null && def !== "") {
        lines.push(`- **${currentTerm}**: ${def}`);
        currentTerm = null;
      } else if (def !== "") {
        lines.push(`- ${def}`);
      }
    }
  }

  return lines.length === 0 ? "" : `\n\n${lines.join("\n")}\n\n`;
}

function isBlockTag(tag: string): boolean {
  return (
    tag === "p" ||
    tag === "div" ||
    tag === "section" ||
    tag === "article" ||
    tag === "main" ||
    tag === "header" ||
    tag === "blockquote" ||
    tag === "pre" ||
    tag === "ul" ||
    tag === "ol" ||
    tag === "dl" ||
    tag === "table" ||
    tag === "hr" ||
    tag === "figure" ||
    tag === "figcaption" ||
    tag === "details" ||
    tag === "summary" ||
    tag === "address" ||
    tag === "dialog" ||
    tag === "hgroup" ||
    tag === "search" ||
    tag === "menu" ||
    tag.includes("-") ||
    /^h[1-6]$/.test(tag)
  );
}

function renderBlockChildren(nodes: readonly HtmlNode[], ctx: RenderContext): string {
  let out = "";
  let inlineBuffer: HtmlNode[] = [];

  const flushInline = (): void => {
    if (inlineBuffer.length === 0) {
      return;
    }
    const rendered = sanitizeStaticInlineText(renderInlineNodes(inlineBuffer));
    inlineBuffer = [];
    if (rendered !== "") {
      out += `\n\n${rendered}\n\n`;
    }
  };

  for (const child of nodes) {
    if (child.kind === "element" && isBlockTag(child.tag)) {
      flushInline();
      out += renderBlockNode(child, ctx);
    } else {
      inlineBuffer.push(child);
    }
  }
  flushInline();

  return out;
}

function renderBlockNode(node: ElementNode, ctx: RenderContext): string {
  if (/^h([1-6])$/.test(node.tag)) {
    const level = Number(node.tag.slice(1));
    const plainHeading = sanitizeStaticInlineText(extractPlainText(node));
    const renderedHeading = sanitizeStaticInlineText(renderInlineNodes(node.children));
    if (renderedHeading === "") {
      return "";
    }
    if (level === 2 || level === 3) {
      ctx.headings.push(plainHeading);
    }
    if (
      level === 1 &&
      !ctx.skippedFirstMatchingH1 &&
      plainHeading.toLowerCase() === ctx.pageTitleLower
    ) {
      ctx.skippedFirstMatchingH1 = true;
      return "";
    }
    return `\n\n${"#".repeat(level)} ${renderedHeading}\n\n`;
  }

  switch (node.tag) {
    case "pre":
      return formatCodeBlock(node);
    case "table":
      return renderTable(node);
    case "ul":
    case "ol":
      return renderList(node, ctx, 0);
    case "menu":
      return isListContainer(node)
        ? renderList(node, ctx, 0)
        : renderBlockChildren(node.children, ctx);
    case "dl":
      return renderDefinitionList(node);
    case "blockquote": {
      const inner = renderBlockChildren(node.children, ctx)
        .replace(/\n{3,}/g, "\n\n")
        .trim();
      if (inner === "") {
        return "";
      }
      const quoted = inner
        .split("\n")
        .map((line) => (line.trim() === "" ? ">" : `> ${line}`))
        .join("\n");
      return `\n\n${quoted}\n\n`;
    }
    case "hr":
      return "\n\n---\n\n";
    case "p": {
      const text = sanitizeStaticInlineText(renderInlineNodes(node.children));
      if (text === "") {
        return "";
      }
      if (ctx.firstParagraph === null) {
        const plain = sanitizeStaticInlineText(extractPlainText(node));
        if (plain !== "") {
          ctx.firstParagraph = plain;
        }
      }
      return `\n\n${text}\n\n`;
    }
    case "div":
    case "section":
    case "article":
    case "main":
    case "header":
    case "figure":
    case "figcaption":
    case "details":
    case "summary":
    case "address":
    case "dialog":
    case "hgroup":
    case "search":
      return renderBlockChildren(node.children, ctx);
    default: {
      if (node.tag.includes("-")) {
        return renderBlockChildren(node.children, ctx);
      }
      const text = sanitizeStaticInlineText(renderInlineNodes([node]));
      return text === "" ? "" : `\n\n${text}\n\n`;
    }
  }
}

function normalizeBasePath(basePath: string | undefined): string {
  if (basePath === undefined || basePath === "" || basePath === "/") {
    return "";
  }
  const withLeading = basePath.startsWith("/") ? basePath : `/${basePath}`;
  return withLeading.replace(/\/+$/, "");
}

function normalizeRelativeHtmlPath(relativeHtmlPath: string): string {
  return relativeHtmlPath
    .replace(/\\/g, "/")
    .replace(/^\.\//, "")
    .replace(/^\/+/, "");
}

function stripSiteNameSuffix(title: string, siteName: string | undefined): string {
  if (siteName === undefined || siteName.trim() === "") {
    return title;
  }
  const normalizedSite = siteName.trim().toLowerCase();
  for (const sep of [" | ", " - ", " \u2014 ", " \u2013 "]) {
    const idx = title.toLowerCase().lastIndexOf(`${sep}${normalizedSite}`);
    if (idx > 0 && idx + sep.length + normalizedSite.length === title.length) {
      return title.slice(0, idx).trim();
    }
  }
  return title;
}

function normalizeDate(raw: string | null): string | null {
  if (raw === null) {
    return null;
  }
  const cleaned = sanitizeStaticInlineText(raw);
  if (cleaned === "") {
    return null;
  }
  const isoMatch = ISO_DATE_PREFIX.exec(cleaned);
  return isoMatch?.[1] ?? cleaned;
}

function truncateText(text: string, maxLength: number): string {
  if (text.length <= maxLength) {
    return text;
  }
  return `${text.slice(0, maxLength - 3).trimEnd()}...`;
}

function encodeStaticPathSegments(relativePath: string): string {
  return relativePath
    .split("/")
    .map((segment) => encodeURIComponent(segment))
    .join("/");
}

/**
 * Extracts structured page metadata and clean, sanitized Markdown from an HTML document.
 * Strips comments, executable/embedded elements, hidden prompt-injection elements,
 * navigation chrome, and dangerous link schemes.
 */
export function extractStaticPageFromHtml(
  input: ExtractStaticPageInput,
): ExtractedStaticPage {
  const relPath = normalizeRelativeHtmlPath(input.relativeHtmlPath);
  const id = input.id ?? relPath.replace(/\.html?$/i, "");
  const normalizedBasePath = normalizeBasePath(input.basePath);

  const encodedRelPath = encodeStaticPathSegments(relPath);
  const encodedMdPath = encodeStaticPathSegments(`${id}.md`);

  const rawUrl = relPath.toLowerCase() === "index.html" || relPath.toLowerCase() === "index.htm"
    ? "/"
    : `/${encodedRelPath}`;
  const url = assertSafeStaticSitePath(
    "url",
    normalizedBasePath === ""
      ? rawUrl
      : rawUrl === "/"
        ? `${normalizedBasePath}/`
        : `${normalizedBasePath}${rawUrl}`,
  );
  const markdownUrl = assertSafeStaticSitePath(
    "markdownUrl",
    `${normalizedBasePath}/${encodedMdPath}`,
  );

  const doc = parseHtmlDocument(input.html);
  const head = findFirstElement(doc, "head") ?? doc;

  // Extract metadata from <head>
  const titleNode = findFirstElement(head, "title");
  const rawTitleValue =
    titleNode !== null ? sanitizeMetadataText(decodeHtmlEntities(extractRawText(titleNode))) : "";
  const rawTitle = rawTitleValue === "" ? null : rawTitleValue;

  const metaNodes = findAllElements(head, "meta");
  let description: string | null = null;
  let author: string | null = null;
  let date: string | null = null;
  let category: string | null = null;
  const rawTags: string[] = [];

  for (const meta of metaNodes) {
    const name = (meta.attrs["name"] ?? "").trim().toLowerCase();
    const property = (meta.attrs["property"] ?? "").trim().toLowerCase();
    const content = sanitizeMetadataText(meta.attrs["content"] ?? "");
    if (content === "") {
      continue;
    }

    if (name === "description" && description === null) {
      description = content;
    } else if (property === "og:description" && description === null) {
      description = content;
    } else if ((name === "author" || property === "article:author") && author === null) {
      author = content;
    } else if ((property === "article:published_time" || name === "date") && date === null) {
      date = normalizeDate(content);
    } else if ((property === "article:section" || name === "category") && category === null) {
      category = content;
    } else if (name === "keywords") {
      for (const part of content.split(",")) {
        const cleaned = sanitizeStaticInlineText(part);
        if (cleaned !== "") {
          rawTags.push(cleaned);
        }
      }
    } else if (property === "article:tag") {
      rawTags.push(content);
    }
  }

  // Deduplicate tags preserving order (case-insensitive)
  const seenTags = new Set<string>();
  const tags: string[] = [];
  for (const tag of rawTags) {
    const key = tag.toLowerCase();
    if (!seenTags.has(key)) {
      seenTags.add(key);
      tags.push(tag);
    }
  }

  // Prune always-stripped & hidden elements before selecting content root
  const body = findFirstElement(doc, "body") ?? doc;
  const sanitizedBody = pruneTree(body, new Set());
  const mainNode = findFirstElement(sanitizedBody, "main");

  let contentRoot: ElementNode;
  let isSingleArticle = false;
  if (mainNode !== null) {
    const prunedMain = pruneTree(mainNode, CHROME_STRIP_TAGS);
    const mainArticles = findTopLevelElements(prunedMain, "article");
    const onlyArticle = mainArticles.length === 1 ? mainArticles[0] : undefined;
    const siblingText =
      onlyArticle === undefined
        ? ""
        : sanitizeStaticInlineText(extractPlainTextExcluding(prunedMain, onlyArticle));
    if (onlyArticle !== undefined && siblingText === "") {
      isSingleArticle = true;
      contentRoot = onlyArticle;
    } else {
      contentRoot = prunedMain;
    }
  } else {
    const prunedBody = pruneTree(sanitizedBody, BODY_FALLBACK_STRIP_TAGS);
    const bodyArticles = findTopLevelElements(prunedBody, "article");
    const onlyArticle = bodyArticles.length === 1 ? bodyArticles[0] : undefined;
    const siblingText =
      onlyArticle === undefined
        ? ""
        : sanitizeStaticInlineText(extractPlainTextExcluding(prunedBody, onlyArticle));
    if (onlyArticle !== undefined && siblingText === "") {
      isSingleArticle = true;
      contentRoot = onlyArticle;
    } else {
      contentRoot = prunedBody;
    }
  }

  // Flatten deeply nested containers after pruning so rendering stays bounded in stack depth.
  contentRoot = flattenDeepNodes(contentRoot, 128);

  // Only fall back to <time datetime="..."> inside a single <article> root so listing/about
  // pages with sidebar "Recent Posts" <time> elements stay kind: "page".
  if (date === null && isSingleArticle) {
    const timeNode = findFirstElement(contentRoot, "time");
    const dt = timeNode?.attrs["datetime"];
    if (dt !== undefined) {
      date = normalizeDate(dt);
    }
  }

  const firstH1 = findFirstElement(contentRoot, "h1");
  const h1Text = firstH1 !== null ? sanitizeStaticInlineText(extractPlainText(firstH1)) : "";
  const strippedTitle =
    rawTitle !== null ? stripSiteNameSuffix(rawTitle, input.siteName) : "";

  const title =
    (isSingleArticle && h1Text !== "" ? h1Text : "") ||
    strippedTitle ||
    h1Text ||
    id;

  const kind: StaticPageKind = date !== null || category !== null ? "article" : "page";

  const renderCtx: RenderContext = {
    headings: [],
    pageTitleLower: title.toLowerCase(),
    skippedFirstMatchingH1: false,
    firstParagraph: null,
  };

  const bodyMarkdown = sanitizeStaticMarkdown(renderBlockChildren(contentRoot.children, renderCtx))
    .replace(/\n{3,}/g, "\n\n")
    .trim();

  const metaParts: string[] = [];
  if (date !== null) {
    metaParts.push(`Date: ${date}`);
  }
  if (author !== null) {
    metaParts.push(`Author: ${author}`);
  }
  if (category !== null) {
    metaParts.push(`Category: ${category}`);
  }
  if (tags.length > 0) {
    metaParts.push(`Tags: ${tags.join(", ")}`);
  }

  const headerLines = [`# ${title}`];
  if (kind === "article" && metaParts.length > 0) {
    headerLines.push("", metaParts.join(" | "));
  }
  if (bodyMarkdown !== "") {
    headerLines.push("", bodyMarkdown);
  }

  const markdown = `${sanitizeStaticMarkdown(headerLines.join("\n"))
    .replace(/\n{3,}/g, "\n\n")
    .trim()}\n`;

  const plainBodyText = sanitizeStaticInlineText(extractPlainText(contentRoot));
  const words = plainBodyText === "" ? [] : plainBodyText.split(/\s+/);
  const wordCount = words.length;
  const readingTimeMin = wordCount === 0 ? 0 : Math.max(1, Math.ceil(wordCount / 220));

  const excerptSource = description ?? renderCtx.firstParagraph ?? plainBodyText;
  const excerpt = truncateText(sanitizeStaticInlineText(excerptSource), 240);

  const searchText = sanitizeStaticInlineText(
    [title, renderCtx.headings.join(" "), tags.join(" "), plainBodyText]
      .filter((part) => part !== "")
      .join(" "),
  ).slice(0, 20_000);

  const page: StaticPageRecord = {
    id,
    url,
    markdownUrl,
    kind,
    title,
    date,
    author,
    category,
    tags,
    wordCount,
    readingTimeMin,
    headings: renderCtx.headings,
    excerpt,
    searchText,
  };

  return {
    page,
    markdown,
    rawTitle,
    description,
  };
}
