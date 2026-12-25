import ts from "typescript";
import { getStringLiteralValue, unwrapExpression } from "../ast.js";
import type { IntrospectedTable } from "../types.js";
import { findClosestTable, locate, type CodeIndex } from "../source.js";
import type { AuditLocation } from "./types.js";

export interface ScannedRoute {
  readonly path: string;
  readonly file: string;
}

/** A query in a file with routes that reads a table without going through Talvy. */
export interface DirectRead {
  readonly table: IntrospectedTable;
  readonly location: AuditLocation;
  readonly readsEveryColumn: boolean;
}

export interface RouteScan {
  readonly routes: readonly ScannedRoute[];
  readonly directReads: readonly DirectRead[];
  readonly manifestFile: string | null;
  readonly mcpFile: string | null;
}

const APP_ROUTE_PATTERN = /(?:^|\/)app\/(?:(.+)\/)?route\.(?:[cm]?[jt]s|[jt]sx)$/;
const PAGES_ROUTE_PATTERN = /(?:^|\/)pages\/(api(?:\/.+)?)\.(?:[cm]?[jt]s|[jt]sx)$/;
export const EXPRESS_IMPORT_PATTERN = /(?:from|require\()\s*["']express["']/;
const EXPRESS_METHODS = new Set(["all", "delete", "get", "patch", "post", "put", "use"]);
const PRISMA_READS = new Set([
  "findFirst",
  "findFirstOrThrow",
  "findMany",
  "findUnique",
  "findUniqueOrThrow",
]);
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

function readDirectRead(
  index: CodeIndex,
  call: ts.CallExpression,
  tables: readonly IntrospectedTable[],
): Omit<DirectRead, "location"> | null {
  const callee = unwrapExpression(call.expression);
  if (!ts.isPropertyAccessExpression(callee)) {
    return null;
  }
  const target = unwrapExpression(callee.expression);
  const method = callee.name.text;
  const file = call.getSourceFile().fileName;

  if (method === "from" && call.arguments[0] !== undefined && ts.isCallExpression(target)) {
    const select = unwrapExpression(target.expression);
    const name = index.exportedName(call.arguments[0])?.name;
    const table = findClosestTable(tables, file, (item) => item.orm === "drizzle" && item.exportName === name);
    return table !== null && ts.isPropertyAccessExpression(select) && select.name.text.startsWith("select")
      ? { table, readsEveryColumn: target.arguments.length === 0 }
      : null;
  }

  if (!PRISMA_READS.has(method) || !ts.isPropertyAccessExpression(target)) {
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
  const readsEveryColumn = findsEveryColumn(
    index,
    call.arguments[0],
    isDrizzleQuery ? ["columns"] : ["select", "omit"],
  );
  return table === null || readsEveryColumn === null ? null : { table, readsEveryColumn };
}

/** Finds the HTTP routes of a Next.js or Express app, what they read directly, and where Talvy is served. */
export function scanRoutes(
  index: CodeIndex,
  tables: readonly IntrospectedTable[],
  staticManifest: string | null,
): RouteScan {
  const routes: ScannedRoute[] = [];
  const directReads: DirectRead[] = [];
  let manifestFile = staticManifest;
  let mcpFile: string | null = null;

  for (const file of index.files) {
    const nextPath = nextRoutePath(file.path);
    if (nextPath !== null) {
      routes.push({ path: nextPath, file: file.path });
    }
    const isExpress = EXPRESS_IMPORT_PATTERN.test(file.text);
    if (nextPath === null && !isExpress && !AGENT_SERVER_PATTERN.test(file.text)) {
      continue;
    }

    for (const call of listCalls(index.parse(file))) {
      const name = index.exportedName(call.expression)?.name ?? "";
      if (MANIFEST_FUNCTIONS.has(name)) {
        manifestFile ??= file.path;
      } else if (MCP_FUNCTIONS.has(name)) {
        mcpFile ??= file.path;
      }

      const expressPath = isExpress ? expressRoutePath(call) : null;
      if (expressPath !== null) {
        routes.push({ path: expressPath, file: file.path });
      }
      const read = nextPath !== null || isExpress ? readDirectRead(index, call, tables) : null;
      if (read !== null) {
        directReads.push({ ...read, location: locate(call) });
      }
    }
  }

  return {
    routes,
    directReads,
    manifestFile: manifestFile ?? routes.find((route) => route.path === MANIFEST_PATH)?.file ?? null,
    mcpFile: mcpFile ?? routes.find((route) => route.path.endsWith("/mcp"))?.file ?? null,
  };
}
