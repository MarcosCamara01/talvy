import ts from "typescript";
import { unwrapExpression } from "../ast.js";
import { locate, type CodeIndex, type ConfigObject } from "../source.js";
import type { AuditLocation } from "./types.js";

export type ClientActionSchemaKind = "zod-object" | "weak" | "missing" | "unreadable";

export interface ScannedClientAction {
  readonly callNode: ts.CallExpression;
  readonly variableName: string | null;
  readonly name: string | null;
  readonly description: string | null;
  readonly readOnly: boolean | null;
  readonly destructive: boolean | null;
  readonly inputSchemaKind: ClientActionSchemaKind;
  readonly registered: boolean;
  readonly location: AuditLocation;
  readonly file: string;
}

export interface ClientActionSecretFinding {
  readonly file: string;
  readonly label: string;
  readonly location: AuditLocation;
}

export interface ClientActionScan {
  readonly actions: readonly ScannedClientAction[];
  /** Files that define or register client actions. */
  readonly files: readonly string[];
  readonly registrations: readonly {
    readonly kind:
      | "registerClientAction"
      | "registerClientActions"
      | "registerStaticTalvyBrowser"
      | "registerTalvyAgentSurface"
      | "registerTalvyWebMcp";
    readonly location: AuditLocation;
  }[];
  /** True when `defineClientAction`, `registerClientAction`, `registerClientActions`, or `registerStaticTalvyBrowser({ actions })` was found. */
  readonly hasClientActions: boolean;
  readonly hasDynamicRegistration: boolean;
  readonly secretFindings: readonly ClientActionSecretFinding[];
}

const CLIENT_TALVY_MODULE_PATTERN = /^(?:@talvy\/client(?:\/|$)|talvy\/client(?:\/|$)|talvy$)/;

const CLIENT_CALL_PATTERN =
  /\b(?:defineClientAction|registerClientAction|registerClientActions|registerStaticTalvyBrowser|registerTalvyAgentSurface|registerTalvyWebMcp)\b/;

type RegistrationFunctionName =
  | "registerClientAction"
  | "registerClientActions"
  | "registerStaticTalvyBrowser"
  | "registerTalvyAgentSurface"
  | "registerTalvyWebMcp";

const ZOD_OBJECT_FACTORIES = new Set(["object", "strictObject", "looseObject"]);
const ZOD_WEAK_FACTORIES = new Set(["any", "unknown", "record", "string", "number", "boolean", "array"]);
const ZOD_CHAIN_MODIFIERS = new Set([
  "refine",
  "superRefine",
  "extend",
  "merge",
  "pick",
  "omit",
  "partial",
  "required",
  "strict",
  "passthrough",
  "strip",
  "catchall",
  "describe",
  "brand",
  "readonly",
  "transform",
  "pipe",
  "default",
  "optional",
  "nullable",
  "meta",
  "check",
  "overwrite",
]);

export const DESTRUCTIVE_ACTION_VERBS = new Set([
  "delete",
  "remove",
  "reset",
  "clear",
  "purge",
  "pay",
  "purchase",
  "transfer",
  "submit",
]);

