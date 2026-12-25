import ts from "typescript";
import { getPropertyNameText, getStringLiteralValue, unwrapExpression } from "../ast.js";
import {
  isFunctionNode,
  listReturnedValues,
  type CodeIndex,
  type ConfigObject,
  type FunctionNode,
} from "../source.js";

export type ScannedScope =
  | { readonly kind: "missing" }
  /** Code outside the entity has to filter the rows: the adapter of `defineEntity` or the source of `createSourceEntity`. */
  | { readonly kind: "adapter" }
  | { readonly kind: "unreadable" }
  /** Lets no row through, with `sql\`1 = 0\`` or by returning nothing, which Talvy answers with FORBIDDEN. */
  | { readonly kind: "denies" }
  /** Lets every row through in the documented way: `sql\`1 = 1\`` in Drizzle and `{}` in Prisma. */
  | { readonly kind: "everyRow"; readonly deniesSomeCallers: boolean }
  | {
      readonly kind: "filters";
      /** Every property the scope reads, except those of the request context. */
      readonly names: readonly string[];
      /** Literal text in the scope, such as raw SQL. */
      readonly text: string;
      /** Part of the condition comes from code this scan cannot follow. */
      readonly delegates: boolean;
      readonly deniesSomeCallers: boolean;
    };

/** What one part of a condition does with the rows. `nothing` stands for `undefined` or `null`. */
type ConditionKind = "nothing" | "noRow" | "everyRow" | "filter" | "unknown";

const EVERY_ROW_PATTERN = /^\s*(?:1\s*=\s*1|true)\s*$/i;
const NO_ROW_PATTERN = /^\s*(?:1\s*=\s*0|false)\s*$/i;
const DRIZZLE_COMBINERS = new Set(["and", "or", "not"]);
const PRISMA_COMBINERS = new Set(["AND", "OR", "NOT"]);

function isUndefined(value: ts.Expression): boolean {
  return ts.isIdentifier(value) && value.text === "undefined";
}

function rootIdentifier(expr: ts.Expression): ts.Identifier | null {
  let current = unwrapExpression(expr);
  while (ts.isPropertyAccessExpression(current) || ts.isElementAccessExpression(current)) {
    current = unwrapExpression(current.expression);
  }
  return ts.isIdentifier(current) ? current : null;
}

/** The names that a function gives to the request context, which reaches it in these positions. */
function nameContext(fn: FunctionNode, positions: ReadonlySet<number>): ReadonlySet<string> {
  return new Set(
    fn.parameters.flatMap(({ name }, position) =>
      positions.has(position) && ts.isIdentifier(name) ? [name.text] : [],
    ),
  );
}

function findContextArguments(call: ts.CallExpression, contextNames: ReadonlySet<string>): ReadonlySet<number> {
  return new Set(
    call.arguments.flatMap((argument, position) =>
      contextNames.has(rootIdentifier(argument)?.text ?? "") ? [position] : [],
    ),
  );
}

function isDrizzleModule(module: string | null | undefined): boolean {
  return module?.startsWith("drizzle-orm") === true;
}

function awaitsAnswer(node: ts.Node): boolean {
  return ts.isAwaitExpression(node) || ts.forEachChild(node, awaitsAnswer) === true;
}

/** Reads what a scope filters by, without running it. */
class ScopeReader {
  readonly names = new Set<string>();
  readonly text: string[] = [];

  constructor(readonly index: CodeIndex) {}

  /** Collects the names and the text that a function uses, and those of the helpers it calls. */
  collectFunction(fn: FunctionNode, contextPositions: ReadonlySet<number>, visited: ReadonlySet<ts.Node>): void {
    for (const [position, { name }] of fn.parameters.entries()) {
      if (contextPositions.has(position) || !ts.isObjectBindingPattern(name)) {
        continue;
      }
      for (const element of name.elements) {
        const column = element.propertyName ?? element.name;
        if (ts.isIdentifier(column)) {
          this.names.add(column.text);
        }
      }
    }
    if (fn.body !== undefined) {
      this.#collect(fn.body, nameContext(fn, contextPositions), new Set([...visited, fn]));
    }
  }

