import ts from "typescript";
import { getStringLiteralValue, unwrapExpression } from "../ast.js";
import type { IntrospectedTable } from "../types.js";
import { findClosestTable, isFunctionNode, locate, type CodeIndex, type ProjectFile } from "../source.js";
import type { AuditLocation } from "./types.js";

export interface ScannedRoute {
  readonly path: string;
  readonly file: string;
}

/** A query of a route that reads a table without going through Talvy. */
export interface RouteRead {
  readonly table: IntrospectedTable;
  readonly location: AuditLocation;
  /** Null when code that this scan can't follow chooses the columns. */
  readonly readsEveryColumn: boolean | null;
  /** The route that reaches it. A query in another file can serve more than one. */
  readonly route: string;
  /** Whether the query is in the file of the route, and not in a function that it calls. */
  readonly isInRoute: boolean;
}

/** A file with routes whose queries this scan can't all see. */
export interface UnreadRoute {
  readonly file: string;
  readonly reason: string;
  readonly location: AuditLocation;
}

/** Handlers whose queries this scan has no way to reach. */
export interface UnreadStyle {
  readonly name: string;
  /** How many there seem to be. */
  readonly amount: number;
  readonly location: AuditLocation;
}

export interface RouteScan {
  readonly routes: readonly ScannedRoute[];
  readonly reads: readonly RouteRead[];
  readonly unreadRoutes: readonly UnreadRoute[];
  /** Handlers that are not routes with a path, such as Server Actions. */
  readonly handlers: { readonly found: number; readonly judged: number };
  readonly unreadStyles: readonly UnreadStyle[];
  readonly manifestFile: string | null;
  readonly mcpFile: string | null;
}

