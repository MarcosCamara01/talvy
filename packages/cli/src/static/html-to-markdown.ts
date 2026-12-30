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
  "template",
  "title",
  "textarea",
]);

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
  /(?:^|;)\s*visibility\s*:\s*hidden(?:\s*!important)?(?:\s*;|\s*$)/i,
  /(?:^|;)\s*opacity\s*:\s*0(?:\.0+)?(?:\s*!important)?(?:\s*;|\s*$)/i,
  /(?:^|;)\s*font-size\s*:\s*0(?:px|em|rem|%|pt)?(?:\s*!important)?(?:\s*;|\s*$)/i,
];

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

function stripHtmlComments(html: string): string {
  return html.replace(/<!--[\s\S]*?(?:-->|$)/g, "");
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

function parseHtmlDocument(rawHtml: string): ElementNode {
  const html = stripHtmlComments(rawHtml);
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
    const selfClosing = /\/\s*$/.test(rawAttrPart);
    const attrs = parseAttributes(selfClosing ? rawAttrPart.replace(/\/\s*$/, "") : rawAttrPart);

    // Handle raw-text elements (script, style, noscript, template, title, textarea)
    if (!selfClosing && RAW_TEXT_TAGS.has(tag)) {
      const closeRegex = new RegExp(`</${tag}\\b[^>]*>`, "i");
      const rest = html.slice(gt + 1);
      const closeMatch = closeRegex.exec(rest);
      const rawBody = closeMatch === null ? rest : rest.slice(0, closeMatch.index);
      const node: ElementNode = {
        kind: "element",
        tag,
        attrs,
        children: rawBody === "" ? [] : [{ kind: "text", text: rawBody }],
      };
      stack[stack.length - 1]?.children.push(node);
      cursor = closeMatch === null ? len : gt + 1 + closeMatch.index + closeMatch[0].length;
      continue;
    }

    const node: ElementNode = {
      kind: "element",
      tag,
      attrs,
      children: [],
    };
    stack[stack.length - 1]?.children.push(node);

    if (!selfClosing && !VOID_TAGS.has(tag)) {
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
    const cleanedStyle = style.replace(/\/\*[\s\S]*?\*\//g, "");
    for (const pattern of HIDDEN_STYLE_PATTERNS) {
      if (pattern.test(cleanedStyle)) {
        return true;
      }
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
    node.tag === "p" ||
    node.tag === "div" ||
    node.tag === "section" ||
    node.tag === "article" ||
    node.tag === "li" ||
    node.tag === "tr" ||
    node.tag === "dt" ||
    node.tag === "dd" ||
    node.tag === "blockquote" ||
    node.tag === "pre" ||
    /^h[1-6]$/.test(node.tag)
  ) {
    return ` ${inner} `;
  }
  if (node.tag === "td" || node.tag === "th") {
    return ` ${inner} `;
  }
  return inner;
}

function sanitizeHref(rawHref: string | undefined): string | null {
  if (rawHref === undefined) {
    return null;
  }
  const cleaned = sanitizeStaticInlineText(rawHref);
  if (cleaned === "") {
    return null;
  }
  if (cleaned.startsWith("//")) {
    return null;
  }
  const compacted = cleaned.replace(/[\s\u0000-\u001f]+/g, "");
  const schemeMatch = /^([a-zA-Z][a-zA-Z0-9+.-]*):/.exec(compacted);
  if (schemeMatch !== null) {
    const scheme = schemeMatch[1]?.toLowerCase();
    if (scheme !== "http" && scheme !== "https" && scheme !== "mailto") {
      return null;
    }
  }
  return cleaned;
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
      const inner = renderInlineNodes(node.children).trim();
      return inner === "" ? "" : `**${inner}**`;
    }
    case "em":
    case "i": {
      const inner = renderInlineNodes(node.children).trim();
      return inner === "" ? "" : `*${inner}*`;
    }
    case "a": {
      const label = sanitizeStaticInlineText(renderInlineNodes(node.children));
      const safeHref = sanitizeHref(node.attrs["href"]);
      if (label === "") {
        return "";
      }
      if (safeHref === null) {
        return label;
      }
      const escapedHref = safeHref.replace(/\)/g, "%29").replace(/\s/g, "%20");
      return `[${label}](${escapedHref})`;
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

function renderList(node: ElementNode, ctx: RenderContext, depth: number): string {
  const ordered = node.tag === "ol";
  const indent = "  ".repeat(depth);
  const lines: string[] = [];
  let itemNumber = 1;

  for (const child of node.children) {
    if (child.kind !== "element" || child.tag !== "li") {
      continue;
    }

    const nestedLists: ElementNode[] = [];
    const inlineParts: HtmlNode[] = [];
    for (const liChild of child.children) {
      if (liChild.kind === "element" && (liChild.tag === "ul" || liChild.tag === "ol")) {
        nestedLists.push(liChild);
      } else {
        inlineParts.push(liChild);
      }
    }

    const text = sanitizeStaticInlineText(renderInlineNodes(inlineParts));
    const prefix = ordered ? `${itemNumber}. ` : "- ";
    itemNumber += 1;

    if (text !== "") {
      lines.push(`${indent}${prefix}${text}`);
    }

    for (const nested of nestedLists) {
      const renderedNested = renderList(nested, ctx, depth + 1).trimEnd();
      if (renderedNested !== "") {
        lines.push(renderedNested);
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
      return renderBlockChildren(node.children, ctx);
    default: {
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
  const id = relPath.replace(/\.html?$/i, "");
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
  const topLevelArticles = findTopLevelElements(sanitizedBody, "article");
  const mainNode = findFirstElement(sanitizedBody, "main");

  let contentRoot: ElementNode;
  let isSingleArticle = false;
  if (topLevelArticles.length === 1 && topLevelArticles[0] !== undefined) {
    isSingleArticle = true;
    contentRoot = pruneTree(topLevelArticles[0], CHROME_STRIP_TAGS);
  } else if (mainNode !== null) {
    contentRoot = pruneTree(mainNode, CHROME_STRIP_TAGS);
  } else {
    contentRoot = pruneTree(sanitizedBody, BODY_FALLBACK_STRIP_TAGS);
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
