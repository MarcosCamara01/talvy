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

const HIDDEN_CLASSES = new Set(["sr-only", "visually-hidden"]);

const HIDDEN_STYLE_PATTERNS = [
  /(?:^|;)\s*display\s*:\s*none(?:\s*!important)?(?:\s*;|\s*$)/i,
  /(?:^|;)\s*visibility\s*:\s*(?:hidden|collapse)(?:\s*!important)?(?:\s*;|\s*$)/i,
  /(?:^|;)\s*content-visibility\s*:\s*hidden(?:\s*!important)?(?:\s*;|\s*$)/i,
  /(?:^|;)\s*opacity\s*:\s*(?:0+(?:\.0+)?|\.0+)(?:\s*!important)?(?:\s*;|\s*$)/i,
  /(?:^|;)\s*font-size\s*:\s*(?:0+(?:\.0+)?|\.0+)(?:[a-z%]+)?(?:\s*!important)?(?:\s*;|\s*$)/i,
  /(?:^|;)\s*clip-path\s*:\s*(?:inset\(\s*(?:100%(?:\s+[^)]*)?|50%\s*)\)|circle\(\s*0(?:[a-z%]+)?(?:\s+[^)]*)?\))(?:\s*!important)?(?:\s*;|\s*$)/i,
  /(?:^|;)\s*clip\s*:\s*rect\(\s*0(?:px)?[\s,]+0(?:px)?[\s,]+0(?:px)?[\s,]+0(?:px)?\s*\)(?:\s*!important)?(?:\s*;|\s*$)/i,
];

const ZERO_WIDTH_STYLE_PATTERN =
  /(?:^|;)\s*(?:max-)?width\s*:\s*(?:0+(?:\.0+)?|\.0+)(?:[a-z%]+)?(?:\s*!important)?(?:\s*;|\s*$)/i;
const ZERO_HEIGHT_STYLE_PATTERN =
  /(?:^|;)\s*(?:max-)?height\s*:\s*(?:0+(?:\.0+)?|\.0+)(?:[a-z%]+)?(?:\s*!important)?(?:\s*;|\s*$)/i;
const OVERFLOW_HIDDEN_STYLE_PATTERN =
  /(?:^|;)\s*overflow(?:-[xy])?\s*:\s*(?:hidden|clip)(?:\s*!important)?(?:\s*;|\s*$)/i;

const ISO_DATE_PREFIX = /^(\d{4}-\d{2}-\d{2})/;