const CLIENT_SECRET_PATTERNS: ReadonlyArray<readonly [label: string, pattern: RegExp]> = [
  ["Stripe live secret key (sk_live_)", /\bsk_live_[A-Za-z0-9]{8,}/],
  ["GitHub personal access token (ghp_)", /\bghp_[A-Za-z0-9]{16,}/],
  ["GitHub fine-grained token (github_pat_)", /\bgithub_pat_[A-Za-z0-9_]{16,}/],
  ["AWS access key ID (AKIA)", /\bAKIA[0-9A-Z]{16}\b/],
  ["private key block", /-----BEGIN (?:[A-Z0-9 ]+ )?PRIVATE KEY-----/],
  ["Slack token", /\bxox[baprs]-[A-Za-z0-9-]{10,}/],
  ["hardcoded Bearer token", /(["'`])Bearer\s+[A-Za-z0-9._~+/=-]{16,}\1/],
  [
    "hardcoded API key or auth token",
    /(?:api[_-]?key|secret[_-]?key|bearer[_-]?token|auth[_-]?token|access[_-]?token)\s*[:=]\s*["'][A-Za-z0-9._~+/=-]{20,}["']/i,
  ],
];

const EMPTY_OBJECT: ConfigObject = { properties: new Map(), complete: true, replaceable: new Set() };

const isClientTalvyModule = (module: string | null): boolean =>
  module !== null && CLIENT_TALVY_MODULE_PATTERN.test(module);

function isRegistrationFunction(name: string): name is RegistrationFunctionName {
  return (
    name === "registerClientAction" ||
    name === "registerClientActions" ||
    name === "registerStaticTalvyBrowser" ||
    name === "registerTalvyAgentSurface" ||
    name === "registerTalvyWebMcp"
  );
}

function readBooleanOption(
  index: CodeIndex,
  config: ConfigObject,
  key: string,
): boolean | null {
  const value = config.properties.get(key);
  if (value === undefined || ts.isMethodDeclaration(value)) {
    return null;
  }
  const resolved = index.resolve(value);
  if (resolved === null) {
    return null;
  }
  if (resolved.kind === ts.SyntaxKind.TrueKeyword) {
    return true;
  }
  if (resolved.kind === ts.SyntaxKind.FalseKeyword) {
    return false;
  }
  return null;
}

function isZodReference(index: CodeIndex, expr: ts.Expression): boolean {
  const unwrapped = unwrapExpression(expr);
  if (ts.isIdentifier(unwrapped)) {
    const named = index.exportedName(unwrapped);
    if (named?.module === "zod" || named?.module?.startsWith("zod/")) {
      return true;
    }
    return unwrapped.text === "z";
  }
  return false;
}

function classifyInputSchema(
  index: CodeIndex,
  expr: ts.Expression | ts.MethodDeclaration | undefined,
  visited = new Set<ts.Node>(),
): ClientActionSchemaKind {
  if (expr === undefined) {
    return "missing";
  }
  if (ts.isMethodDeclaration(expr)) {
    return "weak";
  }

  const unwrapped = unwrapExpression(expr);
  if (visited.has(unwrapped)) {
    return "unreadable";
  }
  visited.add(unwrapped);

  if (ts.isIdentifier(unwrapped) || ts.isPropertyAccessExpression(unwrapped)) {
    const resolved = index.resolve(unwrapped);
    if (resolved === null || ts.isFunctionDeclaration(resolved)) {
      return "unreadable";
    }
    return classifyInputSchema(index, resolved, visited);
  }

  if (ts.isCallExpression(unwrapped)) {
    const callee = unwrapExpression(unwrapped.expression);
    if (ts.isPropertyAccessExpression(callee)) {
      const method = callee.name.text;
      if (ZOD_OBJECT_FACTORIES.has(method) && isZodReference(index, callee.expression)) {
        return "zod-object";
      }
      if (ZOD_WEAK_FACTORIES.has(method) && isZodReference(index, callee.expression)) {
        return "weak";
      }
      if (ZOD_CHAIN_MODIFIERS.has(method)) {
        return classifyInputSchema(index, callee.expression, visited);
      }
    }
    const named = index.exportedName(callee);
    if (named !== null && (named.module === "zod" || named.module?.startsWith("zod/"))) {
      if (ZOD_OBJECT_FACTORIES.has(named.name)) {
        return "zod-object";
      }
      if (ZOD_WEAK_FACTORIES.has(named.name)) {
        return "weak";
      }
    }
    return "unreadable";
  }

  return "weak";
}

function readActionListElements(
  index: CodeIndex,
  expr: ts.Expression,
  depth = 0,
  visited = new Set<ts.Node>(),
): readonly ts.Expression[] | null {
  if (depth > 6) {
    return null;
  }
  const resolved = index.resolve(expr);
  if (resolved === null || ts.isFunctionDeclaration(resolved)) {
    return null;
  }
  if (ts.isArrayLiteralExpression(resolved)) {
    if (visited.has(resolved)) {
      return null;
    }
    visited.add(resolved);
    const items: ts.Expression[] = [];
    for (const element of resolved.elements) {
      if (ts.isSpreadElement(element)) {
        const nested = readActionListElements(index, element.expression, depth + 1, visited);
        if (nested === null) {
          return null;
        }
        items.push(...nested);
      } else {
        items.push(element);
      }
    }
    visited.delete(resolved);
    return items;
  }
  return null;
}

function findVariableName(call: ts.CallExpression): string | null {
  const parent = call.parent;
  if (ts.isVariableDeclaration(parent) && ts.isIdentifier(parent.name)) {
    return parent.name.text;
  }
  return null;
}

/** Splits snake_case, kebab-case, and camelCase action names into lowercase word tokens. */
export function tokenizeActionName(name: string): readonly string[] {
  return name
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((token) => token.length > 0);
}

/** True when an action name contains a destructive verb token. */
export function hasDestructiveActionVerb(name: string): boolean {
  return tokenizeActionName(name).some((token) => DESTRUCTIVE_ACTION_VERBS.has(token));
}

function findSecretsInFile(path: string, text: string): readonly ClientActionSecretFinding[] {
  const findings: ClientActionSecretFinding[] = [];
  const lines = text.split(/\r?\n/);
  for (let lineIdx = 0; lineIdx < lines.length; lineIdx += 1) {
    const line = lines[lineIdx] ?? "";
    for (const [label, pattern] of CLIENT_SECRET_PATTERNS) {
      const match = pattern.exec(line);
      if (match === null) {
        continue;
      }
      if (match[0].includes("${") || /placeholder|example|dummy|your[_-]/i.test(match[0])) {
        continue;
      }
      findings.push({
        file: path,
        label,
        location: { file: path, line: lineIdx + 1 },
      });
    }
  }
  return findings;
}

/** Scans project source files for `@talvy/client` action definitions, registrations, and hardcoded client secrets. */
export function scanClientActions(index: CodeIndex): ClientActionScan {
  const rawActions: Array<Omit<ScannedClientAction, "registered">> = [];
  const registeredCallNodes = new Set<ts.Node>();
  const registrations: Array<{
    readonly kind: RegistrationFunctionName;
    readonly location: AuditLocation;
  }> = [];
  const touchedFiles = new Set<string>();
  let hasActionRegistration = false;
  let hasDynamicRegistration = false;

  const markRegisteredExpression = (expr: ts.Expression): void => {
    const direct = unwrapExpression(expr);
    registeredCallNodes.add(ts.getOriginalNode(direct));
    const resolved = index.resolve(expr);
    if (resolved !== null) {
      registeredCallNodes.add(ts.getOriginalNode(resolved));
    }
  };

  for (const file of index.files) {
    if (!CLIENT_CALL_PATTERN.test(file.text)) {
      continue;
    }

    const source = index.parse(file);
    const visit = (node: ts.Node): void => {
      if (ts.isCallExpression(node)) {
        const callee = index.exportedName(node.expression);
        if (callee !== null && isClientTalvyModule(callee.module)) {
          if (callee.name === "defineClientAction") {
            touchedFiles.add(file.path);
            const [firstArg] = node.arguments;
            const config =
              firstArg === undefined ? EMPTY_OBJECT : (index.readObject(firstArg) ?? EMPTY_OBJECT);
            const nameVal = index.readString(config.properties.get("name"))?.trim() ?? null;
            const descVal = index.readString(config.properties.get("description"))?.trim() ?? null;

            rawActions.push({
              callNode: node,
              variableName: findVariableName(node),
              name: nameVal,
              description: descVal,
              readOnly: readBooleanOption(index, config, "readOnly"),
              destructive: readBooleanOption(index, config, "destructive"),
              inputSchemaKind: classifyInputSchema(index, config.properties.get("inputSchema")),
              location: locate(node),
              file: file.path,
            });
          } else if (isRegistrationFunction(callee.name)) {
            registrations.push({ kind: callee.name, location: locate(node) });
            const [firstArg] = node.arguments;

            if (callee.name === "registerClientAction") {
              touchedFiles.add(file.path);
              hasActionRegistration = true;
              if (firstArg !== undefined) {
                markRegisteredExpression(firstArg);
              }
            } else if (callee.name === "registerClientActions") {
              touchedFiles.add(file.path);
              hasActionRegistration = true;
              if (firstArg !== undefined) {
                const directList = readActionListElements(index, firstArg);
                if (directList !== null) {
                  for (const item of directList) {
                    markRegisteredExpression(item);
                  }
                } else {
                  const configObj = index.readObject(firstArg);
                  const actionsExpr = configObj?.properties.get("actions");
                  if (actionsExpr !== undefined && !ts.isMethodDeclaration(actionsExpr)) {
                    const configList = readActionListElements(index, actionsExpr);
                    if (configList !== null) {
                      for (const item of configList) {
                        markRegisteredExpression(item);
                      }
                    } else {
                      hasDynamicRegistration = true;
                    }
                  } else {
                    hasDynamicRegistration = true;
                  }
                }
              }
            } else if (callee.name === "registerStaticTalvyBrowser" && firstArg !== undefined) {
              const configObj = index.readObject(firstArg);
              const actionsExpr = configObj?.properties.get("actions");
              if (actionsExpr !== undefined && !ts.isMethodDeclaration(actionsExpr)) {
                touchedFiles.add(file.path);
                hasActionRegistration = true;
                const configList = readActionListElements(index, actionsExpr);
                if (configList !== null) {
                  for (const item of configList) {
                    markRegisteredExpression(item);
                  }
                } else {
                  hasDynamicRegistration = true;
                }
              }
            }
          }
        }
      }
      ts.forEachChild(node, visit);
    };

    visit(source);
  }

  const actions: readonly ScannedClientAction[] = rawActions.map((action) => ({
    ...action,
    registered: registeredCallNodes.has(ts.getOriginalNode(action.callNode)),
  }));

  const secretFindings: ClientActionSecretFinding[] = [];
  for (const file of index.files) {
    if (!touchedFiles.has(file.path)) {
      continue;
    }
    secretFindings.push(...findSecretsInFile(file.path, file.text));
  }

  return {
    actions,
    files: [...touchedFiles].sort(),
    registrations,
    hasClientActions: actions.length > 0 || hasActionRegistration,
    hasDynamicRegistration,
    secretFindings,
  };
}
