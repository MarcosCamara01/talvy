import { readdirSync, readFileSync, statSync, type Dirent } from "node:fs";
import { join } from "node:path";
import ts from "typescript";
import { getPropertyNameText, getStringLiteralValue, unwrapExpression } from "./ast.js";

export interface ProjectFile {
  /** Tells files apart and names them in findings. `readProjectFiles` makes it relative, with forward slashes. */
  readonly path: string;
  readonly text: string;
}

export interface ProjectFiles {
  readonly code: readonly ProjectFile[];
  readonly prisma: readonly ProjectFile[];
  /** A discovery manifest that the app serves as a static file. */
  readonly staticManifest: string | null;
}

export type FunctionNode =
  | ts.ArrowFunction
  | ts.FunctionExpression
  | ts.FunctionDeclaration
  | ts.MethodDeclaration;

export interface ConfigObject {
  readonly properties: ReadonlyMap<string, ts.Expression | ts.MethodDeclaration>;
  /** False when a spread or a computed key hides some of the properties. */
  readonly complete: boolean;
}

const CODE_FILE_PATTERN = /\.(?:[cm]?[jt]s|[jt]sx)$/;
const IGNORED_FILE_PATTERN = /\.d\.[cm]?ts$|\.(?:test|spec|stories)\.[a-z]+$/;
const IGNORED_DIRECTORIES = new Set([
  "node_modules",
  "dist",
  "build",
  "out",
  "coverage",
  "test",
  "tests",
  "e2e",
  "__tests__",
  "__mocks__",
]);
const MAX_FILE_BYTES = 5_000_000;
const MAX_CODE_FILES = 20_000;
const MAX_REFERENCE_DEPTH = 8;

function listFolder(path: string): readonly Dirent[] {
  try {
    return readdirSync(path, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1));
  } catch {
    // The volume of a database container often lies in the project and belongs to another user.
    return [];
  }
}

/** Reads the source of an app. It leaves out dependencies, tests and build output. */
export function readProjectFiles(rootDir: string, maxCodeFiles = MAX_CODE_FILES): ProjectFiles {
  const code: ProjectFile[] = [];
  const prisma: ProjectFile[] = [];
  let staticManifest: string | null = null;

  const visit = (folder: string): void => {
    for (const entry of listFolder(join(rootDir, folder))) {
      const path = folder === "" ? entry.name : `${folder}/${entry.name}`;
      if (entry.isDirectory()) {
        const isHidden = entry.name.startsWith(".") && entry.name !== ".well-known";
        if (!isHidden && !IGNORED_DIRECTORIES.has(entry.name)) {
          visit(path);
        }
        continue;
      }
      if (!entry.isFile()) {
        continue;
      }
      if (path.endsWith(".well-known/talvy.json")) {
        staticManifest = path;
        continue;
      }
      const isPrisma = entry.name.endsWith(".prisma");
      const isCode = CODE_FILE_PATTERN.test(entry.name) && !IGNORED_FILE_PATTERN.test(entry.name);
      if ((!isPrisma && !isCode) || statSync(join(rootDir, path)).size > MAX_FILE_BYTES) {
        continue;
      }
      (isPrisma ? prisma : code).push({ path, text: readFileSync(join(rootDir, path), "utf8") });
      if (code.length > maxCodeFiles) {
        throw new Error(`Found more than ${maxCodeFiles} source files. Point --dir at one app instead.`);
      }
    }
  };

  visit("");
  return { code, prisma, staticManifest };
}

type Declaration = ts.Expression | ts.FunctionDeclaration;

/** The names that a scope declares. Null marks a name whose value this scan cannot know, such as a parameter. */
type ScopeNames = ReadonlyMap<string, Declaration | null>;

/** Returns null when the node does not open a scope. */
function readScopeNames(node: ts.Node): ScopeNames | null {
  const names = new Map<string, Declaration | null>();

  const hide = (binding: ts.BindingName): void => {
    if (ts.isIdentifier(binding)) {
      names.set(binding.text, null);
      return;
    }
    for (const element of binding.elements) {
      if (ts.isBindingElement(element)) {
        hide(element.name);
      }
    }
  };
  const declare = (list: ts.VariableDeclarationList): void => {
    const isConst = (list.flags & ts.NodeFlags.Const) !== 0;
    for (const { name, initializer } of list.declarations) {
      if (isConst && initializer !== undefined && ts.isIdentifier(name)) {
        names.set(name.text, initializer);
      } else {
        hide(name);
      }
    }
  };

  if (ts.isFunctionLike(node)) {
    for (const parameter of node.parameters) {
      hide(parameter.name);
    }
    return names;
  }
  if (ts.isForStatement(node) || ts.isForOfStatement(node) || ts.isForInStatement(node)) {
    if (node.initializer !== undefined && ts.isVariableDeclarationList(node.initializer)) {
      declare(node.initializer);
    }
    return names;
  }
  if (!ts.isSourceFile(node) && !ts.isBlock(node)) {
    return null;
  }
  for (const statement of node.statements) {
    if (ts.isVariableStatement(statement)) {
      declare(statement.declarationList);
    } else if (ts.isFunctionDeclaration(statement) && statement.name !== undefined) {
      names.set(statement.name.text, statement);
    }
  }
  return names;
}