/** Decodes common named and numeric HTML entities safely. */
export function decodeHtmlEntities(input: string): string {
  return input.replace(/&(?:#x([0-9a-fA-F]+)|#([0-9]+)|([a-zA-Z][a-zA-Z0-9]+));/g, (match, hex, dec, name) => {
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
      const replacement = NAMED_ENTITIES[name.toLowerCase()];
      if (replacement !== undefined) {
        return replacement;
      }
    }
    return match;
  });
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
  targets: ReadonlySet<string>,
  barriers: ReadonlySet<string>,
): boolean {
  for (let i = stack.length - 1; i >= 1; i -= 1) {
    const openTag = stack[i]?.tag;
    if (openTag === undefined) {
      break;
    }
    if (targets.has(openTag)) {
      stack.length = i;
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

function autoCloseOptionalTags(stack: ElementNode[], nextTag: string): void {
  if (P_CLOSING_TAGS.has(nextTag)) {
    autoCloseMatchingTag(stack, TAG_P_SET, P_SCOPE_BARRIERS);
  }
  if (nextTag === "li") {
    autoCloseMatchingTag(stack, TAG_LI_SET, LIST_SCOPE_BARRIERS);
  } else if (nextTag === "dt" || nextTag === "dd") {
    autoCloseMatchingTag(stack, TAG_DT_DD_SET, DL_SCOPE_BARRIERS);
  } else if (nextTag === "td" || nextTag === "th") {
    autoCloseMatchingTag(stack, TAG_TD_TH_SET, CELL_SCOPE_BARRIERS);
  } else if (nextTag === "tr") {
    if (!autoCloseMatchingTag(stack, TAG_TR_SET, ROW_SCOPE_BARRIERS)) {
      autoCloseMatchingTag(stack, TAG_TD_TH_SET, ROW_SCOPE_BARRIERS);
    }
  } else if (nextTag === "thead" || nextTag === "tbody" || nextTag === "tfoot") {
    autoCloseMatchingTag(stack, TAG_TABLE_SECTION_SET, SECTION_SCOPE_BARRIERS);
  } else if (nextTag === "body") {
    autoCloseMatchingTag(stack, TAG_HEAD_SET, TAG_HTML_SET);
  }
}

function parseAttributes(rawAttrs: string): Record<string, string> {
  const attrs: Record<string, string> = {};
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
      attrs[name] = "";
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

    attrs[name] = decodeHtmlEntities(value);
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
  const root: ElementNode = { kind: "element", tag: "#document", attrs: {}, children: [] };
  const stack: ElementNode[] = [root];
  let cursor = 0;
  const len = html.length;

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
      if (closeName !== "") {
        for (let i = stack.length - 1; i >= 1; i -= 1) {
          if (stack[i]?.tag === closeName) {
            stack.length = i;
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

    autoCloseOptionalTags(stack, tag);

    const node: ElementNode = {
      kind: "element",
      tag,
      attrs,
      children: [],
    };
    stack[stack.length - 1]?.children.push(node);

    // Only void elements are self-closing in HTML5; non-void tags with "/>" remain open.
    if (!VOID_TAGS.has(tag)) {
      stack.push(node);
    }
    cursor = gt + 1;
  }

  return root;
}

function isHiddenElement(node: ElementNode): boolean {
  if ("hidden" in node.attrs) {
    return true;
  }
  const ariaHidden = node.attrs["aria-hidden"];
  if (ariaHidden !== undefined && ariaHidden.trim().toLowerCase() === "true") {
    return true;
  }
  const className = node.attrs["class"];
  if (className !== undefined) {
    for (const token of className.toLowerCase().split(/\s+/)) {
      if (HIDDEN_CLASSES.has(token)) {
        return true;
      }
    }
  }
  const style = node.attrs["style"];
  if (style !== undefined) {
    const cleanedStyle = decodeCssEscapes(style.replace(/\/\*[\s\S]*?\*\//g, ""));
    for (const pattern of HIDDEN_STYLE_PATTERNS) {
      if (pattern.test(cleanedStyle)) {
        return true;
      }
    }
    if (
      ZERO_WIDTH_STYLE_PATTERN.test(cleanedStyle) &&
      ZERO_HEIGHT_STYLE_PATTERN.test(cleanedStyle) &&
      OVERFLOW_HIDDEN_STYLE_PATTERN.test(cleanedStyle)
    ) {
      return true;
    }
  }
  return false;
}

function pruneTree(node: ElementNode, extraStripTags: ReadonlySet<string>): ElementNode {
  const nextChildren: HtmlNode[] = [];
  for (const child of node.children) {
    if (child.kind === "text") {
      nextChildren.push(child);
      continue;
    }
    if (
      ALWAYS_STRIP_TAGS.has(child.tag) ||
      extraStripTags.has(child.tag) ||
      isHiddenElement(child)
    ) {
      continue;
    }
    nextChildren.push(pruneTree(child, extraStripTags));
  }
  return {
    kind: "element",
    tag: node.tag,
    attrs: node.attrs,
    children: nextChildren,
  };
}

function findFirstElement(node: ElementNode, tag: string): ElementNode | null {
  for (const child of node.children) {
    if (child.kind !== "element") {
      continue;
    }
    if (child.tag === tag) {
      return child;
    }
    const nested = findFirstElement(child, tag);
    if (nested !== null) {
      return nested;
    }
  }
  return null;
}

function findAllElements(node: ElementNode, tag: string, out: ElementNode[] = []): ElementNode[] {
  for (const child of node.children) {
    if (child.kind !== "element") {
      continue;
    }
    if (child.tag === tag) {
      out.push(child);
    }
    findAllElements(child, tag, out);
  }
  return out;
}

function findTopLevelElements(
  node: ElementNode,
  tag: string,
  out: ElementNode[] = [],
): ElementNode[] {
  for (const child of node.children) {
    if (child.kind !== "element") {
      continue;
    }
    if (child.tag === tag) {
      out.push(child);
      continue;
    }
    findTopLevelElements(child, tag, out);
  }
  return out;
}

function sanitizeMetadataText(raw: string): string {
  const strippedRaw = raw
    .replace(/<script\b[\s\S]*?(?:<\/script>|$)/gi, "")
    .replace(/<style\b[\s\S]*?(?:<\/style>|$)/gi, "")
    .replace(/<\/?[a-zA-Z][^>]*>/g, "");
  const decoded = decodeHtmlEntities(strippedRaw)
    .replace(/<script\b[\s\S]*?(?:<\/script>|$)/gi, "")
    .replace(/<style\b[\s\S]*?(?:<\/style>|$)/gi, "")
    .replace(/<\/?[a-zA-Z][^>]*>/g, "");
  return sanitizeStaticInlineText(decoded);
}

function extractRawText(node: HtmlNode): string {
  if (node.kind === "text") {
    return node.text;
  }
  return node.children.map(extractRawText).join("");
}

function extractPlainText(node: HtmlNode): string {
  if (node.kind === "text") {
    return decodeHtmlEntities(node.text);
  }
  if (node.tag === "br") {
    return " ";
  }
  const inner = node.children.map(extractPlainText).join("");
  if (
    isBlockTag(node.tag) ||
    node.tag === "li" ||
    node.tag === "tr" ||
    node.tag === "dt" ||
    node.tag === "dd" ||
    node.tag === "td" ||
    node.tag === "th"
  ) {
    return ` ${inner} `;
  }
  return inner;
}

function extractPlainTextExcluding(node: HtmlNode, excluded: ElementNode): string {
  if (node === excluded) {
    return "";
  }
  if (node.kind === "text") {
    return decodeHtmlEntities(node.text);
  }
  if (node.tag === "br") {
    return " ";
  }
  const inner = node.children
    .map((child) => extractPlainTextExcluding(child, excluded))
    .join("");
  return isBlockTag(node.tag) ? ` ${inner} ` : inner;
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
  if (cleaned.startsWith("//") || compacted.startsWith("//")) {
    return null;
  }
  const schemeMatch = /^([a-zA-Z][a-zA-Z0-9+.-]*):/.exec(compacted);
  if (schemeMatch !== null) {
    const scheme = schemeMatch[1]?.toLowerCase();
    if (scheme !== "http" && scheme !== "https" && scheme !== "mailto") {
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

  const rawUrl = relPath.toLowerCase() === "index.html" || relPath.toLowerCase() === "index.htm"
    ? "/"
    : `/${relPath}`;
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
    `${normalizedBasePath}/${id}.md`,
  );

  const doc = parseHtmlDocument(input.html);
  const head = findFirstElement(doc, "head") ?? doc;

  // Extract metadata from <head>
  const titleNode = findFirstElement(head, "title");
  const rawTitleValue = titleNode !== null ? sanitizeMetadataText(extractRawText(titleNode)) : "";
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