  #collect(code: ts.Node, contextNames: ReadonlySet<string>, visited: ReadonlySet<ts.Node>): void {
    const visit = (node: ts.Node): void => {
      if (ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)) {
        if (contextNames.has(rootIdentifier(node)?.text ?? "")) {
          return;
        }
        const name = ts.isPropertyAccessExpression(node)
          ? node.name.text
          : getStringLiteralValue(node.argumentExpression);
        if (name !== null) {
          this.names.add(name);
        }
        visit(node.expression);
        return;
      }
      if (ts.isPropertyAssignment(node)) {
        const name = getPropertyNameText(node.name);
        if (name !== null) {
          this.names.add(name);
        }
        visit(node.initializer);
        return;
      }
      if (ts.isShorthandPropertyAssignment(node)) {
        this.names.add(node.name.text);
        return;
      }
      if (ts.isStringLiteralLike(node) || ts.isTemplateLiteralToken(node)) {
        this.text.push(node.text);
        return;
      }
      if (ts.isCallExpression(node)) {
        const callee = this.index.resolve(node.expression);
        if (isFunctionNode(callee) && !visited.has(callee)) {
          this.collectFunction(callee, findContextArguments(node, contextNames), visited);
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(code);
  }

  /** Follows what a function returns through constants, helpers and `and(...)`, down to the parts that decide. */
  readFunction(
    fn: FunctionNode,
    contextPositions: ReadonlySet<number>,
    visited: ReadonlySet<ts.Node>,
  ): readonly ConditionKind[] {
    const contextNames = nameContext(fn, contextPositions);
    const kinds = listReturnedValues(fn).flatMap((value) =>
      value === null ? ["nothing" as const] : this.#readCondition(value, contextNames, visited),
    );
    // A scope that awaits asks a service such as OpenFGA which rows to allow, and only that service knows its rules.
    return awaitsAnswer(fn) ? kinds.map((kind) => (kind === "filter" ? "unknown" : kind)) : kinds;
  }

  #readCondition(
    expr: ts.Expression,
    contextNames: ReadonlySet<string>,
    visited: ReadonlySet<ts.Node>,
  ): readonly ConditionKind[] {
    const condition = this.index.resolve(expr);
    if (condition === null || isFunctionNode(condition)) {
      return ["unknown"];
    }
    // A helper that calls itself adds nothing to what it returned the first time.
    if (visited.has(condition)) {
      return [];
    }
    if (condition !== unwrapExpression(expr)) {
      // A constant can lie outside of the function, where nothing has collected its names yet.
      this.#collect(condition, contextNames, visited);
    }

    const seen = new Set([...visited, condition]);
    const read = (part: ts.Expression) => this.#readCondition(part, contextNames, seen);
    const readValue = (value: ts.Node): ConditionKind => (this.#usesUnknownCode(value, seen) ? "unknown" : "filter");

    if (isUndefined(condition) || condition.kind === ts.SyntaxKind.NullKeyword) {
      return ["nothing"];
    }
    if (ts.isAwaitExpression(condition)) {
      return read(condition.expression);
    }
    if (ts.isConditionalExpression(condition)) {
      return [...read(condition.whenTrue), ...read(condition.whenFalse)];
    }
    if (ts.isBinaryExpression(condition)) {
      return [...read(condition.left), ...read(condition.right)];
    }
    if (ts.isSpreadElement(condition)) {
      return read(condition.expression);
    }
    if (ts.isArrayLiteralExpression(condition)) {
      // An empty list is there to be filled. The names say with what.
      return condition.elements.length === 0 ? ["filter"] : condition.elements.flatMap(read);
    }
    if (ts.isObjectLiteralExpression(condition)) {
      return condition.properties.length === 0
        ? ["everyRow"]
        : condition.properties.flatMap((property) => {
            if (ts.isSpreadAssignment(property)) {
              return read(property.expression).filter((kind) => kind !== "nothing");
            }
            return ts.isPropertyAssignment(property) &&
              PRISMA_COMBINERS.has(getPropertyNameText(property.name) ?? "")
              ? read(property.initializer)
              : [readValue(property)];
          });
    }
    if (ts.isCallExpression(condition)) {
      const callee = this.index.resolve(condition.expression);
      if (isFunctionNode(callee)) {
        return this.readFunction(callee, findContextArguments(condition, contextNames), seen);
      }
      const source = this.index.exportedName(condition.expression);
      if (DRIZZLE_COMBINERS.has(source?.name ?? "")) {
        const parts = condition.arguments.flatMap(read).filter((kind) => kind !== "nothing");
        return parts.length === 0 ? ["nothing"] : parts;
      }
      return isDrizzleModule(source?.module) ? [readValue(condition)] : ["unknown"];
    }
    if (ts.isTaggedTemplateExpression(condition) && ts.isNoSubstitutionTemplateLiteral(condition.template)) {
      const { text } = condition.template;
      return [EVERY_ROW_PATTERN.test(text) ? "everyRow" : NO_ROW_PATTERN.test(text) ? "noRow" : "filter"];
    }
    return [readValue(condition)];
  }

  /** Whether a value comes from an import this scan cannot follow, as in `inArray(table.id, visibleIds(ctx))`. */
  #usesUnknownCode(node: ts.Node, visited: ReadonlySet<ts.Node>): boolean {
    if (ts.isCallExpression(node)) {
      const callee = this.index.resolve(node.expression);
      if (isFunctionNode(callee)) {
        if (!visited.has(callee) && this.#usesUnknownCode(callee, new Set([...visited, callee]))) {
          return true;
        }
      } else {
        const root = rootIdentifier(node.expression);
        const module = root === null ? null : (this.index.exportedName(root)?.module ?? null);
        if (module !== null && !isDrizzleModule(module)) {
          return true;
        }
      }
    }
    return ts.forEachChild(node, (child) => this.#usesUnknownCode(child, visited)) === true;
  }
}

export function readScope(index: CodeIndex, config: ConfigObject): ScannedScope {
  const value = config.properties.get("scope");
  if (value === undefined) {
    return { kind: config.complete ? "missing" : "unreadable" };
  }
  if (config.replaceable.has("scope")) {
    return { kind: "unreadable" };
  }
  const fn = ts.isMethodDeclaration(value) ? value : index.resolve(value);
  if (!isFunctionNode(fn)) {
    return { kind: fn !== null && isUndefined(fn) ? "missing" : "unreadable" };
  }

  const reader = new ScopeReader(index);
  const contextPositions = new Set([0]);
  reader.collectFunction(fn, contextPositions, new Set());
  const kinds = new Set(reader.readFunction(fn, contextPositions, new Set()));
  const deniesSomeCallers = kinds.has("nothing");
  if (!kinds.has("filter") && !kinds.has("unknown")) {
    return kinds.has("everyRow") ? { kind: "everyRow", deniesSomeCallers } : { kind: "denies" };
  }
  return {
    kind: "filters",
    names: [...reader.names],
    text: reader.text.join(" "),
    delegates: kinds.has("unknown"),
    deniesSomeCallers,
  };
}