interface ImportBinding {
  /** The exported name, or null for `import * as name` and default imports. */
  readonly exported: string | null;
  readonly module: string;
}

function readImports(source: ts.SourceFile): ReadonlyMap<string, ImportBinding> {
  const imports = new Map<string, ImportBinding>();
  for (const statement of source.statements) {
    if (!ts.isImportDeclaration(statement) || !ts.isStringLiteral(statement.moduleSpecifier)) {
      continue;
    }
    const module = statement.moduleSpecifier.text;
    const { name, namedBindings } = statement.importClause ?? {};
    if (name !== undefined) {
      imports.set(name.text, { exported: null, module });
    }
    if (namedBindings !== undefined && ts.isNamespaceImport(namedBindings)) {
      imports.set(namedBindings.name.text, { exported: null, module });
    } else if (namedBindings !== undefined) {
      for (const item of namedBindings.elements) {
        imports.set(item.name.text, { exported: (item.propertyName ?? item.name).text, module });
      }
    }
  }
  return imports;
}

/** Its code isn't in the project. A constant of the app called `text` has nothing to do with the `text` of Drizzle. */
function isDrizzleModule(module: string): boolean {
  return /^drizzle-orm(?:\/|$)/.test(module);
}

/** How many folders two paths have in common, counted from the root of the project. */
export function countSharedFolders(file: string, other: string): number {
  const folders = file.split("/");
  const others = other.split("/");
  const firstDifference = folders.findIndex((folder, position) => folder !== others[position]);
  return firstDifference === -1 ? folders.length : firstDifference;
}

/** Several apps of a monorepo can have a table with one name. Code means the one in the closest folder. */
export function findClosestTable<TTable extends { readonly sourceFile: string }>(
  tables: readonly TTable[],
  file: string,
  matches: (table: TTable) => boolean,
): TTable | null {
  return (
    tables
      .filter(matches)
      .sort((a, b) => countSharedFolders(file, b.sourceFile) - countSharedFolders(file, a.sourceFile))[0] ?? null
  );
}

export function locate(node: ts.Node): { readonly file: string; readonly line: number } {
  const source = node.getSourceFile();
  return {
    file: source.fileName,
    line: source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1,
  };
}

export function isFunctionNode(node: ts.Node | null | undefined): node is FunctionNode {
  return (
    node !== null &&
    node !== undefined &&
    (ts.isArrowFunction(node) ||
      ts.isFunctionExpression(node) ||
      ts.isFunctionDeclaration(node) ||
      ts.isMethodDeclaration(node))
  );
}

/** What a function returns. Null stands for a `return` without a value. */
export function listReturnedValues(fn: FunctionNode): ReadonlyArray<ts.Expression | null> {
  if (fn.body === undefined || !ts.isBlock(fn.body)) {
    return fn.body === undefined ? [] : [fn.body];
  }
  const values: Array<ts.Expression | null> = [];
  const visit = (node: ts.Node): void => {
    if (ts.isReturnStatement(node)) {
      values.push(node.expression ?? null);
    } else if (!ts.isFunctionLike(node)) {
      ts.forEachChild(node, visit);
    }
  };
  visit(fn.body);
  return values;
}

/** The value of a function that always returns the same expression. */
export function findOnlyReturnedValue(fn: FunctionNode): ts.Expression | null {
  const [value, ...others] = listReturnedValues(fn);
  return others.length === 0 ? (value ?? null) : null;
}

/** Parses files on demand and follows constants, helpers, imports between project files and object spreads. */
export class CodeIndex {
  readonly #sources = new Map<string, ts.SourceFile>();
  readonly #imports = new Map<ts.SourceFile, ReadonlyMap<string, ImportBinding>>();
  readonly #scopes = new Map<ts.Node, ScopeNames | null>();

  constructor(readonly files: readonly ProjectFile[]) {}

  parse(file: ProjectFile): ts.SourceFile {
    let source = this.#sources.get(file.path);
    if (source === undefined) {
      source = ts.createSourceFile(file.path, file.text, ts.ScriptTarget.Latest, true);
      this.#sources.set(file.path, source);
    }
    return source;
  }