const APP_ROUTE_PATTERN = /(?:^|\/)app\/(?:(.+)\/)?route\.(?:[cm]?[jt]s|[jt]sx)$/;
const PAGES_ROUTE_PATTERN = /(?:^|\/)pages\/(api(?:\/.+)?)\.(?:[cm]?[jt]s|[jt]sx)$/;
export const EXPRESS_IMPORT_PATTERN = /(?:from|require\()\s*["']express["']/;
/** Libraries that declare a route as Express does, with `router.get("/path", handler)`. */
const ROUTER_IMPORT_PATTERN =
  /(?:from|require\()\s*["'](?:express(?:-promise-router)?|hono|hono\/tiny|@hono\/zod-openapi|fastify|@koa\/router|koa-router|itty-router|elysia|polka|restify)["']/;
const TALVY_IMPORT_PATTERN = /["'](?:talvy|@talvy)(?:\/[^"']*)?["']/;
/** Better Auth and Auth.js answer with the person and the session, whatever functions stand around them. */
const SIGN_IN_HANDLER_PATTERN = /\b(?:toNextJsHandler|toNodeHandler|NextAuth)\s*\(|\bauth\w*\.handler\b/;
const EXPRESS_METHODS = new Set(["all", "delete", "get", "patch", "post", "put", "use"]);
const PRISMA_READS = new Set([
  "findFirst",
  "findFirstOrThrow",
  "findMany",
  "findUnique",
  "findUniqueOrThrow",
]);
/** Prisma answers these with the row, which matters when the code uses the answer. */
const PRISMA_WRITES = new Set(["create", "delete", "update", "upsert"]);
const MANIFEST_PATH = "/.well-known/talvy.json";
const MANIFEST_FUNCTIONS = new Set([
  "createDiscoveryManifest",
  "createTalvyWellKnownFetchHandler",
  "createTalvyWellKnownHandler",
]);
const MCP_FUNCTIONS = new Set([
  "createMcpHandler",
  "createTalvyMcpHttpHandler",
  "createTalvyMcpServer",
  "startTalvyMcpStdio",
]);
const AGENT_SERVER_PATTERN = new RegExp([...MANIFEST_FUNCTIONS, ...MCP_FUNCTIONS].join("|"));

function nextRoutePath(file: string): string | null {
  const appRoute = APP_ROUTE_PATTERN.exec(file);
  if (appRoute !== null) {
    const segments = (appRoute[1] ?? "").split("/").filter((part) => part !== "" && !/^(?:\(.*\)|@.*)$/.test(part));
    return `/${segments.join("/")}`;
  }
  const pagesRoute = PAGES_ROUTE_PATTERN.exec(file)?.[1];
  return pagesRoute === undefined ? null : `/${pagesRoute.replace(/\/index$/, "")}`;
}

function listCalls(source: ts.SourceFile): readonly ts.CallExpression[] {
  const calls: ts.CallExpression[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node)) {
      calls.push(node);
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return calls;
}

function expressRoutePath(call: ts.CallExpression): string | null {
  const callee = unwrapExpression(call.expression);
  const path = getStringLiteralValue(call.arguments[0]);
  return ts.isPropertyAccessExpression(callee) &&
    EXPRESS_METHODS.has(callee.name.text) &&
    path !== null &&
    path.startsWith("/")
    ? path
    : null;
}

/** Whether a Prisma or Drizzle `find` call reads every column, or null when this scan cannot read its options. */
function findsEveryColumn(
  index: CodeIndex,
  options: ts.Expression | undefined,
  columnOptions: readonly string[],
): boolean | null {
  if (options === undefined) {
    return true;
  }
  const config = index.readObject(options);
  if (config !== null && columnOptions.some((name) => config.properties.has(name))) {
    return false;
  }
  return config?.complete === true ? true : null;
}

type TableRead = Pick<RouteRead, "table" | "readsEveryColumn">;

function readQuery(
  index: CodeIndex,
  call: ts.CallExpression,
  tables: readonly IntrospectedTable[],
): readonly TableRead[] | null {
  const callee = unwrapExpression(call.expression);
  if (!ts.isPropertyAccessExpression(callee)) {
    return null;
  }
  const target = unwrapExpression(callee.expression);
  const method = callee.name.text;
  const file = call.getSourceFile().fileName;

  if (method === "from" && call.arguments[0] !== undefined && ts.isCallExpression(target)) {
    const select = unwrapExpression(target.expression);
    const reference = index.exportedName(call.arguments[0]);
    const table =
      tables.find((item) => item.sourceFile === reference?.file && item.exportName === reference.name) ??
      findClosestTable(tables, file, (item) => item.orm === "drizzle" && item.exportName === reference?.name);
    return table !== null && ts.isPropertyAccessExpression(select) && select.name.text.startsWith("select")
      ? [{ table, readsEveryColumn: target.arguments.length === 0 }]
      : null;
  }

  const isWrite = PRISMA_WRITES.has(method) && usesResult(call);
  if ((!PRISMA_READS.has(method) && !isWrite) || !ts.isPropertyAccessExpression(target)) {
    return null;
  }
  const model = target.name.text;
  const parent = unwrapExpression(target.expression);
  const isDrizzleQuery = ts.isPropertyAccessExpression(parent) && parent.name.text === "query";
  const table = findClosestTable(tables, file, (item) =>
    isDrizzleQuery
      ? item.orm === "drizzle" && item.exportName === model
      : item.orm === "prisma" && item.exportName.toLowerCase() === model.toLowerCase(),
  );
  return table === null || (isWrite && isDrizzleQuery)
    ? null
    : readRows(index, call.arguments[0], table, tables, isDrizzleQuery ? "with" : "include");
}

/** Whether the code does something with what a call returns, instead of only waiting for it. */
function usesResult(call: ts.CallExpression): boolean {
  let node: ts.Node = call;
  while (ts.isAwaitExpression(node.parent) || ts.isParenthesizedExpression(node.parent)) {
    node = node.parent;
  }
  return !ts.isExpressionStatement(node.parent);
}

const MAX_NESTED_READS = 6;

/** The rows of a query and those that it takes along, such as `include: { members: true }`. */
function readRows(
  index: CodeIndex,
  options: ts.Expression | undefined,
  table: IntrospectedTable,
  tables: readonly IntrospectedTable[],
  nesting: "include" | "with",
  depth = 0,
): readonly TableRead[] {
  const columnOptions = nesting === "with" ? ["columns"] : ["select", "omit"];
  const config = options === undefined ? null : index.readObject(options);
  const own: TableRead = { table, readsEveryColumn: findsEveryColumn(index, options, columnOptions) };
  const nested = [nesting, ...(nesting === "include" ? ["select"] : [])].flatMap((name): readonly TableRead[] => {
    const list = config?.properties.get(name);
    const items = list === undefined || ts.isMethodDeclaration(list) ? null : index.readObject(list);
    return [...(items?.properties ?? [])].flatMap(([key, value]) => {
      const relation = table.relations.find((item) => item.name === key);
      const target =
        relation === undefined || ts.isMethodDeclaration(value) || depth >= MAX_NESTED_READS
          ? null
          : findClosestTable(tables, table.sourceFile, (item) => item.orm === table.orm && item.exportName === relation.targetTable);
      if (target === null || ts.isMethodDeclaration(value) || value.kind === ts.SyntaxKind.FalseKeyword) {
        return [];
      }
      return readRows(index, value.kind === ts.SyntaxKind.TrueKeyword ? undefined : value, target, tables, nesting, depth + 1);
    });
  });
  return [own, ...nested];
}

const RAW_QUERY_PATTERN = /^(?:\$queryRaw(?:Unsafe|Typed)?|selectFrom|executeQuery)$/;

/** Names of objects that hold the queries of an app. Nothing else says so when they arrive as `ctx.userModel`. */
const DATA_LAYER_PATTERN = /(?:model|service|repo|repository|dao|manager)$/i;

/** `prisma.$queryRaw` and the `await sql` of a database driver. Drizzle uses the same tag for parts of a query. */
function isRawQuery({ tag, parent }: ts.TaggedTemplateExpression): boolean {
  return ts.isPropertyAccessExpression(tag)
    ? RAW_QUERY_PATTERN.test(tag.name.text)
    : ts.isIdentifier(tag) && tag.text === "sql" && ts.isAwaitExpression(parent);
}

/** `db.execute(sql...)`, which can read any table. */
function takesRawSql(callee: ts.PropertyAccessExpression, call: ts.CallExpression): boolean {
  const [query] = call.arguments;
  const value = query === undefined ? null : unwrapExpression(query);
  return (
    /^(?:execute|run|all|get|unsafe|query)$/.test(callee.name.text) &&
    value !== null &&
    ts.isTaggedTemplateExpression(value) &&
    value.tag.getText() === "sql"
  );
}

/** What one piece of code does by itself, before following the functions that it calls. */
interface CodeSummary {
  readonly reads: ReadonlyArray<TableRead & { readonly location: AuditLocation }>;
  readonly calls: readonly ts.Node[];
  readonly problems: ReadonlyArray<Pick<UnreadRoute, "reason" | "location">>;
  /** Whether it holds a function of the project. */
  readonly hasHandler: boolean;
}

const MAX_CALL_DEPTH = 20;

/** Follows a route through the functions of the project down to its queries. */
class QueryFinder {
  readonly #summaries = new Map<ts.Node, CodeSummary>();
  readonly #tableNames: ReadonlySet<string>;

  constructor(
    readonly index: CodeIndex,
    readonly tables: readonly IntrospectedTable[],
  ) {
    this.#tableNames = new Set(tables.map((table) => table.exportName));
  }

  summarize(code: ts.Node): CodeSummary {
    const known = this.#summaries.get(code);
    if (known !== undefined) {
      return known;
    }
    const reads: Array<TableRead & { readonly location: AuditLocation }> = [];
    const calls: ts.Node[] = [];
    const problems: Array<Pick<UnreadRoute, "reason" | "location">> = [];
    const visit = (node: ts.Node): void => {
      if (ts.isTypeNode(node) || ts.isImportDeclaration(node)) {
        return;
      }
      if (ts.isExportDeclaration(node) && node.moduleSpecifier !== undefined) {
        problems.push({ reason: "it only passes on a handler from another file", location: locate(node) });
        return;
      }
      if (ts.isTaggedTemplateExpression(node) && isRawQuery(node)) {
        problems.push({ reason: "it runs raw SQL", location: locate(node) });
      }
      if (ts.isCallExpression(node)) {
        const rows = readQuery(this.index, node, this.tables);
        if (rows !== null) {
          reads.push(...rows.map((read) => ({ ...read, location: locate(node) })));
        } else {
          const callee = unwrapExpression(node.expression);
          if (ts.isPropertyAccessExpression(callee) && (RAW_QUERY_PATTERN.test(callee.name.text) || takesRawSql(callee, node))) {
            problems.push({ reason: "it runs a query that is not written with Drizzle or Prisma", location: locate(node) });
          } else {
            const target = this.index.resolve(callee);
            if (isFunctionNode(target)) {
              calls.push(target);
            } else if (target !== null && target !== callee && ts.isCallExpression(target)) {
              // A package around a function of the app, as in `const readUser = cache(async (id) => ...)`.
              calls.push(target);
            } else if (this.#isUnreadCode(callee)) {
              problems.push({ reason: `it calls ${callee.getText().replace(/\s+/g, " ").slice(0, 60)}, which this audit can't follow`, location: locate(node) });
            }
          }
        }
      }
      const passed = this.#followValue(node);
      if (passed !== null) {
        calls.push(passed);
      }
      hasHandler ||= ts.isFunctionLike(node) && !ts.isTypeNode(node);
      ts.forEachChild(node, visit);
    };
    let hasHandler = false;
    visit(code);
    const summary = { reads, calls, problems, hasHandler };
    this.#summaries.set(code, summary);
    return summary;
  }

  /** Code that a call or an object receives by name, as in `route({ useCase: listMembers })` or `app.route("/", users)`. */
  #followValue(node: ts.Node): ts.Node | null {
    const { parent } = node;
    const isPassed =
      parent !== undefined &&
      ((ts.isCallExpression(parent) && parent.expression !== node) ||
        (ts.isPropertyAssignment(parent) && parent.initializer === node) ||
        (ts.isShorthandPropertyAssignment(parent) && parent.name === node));
    if (!isPassed || !(ts.isIdentifier(node) || ts.isPropertyAccessExpression(node))) {
      return null;
    }
    if (this.#tableNames.has(ts.isIdentifier(node) ? node.text : node.name.text)) {
      return null;
    }
    const value = this.index.resolve(node);
    if (value === null || value === node) {
      return null;
    }
    if (isFunctionNode(value)) {
      return value;
    }
    if (!ts.isCallExpression(value) && !ts.isNewExpression(value) && !ts.isObjectLiteralExpression(value)) {
      return null;
    }
    const source = value.getSourceFile();
    if (ROUTER_IMPORT_PATTERN.test(source.text)) {
      // A router gets its routes from the statements after its declaration.
      return source;
    }
    // What a package makes, such as a schema or a client, holds no queries of the app. The routers of tRPC do.
    const isFromPackage = !ts.isObjectLiteralExpression(value) && this.index.comesFromOutside(value.expression);
    return isFromPackage && !/trpc/i.test(source.text) ? null : value;
  }

  /** Whether a call goes to code of the project that this scan lost track of, such as the method of a service. */
  #isUnreadCode(callee: ts.Expression): boolean {
    let root = callee;
    let owner: string | null = null;
    while (ts.isPropertyAccessExpression(root) || ts.isCallExpression(root) || ts.isAwaitExpression(root)) {
      // The result of a call that was looked at by itself.
      if (ts.isCallExpression(root) || ts.isAwaitExpression(root)) {
        return false;
      }
      const inner = unwrapExpression(root.expression);
      owner ??= ts.isPropertyAccessExpression(inner) ? inner.name.text : inner.getText();
      root = inner;
    }
    if (owner !== null && DATA_LAYER_PATTERN.test(owner) && !(ts.isIdentifier(root) && this.index.comesFromOutside(root))) {
      return true;
    }
    if (ts.isNewExpression(root)) {
      return this.#isOwnClass(root);
    }
    if (!ts.isIdentifier(root) || this.index.comesFromOutside(root)) {
      return false;
    }
    const value = this.index.resolve(root);
    if (owner !== null) {
      // Methods of a schema, a list, a client or another object that a package made are not queries of the app.
      return value !== null && ts.isNewExpression(value) && this.#isOwnClass(value);
    }
    // A parameter is a callback, which was read where it was written. Another unknown function comes from an import.
    return value === null && this.index.isDeclared(root);
  }

  #isOwnClass({ expression }: ts.NewExpression): boolean {
    const isBuiltIn = (/^\w+/.exec(expression.getText())?.[0] ?? "") in globalThis;
    return !isBuiltIn && !this.index.comesFromOutside(expression);
  }

  /** Everything that a file with routes reads, directly or through the functions that it calls. */
  follow(file: ProjectFile): Pick<CodeSummary, "reads" | "problems" | "hasHandler"> {
    const source = this.index.parse(file);
    const reads = new Map<string, CodeSummary["reads"][number]>();
    const problems: Array<CodeSummary["problems"][number]> = [];
    let hasHandler = false;
    const visited = new Set<ts.Node>([source]);
    let level: readonly ts.Node[] = [source];
    for (let depth = 0; level.length > 0; depth += 1) {
      const next: ts.Node[] = [];
      for (const summary of level.map((node) => this.summarize(node))) {
        for (const read of summary.reads) {
          reads.set(`${read.location.file}:${read.location.line}:${read.table.exportName}`, read);
        }
        problems.push(...summary.problems);
        hasHandler ||= summary.hasHandler;
        next.push(...summary.calls.filter((call) => !visited.has(call)));
      }
      for (const node of next) {
        visited.add(node);
      }
      if (depth === MAX_CALL_DEPTH && next.length > 0) {
        problems.push({ reason: "it goes through too many functions to follow", location: { file: file.path } });
        break;
      }
      level = [...new Set(next)];
    }
    return { reads: [...reads.values()], problems, hasHandler };
  }
}

interface HandlerStyle {
  readonly name: string;
  readonly imports: RegExp;
  readonly definition: RegExp;
  /** Handlers in classes get their services from a container, so nothing in the code leads to their queries. */
  readonly isReadable: boolean;
}

/** Ways to answer a request other than a route with a path. */
const HANDLER_STYLES: readonly HandlerStyle[] = [
  {
    name: "tRPC procedures",
    imports: /["'][^"']*trpc[^"']*["']/i,
    definition: /\.(?:query|mutation|subscription)\s*\(\s*(?:async\b|\(|\w+\s*=>)/g,
    isReadable: true,
  },
  {
    name: "Server Actions",
    imports: /^\s*["']use server["']/m,
    definition: /^export\s+(?:default\s+)?(?:async\s+function|const\s+\w+\s*=)|^\s+["']use server["']/gm,
    isReadable: true,
  },
  {
    name: "loaders and actions of Remix or React Router",
    imports: /["'](?:@remix-run\/|react-router)/,
    definition: /^export\s+(?:async\s+function|const)\s+(?:loader|action)\b/gm,
    isReadable: true,
  },
  {
    name: "Nuxt or H3 handlers",
    imports: /./,
    definition: /\bdefine(?:Cached)?EventHandler\s*\(/g,
    isReadable: true,
  },
  {
    name: "TanStack server functions",
    imports: /["']@tanstack\/(?:react-|solid-)?start/,
    definition: /\bcreateServerFn\s*\(/g,
    isReadable: true,
  },
  {
    name: "handlers of Node's own HTTP server",
    imports: /["'](?:node:)?https?["']/,
    definition: /\bcreateServer\s*\(\s*(?:async\b|\(|\w)|\bres(?:ponse)?\s*:\s*(?:http\.)?ServerResponse\b/g,
    isReadable: true,
  },
  {
    name: "NestJS handlers",
    imports: /["']@nestjs\/common["']/,
    definition: /^\s*@(?:Get|Post|Put|Patch|Delete|All)\s*\(/gm,
    isReadable: false,
  },
  {
    name: "GraphQL resolvers",
    imports: /["'](?:@pothos\/core|type-graphql|@nestjs\/graphql|graphql-yoga|@apollo\/server)["']/,
    definition: /^\s*@(?:Query|Mutation)\s*\(|\b(?:query|mutation)Fields?\s*\(/gm,
    isReadable: false,
  },
];

interface HandlerFile {
  readonly file: ProjectFile;
  readonly amount: number;
}

function listHandlerFiles(files: readonly ProjectFile[], { imports, definition }: HandlerStyle): readonly HandlerFile[] {
  return files
    .filter((file) => imports.test(file.text))
    .map((file) => ({ file, amount: [...file.text.matchAll(definition)].length }))
    .filter(({ amount }) => amount > 0);
}

/** Finds the HTTP routes of an app, what they read, and where Talvy is served. */
export function scanRoutes(
  index: CodeIndex,
  tables: readonly IntrospectedTable[],
  staticManifest: string | null,
  appFiles: readonly ProjectFile[] = index.files,
): RouteScan {
  const routes: ScannedRoute[] = [];
  const reads: RouteRead[] = [];
  const unreadRoutes: UnreadRoute[] = [];
  const finder = new QueryFinder(index, tables);
  let manifestFile = staticManifest;
  let mcpFile: string | null = null;

  const followed = new Map<string, boolean>();
  /** Whether every query of a file is known. */
  const follow = (file: ProjectFile): boolean => {
    const known = followed.get(file.path);
    if (known !== undefined) {
      return known;
    }
    const found = finder.follow(file);
    reads.push(
      ...found.reads.map((read) => ({ ...read, route: file.path, isInRoute: read.location.file === file.path })),
    );
    // Talvy answers with the allowlists that this audit judges by themselves.
    const isAnswered = found.hasHandler || found.reads.length > 0 || TALVY_IMPORT_PATTERN.test(file.text);
    const usesSignIn = SIGN_IN_HANDLER_PATTERN.test(file.text);
    const [problem = isAnswered && !usesSignIn ? undefined : { reason: "its handler comes from a package or from code that was not found", location: { file: file.path } }] =
      found.problems;
    if (problem !== undefined) {
      unreadRoutes.push({ file: file.path, ...problem });
    }
    followed.set(file.path, problem === undefined);
    return problem === undefined;
  };

  for (const file of appFiles) {
    const nextPath = nextRoutePath(file.path);
    const hasRouter = ROUTER_IMPORT_PATTERN.test(file.text);
    if (nextPath === null && !hasRouter && !AGENT_SERVER_PATTERN.test(file.text)) {
      continue;
    }
    const paths = nextPath === null ? [] : [nextPath];
    for (const call of listCalls(index.parse(file))) {
      const name = index.exportedName(call.expression)?.name ?? "";
      if (MANIFEST_FUNCTIONS.has(name)) {
        manifestFile ??= file.path;
      } else if (MCP_FUNCTIONS.has(name)) {
        mcpFile ??= file.path;
      }
      const path = hasRouter ? expressRoutePath(call) : null;
      if (path !== null) {
        paths.push(path);
      }
    }
    if (paths.length === 0) {
      continue;
    }
    routes.push(...paths.map((path) => ({ path, file: file.path })));
    follow(file);
  }

  const handlers = { found: 0, judged: 0 };
  const unreadStyles: UnreadStyle[] = [];
  for (const style of HANDLER_STYLES) {
    const found = listHandlerFiles(appFiles, style);
    const amount = found.reduce((total, item) => total + item.amount, 0);
    handlers.found += amount;
    if (style.isReadable) {
      for (const item of found) {
        handlers.judged += follow(item.file) ? item.amount : 0;
      }
    } else if (found[0] !== undefined) {
      unreadStyles.push({ name: style.name, amount, location: { file: found[0].file.path } });
    }
  }

  return {
    routes,
    reads,
    unreadRoutes,
    handlers,
    unreadStyles,
    manifestFile: manifestFile ?? routes.find((route) => route.path === MANIFEST_PATH)?.file ?? null,
    mcpFile: mcpFile ?? routes.find((route) => route.path.endsWith("/mcp"))?.file ?? null,
  };
}