  #importsOf(source: ts.SourceFile): ReadonlyMap<string, ImportBinding> {
    let imports = this.#imports.get(source);
    if (imports === undefined) {
      imports = readImports(source);
      this.#imports.set(source, imports);
    }
    return imports;
  }

  #namesIn(node: ts.Node): ScopeNames | null {
    let names = this.#scopes.get(node);
    if (names === undefined) {
      names = readScopeNames(node);
      this.#scopes.set(node, names);
    }
    return names;
  }

  /** The value of a name where it is used: null when it is unknown, undefined when this file does not declare it. */
  #findLocal(identifier: ts.Identifier): Declaration | null | undefined {
    for (let node: ts.Node | undefined = identifier.parent; node !== undefined; node = node.parent) {
      const value = this.#namesIn(node)?.get(identifier.text);
      if (value !== undefined) {
        return value;
      }
    }
    return undefined;
  }

  /** The name that a reference has where it is exported, whatever this file calls it. */
  exportedName(reference: ts.Expression): { readonly name: string; readonly module: string | null } | null {
    const expr = unwrapExpression(reference);
    const imports = this.#importsOf(expr.getSourceFile());
    if (ts.isIdentifier(expr)) {
      if (this.#findLocal(expr) === null) {
        return null;
      }
      const binding = imports.get(expr.text);
      return { name: binding?.exported ?? expr.text, module: binding?.module ?? null };
    }
    if (ts.isPropertyAccessExpression(expr) && ts.isIdentifier(expr.expression)) {
      const binding = imports.get(expr.expression.text);
      return { name: expr.name.text, module: binding?.module ?? null };
    }
    return null;
  }

  #findTopLevel(name: string): Declaration | null {
    const found = this.files
      .filter((file) => file.text.includes(name))
      .map((file) => this.#namesIn(this.parse(file))?.get(name))
      .filter((declaration) => declaration !== undefined);
    return found.length === 1 ? (found[0] ?? null) : null;
  }

  #followIdentifier(identifier: ts.Identifier): Declaration | null {
    const local = this.#findLocal(identifier);
    if (local !== undefined) {
      return local;
    }
    const binding = this.#importsOf(identifier.getSourceFile()).get(identifier.text);
    return binding === undefined || binding.exported === null || isDrizzleModule(binding.module)
      ? null
      : this.#findTopLevel(binding.exported);
  }

  #followProperty(access: ts.PropertyAccessExpression, depth: number): Declaration | null {
    const owner = this.readObject(access.expression, depth + 1);
    if (owner !== null) {
      const property = owner.properties.get(access.name.text);
      return property === undefined || ts.isMethodDeclaration(property) ? null : property;
    }
    const member = this.exportedName(access);
    return member === null || member.module === null || isDrizzleModule(member.module)
      ? null
      : this.#findTopLevel(member.name);
  }

  /** The value behind an expression, or null when this scan cannot tell. */
  resolve(expr: ts.Expression, depth = 0): Declaration | null {
    const value = unwrapExpression(expr);
    if (depth > MAX_REFERENCE_DEPTH) {
      return null;
    }

    let declared: Declaration | null;
    if (ts.isPropertyAccessExpression(value)) {
      declared = this.#followProperty(value, depth);
    } else if (ts.isIdentifier(value) && value.text !== "undefined") {
      declared = this.#followIdentifier(value);
    } else {
      return value;
    }
    return declared === null || ts.isFunctionDeclaration(declared) ? declared : this.resolve(declared, depth + 1);
  }

  readString(value: ts.Expression | ts.MethodDeclaration | undefined): string | null {
    const resolved = value === undefined || ts.isMethodDeclaration(value) ? null : this.resolve(value);
    return resolved === null || ts.isFunctionDeclaration(resolved) ? null : getStringLiteralValue(resolved);
  }

  /** Null when the list is unknown, or holds something else than strings. */
  readStrings(value: ts.Expression | undefined): readonly string[] | null {
    const list = value === undefined ? null : this.resolve(value);
    const strings =
      list !== null && ts.isArrayLiteralExpression(list) ? list.elements.map((item) => this.readString(item)) : [null];
    return strings.every((item) => item !== null) ? strings : null;
  }

  readObject(expr: ts.Expression, depth = 0): ConfigObject | null {
    const value = this.resolve(expr, depth);
    if (value !== null && ts.isCallExpression(value)) {
      const helper = this.resolve(value.expression);
      const returned = isFunctionNode(helper) ? findOnlyReturnedValue(helper) : null;
      return returned === null ? null : this.readObject(returned, depth + 1);
    }
    if (value === null || !ts.isObjectLiteralExpression(value)) {
      return null;
    }

    const properties = new Map<string, ts.Expression | ts.MethodDeclaration>();
    let complete = true;
    for (const property of value.properties) {
      if (ts.isSpreadAssignment(property)) {
        const spread = this.readObject(property.expression, depth + 1);
        for (const [name, item] of spread?.properties ?? []) {
          properties.set(name, item);
        }
        complete &&= spread?.complete ?? false;
        continue;
      }
      const name = getPropertyNameText(property.name);
      if (name === null) {
        complete = false;
      } else if (ts.isPropertyAssignment(property)) {
        properties.set(name, property.initializer);
      } else if (ts.isShorthandPropertyAssignment(property)) {
        properties.set(name, property.name);
      } else if (ts.isMethodDeclaration(property)) {
        properties.set(name, property);
      }
    }
    return { properties, complete };
  }
}
