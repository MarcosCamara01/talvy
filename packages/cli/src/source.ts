import { readdirSync, readFileSync, statSync, type Dirent } from "node:fs";
import { join, posix } from "node:path";
import ts from "typescript";
import { getPropertyNameText, getStringLiteralValue, unwrapExpression } from "./ast.js";
import { createObject, createPropertyRead, createUndefined, mentions, substitute } from "./substitute.js";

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
  /** Source files that are too large, and folders that this user may not open. */
  readonly skipped: readonly string[];
}

/** Where an import leads: to a file of the project, to a package that is not part of it, or nobody knows. */
export type ModuleTarget =
  | { readonly kind: "file"; readonly path: string }
  | { readonly kind: "outside" }
  | { readonly kind: "unknown" };

export type ModuleResolver = (fromFile: string, specifier: string) => ModuleTarget;

export type FunctionNode =
  | ts.ArrowFunction
  | ts.FunctionExpression
  | ts.FunctionDeclaration
  | ts.MethodDeclaration;

export interface ConfigObject {
  readonly properties: ReadonlyMap<string, ts.Expression | ts.MethodDeclaration>;
  /** False when a spread or a computed key hides some of the properties. */
  readonly complete: boolean;
  /** Properties that a later spread may replace, although nobody can read it. */
  readonly replaceable: ReadonlySet<string>;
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

function listFolder(path: string): readonly Dirent[] | null {
  try {
    return readdirSync(path, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1));
  } catch {
    // The volume of a database container often lies in the project and belongs to another user.
    return null;
  }
}

/** Reads the source of an app. It leaves out dependencies, tests and build output. */
export function readProjectFiles(rootDir: string, maxCodeFiles = MAX_CODE_FILES): ProjectFiles {
  const code: ProjectFile[] = [];
  const prisma: ProjectFile[] = [];
  const skipped: string[] = [];
  let staticManifest: string | null = null;

  const visit = (folder: string): void => {
    const entries = listFolder(join(rootDir, folder));
    if (entries === null) {
      skipped.push(folder);
    }
    for (const entry of entries ?? []) {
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
      if (
        path === "talvy/browser.js" ||
        path === "talvy/runtime.js" ||
        path.endsWith("/talvy/browser.js") ||
        path.endsWith("/talvy/runtime.js")
      ) {
        continue;
      }
      const isPrisma = entry.name.endsWith(".prisma");
      const isCode = CODE_FILE_PATTERN.test(entry.name) && !IGNORED_FILE_PATTERN.test(entry.name);
      if (!isPrisma && !isCode) {
        continue;
      }
      if (statSync(join(rootDir, path)).size > MAX_FILE_BYTES) {
        skipped.push(path);
        continue;
      }
      (isPrisma ? prisma : code).push({ path, text: readFileSync(join(rootDir, path), "utf8") });
      if (code.length > maxCodeFiles) {
        throw new Error(`Found more than ${maxCodeFiles} source files. Point --dir at one app instead.`);
      }
    }
  };

  visit("");
  return { code, prisma, staticManifest, skipped };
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
  // Compilers write `var` for what was a constant.
  const isCompiled = ts.isSourceFile(node) && COMPILED_FILE_PATTERN.test(node.fileName);
  const declare = (list: ts.VariableDeclarationList): void => {
    const isConst = isCompiled || (list.flags & ts.NodeFlags.Const) !== 0;
    for (const { name, initializer } of list.declarations) {
      if (readRequiredModule(initializer) !== null) {
        continue;
      }
      if (isConst && initializer !== undefined && ts.isIdentifier(name)) {
        names.set(name.text, initializer);
        continue;
      }
      hide(name);
      if (isConst && initializer !== undefined && ts.isObjectBindingPattern(name)) {
        for (const element of name.elements) {
          if (!ts.isIdentifier(element.name) || element.initializer !== undefined || element.dotDotDotToken !== undefined) {
            continue;
          }
          const property = getPropertyNameText(element.propertyName ?? element.name);
          if (property !== null) {
            names.set(element.name.text, createPropertyRead(initializer, property, element));
          }
        }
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
  readonly isDefault: boolean;
  readonly module: string;
}

const DECLARATION_PATTERN = /\b(?:const|let|var|function)\s+([\w$]+)/g;
const COMPILED_FILE_PATTERN = /\.[cm]?js$/;

/** The module of `require("module")`, also inside a helper such as `__importStar(...)`. */
function readRequiredModule(expr: ts.Expression | undefined): string | null {
  if (expr === undefined || !ts.isCallExpression(expr) || !ts.isIdentifier(expr.expression)) {
    return null;
  }
  const [argument] = expr.arguments;
  return expr.expression.text === "require"
    ? getStringLiteralValue(argument)
    : /^_*(?:import|export|to(?:ESM|CommonJS))/i.test(expr.expression.text)
      ? readRequiredModule(argument)
      : null;
}

function readImports(source: ts.SourceFile): ReadonlyMap<string, ImportBinding> {
  const imports = new Map<string, ImportBinding>();
  for (const statement of source.statements) {
    if (ts.isVariableStatement(statement)) {
      for (const { name, initializer } of statement.declarationList.declarations) {
        const module = readRequiredModule(initializer);
        if (module !== null && ts.isIdentifier(name)) {
          imports.set(name.text, { exported: null, isDefault: false, module });
        } else if (module !== null && ts.isObjectBindingPattern(name)) {
          for (const element of name.elements) {
            const exported = element.propertyName ?? element.name;
            if (ts.isIdentifier(element.name) && ts.isIdentifier(exported)) {
              imports.set(element.name.text, { exported: exported.text, isDefault: false, module });
            }
          }
        }
      }
      continue;
    }
    if (!ts.isImportDeclaration(statement) || !ts.isStringLiteral(statement.moduleSpecifier)) {
      continue;
    }
    const module = statement.moduleSpecifier.text;
    const { name, namedBindings } = statement.importClause ?? {};
    if (name !== undefined) {
      imports.set(name.text, { exported: null, isDefault: true, module });
    }
    if (namedBindings !== undefined && ts.isNamespaceImport(namedBindings)) {
      imports.set(namedBindings.name.text, { exported: null, isDefault: false, module });
    } else if (namedBindings !== undefined) {
      for (const item of namedBindings.elements) {
        imports.set(item.name.text, { exported: (item.propertyName ?? item.name).text, isDefault: false, module });
      }
    }
  }
  return imports;
}

/** What a file means by a name that it exports. */
type ExportedName =
  | { readonly kind: "local"; readonly name: string }
  | { readonly kind: "from"; readonly name: string; readonly module: string }
  | { readonly kind: "value"; readonly value: ts.Expression };

interface ModuleExports {
  readonly names: ReadonlyMap<string, ExportedName>;
  /** The modules of `export * from "module"`. */
  readonly stars: readonly string[];
}

export function hasExportModifier(node: ts.Node): boolean {
  return (
    ts.canHaveModifiers(node) &&
    ts.getModifiers(node)?.some((modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword) === true
  );
}

/** Reads `exports.name = value`, which is how CommonJS exports it. */
export function readCommonJsExport(
  statement: ts.Statement,
): { readonly name: string; readonly value: ts.Expression } | null {
  const assignment = ts.isExpressionStatement(statement) ? statement.expression : null;
  if (
    assignment === null ||
    !ts.isBinaryExpression(assignment) ||
    assignment.operatorToken.kind !== ts.SyntaxKind.EqualsToken ||
    !ts.isPropertyAccessExpression(assignment.left) ||
    !/^(?:module\.)?exports$/.test(assignment.left.expression.getText())
  ) {
    return null;
  }
  return { name: assignment.left.name.text, value: assignment.right };
}

function readExports(source: ts.SourceFile): ModuleExports {
  const names = new Map<string, ExportedName>();
  const stars: string[] = [];
  const addValue = (name: string, expr: ts.Expression): void => {
    const value = unwrapExpression(expr);
    // `exports.a = exports.b = void 0` only announces the names.
    if (ts.isVoidExpression(value) || (ts.isBinaryExpression(value) && ts.isVoidExpression(value.right))) {
      return;
    }
    names.set(name, ts.isIdentifier(value) ? { kind: "local", name: value.text } : { kind: "value", value });
  };

  for (const statement of source.statements) {
    if (ts.isExportAssignment(statement)) {
      addValue("default", statement.expression);
      continue;
    }
    if (ts.isExportDeclaration(statement)) {
      const { exportClause, moduleSpecifier } = statement;
      const module = getStringLiteralValue(moduleSpecifier);
      if (exportClause === undefined) {
        stars.push(...(module === null ? [] : [module]));
      } else if (ts.isNamedExports(exportClause)) {
        for (const { name, propertyName } of exportClause.elements) {
          const inner = (propertyName ?? name).text;
          names.set(
            name.text,
            module === null ? { kind: "local", name: inner } : { kind: "from", name: inner, module },
          );
        }
      }
      continue;
    }
    const required = ts.isExpressionStatement(statement) ? readRequiredModule(statement.expression) : null;
    if (required !== null) {
      stars.push(required);
      continue;
    }
    const assigned = readCommonJsExport(statement);
    if (assigned !== null) {
      addValue(assigned.name, assigned.value);
    } else if (ts.isVariableStatement(statement) && hasExportModifier(statement)) {
      for (const { name } of statement.declarationList.declarations) {
        const bound = ts.isObjectBindingPattern(name) ? name.elements.map((element) => element.name) : [name];
        for (const item of bound.filter(ts.isIdentifier)) {
          names.set(item.text, { kind: "local", name: item.text });
        }
      }
    } else if (ts.isFunctionDeclaration(statement) && statement.name !== undefined && hasExportModifier(statement)) {
      names.set(statement.name.text, { kind: "local", name: statement.name.text });
    }
  }
  return { names, stars };
}

/** Where a name comes from, after all the files that only pass it on. */
interface Origin {
  readonly name: string;
  /** The file that declares it, or null when the trail leaves the project. */
  readonly file: string | null;
  /** The last module that was imported on the way. */
  readonly module: string;
  readonly declaration: Declaration | null;
  /** The name belongs to a package that is not part of the project. */
  readonly isOutside: boolean;
}

export interface NamedReference {
  readonly name: string;
  readonly module: string | null;
  /** The file of the project that declares it, when that is certain. */
  readonly file: string | null;
}

/** Finds the files that relative imports mean, among the ones that were read. */
export function resolveRelativeModules(files: readonly ProjectFile[]): ModuleResolver {
  const paths = new Set(files.map((file) => file.path));
  return (fromFile, specifier) => {
    if (!/^\.{1,2}(?:\/|$)/.test(specifier)) {
      return { kind: "unknown" };
    }
    const target = posix.join(posix.dirname(fromFile), specifier);
    const base = target.replace(/\.([cm]?)jsx?$/, "");
    const path = [
      target,
      ...[base, target, `${target}/index`].flatMap((stem) =>
        [".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"].map((extension) => stem + extension),
      ),
    ].find((candidate) => paths.has(candidate));
    return path === undefined ? { kind: "unknown" } : { kind: "file", path };
  };
}

/** `(0, module.name)` calls `name` without a receiver. Compilers write it. */
function unwrapReference(expr: ts.Expression): ts.Expression {
  const value = unwrapExpression(expr);
  return ts.isBinaryExpression(value) && value.operatorToken.kind === ts.SyntaxKind.CommaToken
    ? unwrapExpression(value.right)
    : value;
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
  readonly #exports = new Map<ts.SourceFile, ModuleExports>();
  readonly #scopes = new Map<ts.Node, ScopeNames | null>();
  readonly #topLevel = new Map<string, Declaration | null>();
  readonly #callerValues = new Map<FunctionNode, Map<Declaration, boolean>>();
  #declaring: ReadonlyMap<string, readonly ProjectFile[]> | null = null;
  readonly #filesByPath: ReadonlyMap<string, ProjectFile>;
  readonly #resolveModule: ModuleResolver;

  constructor(
    readonly files: readonly ProjectFile[],
    resolveModule: ModuleResolver = resolveRelativeModules(files),
  ) {
    this.#filesByPath = new Map(files.map((file) => [file.path, file]));
    this.#resolveModule = resolveModule;
  }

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

  #exportsOf(source: ts.SourceFile): ModuleExports {
    let exported = this.#exports.get(source);
    if (exported === undefined) {
      exported = readExports(source);
      this.#exports.set(source, exported);
    }
    return exported;
  }

  #namesIn(node: ts.Node): ScopeNames | null {
    let names = this.#scopes.get(node);
    if (names === undefined) {
      names = readScopeNames(node);
      this.#scopes.set(node, names);
    }
    return names;
  }

  /** The closest scope that declares a name, or null when only an import or nothing does. */
  #findScope(identifier: ts.Identifier): ts.Node | null {
    for (let node: ts.Node | undefined = identifier.parent; node !== undefined; node = node.parent) {
      if (this.#namesIn(node)?.has(identifier.text) === true) {
        return node;
      }
    }
    return null;
  }

  /** The value of a name where it is used: null when it is unknown, undefined when this file does not declare it. */
  #findLocal(identifier: ts.Identifier): Declaration | null | undefined {
    const scope = this.#findScope(identifier);
    return scope === null ? undefined : this.#namesIn(scope)?.get(identifier.text);
  }

  exportedFunction(source: ts.SourceFile, name: string): FunctionNode | null {
    const declaration = this.#traceExport(source.fileName, name, new Set())?.declaration;
    if (!declaration) return null;
    const target = ts.isFunctionDeclaration(declaration) ? declaration : this.resolve(declaration);
    return isFunctionNode(target) ? target : null;
  }

  #traceImport(from: ts.SourceFile, name: string, module: string, visited: ReadonlySet<string>): Origin {
    const target = this.#resolveModule(from.fileName, module);
    const found = target.kind === "file" ? this.#traceExport(target.path, name, visited) : null;
    return found ?? { name, file: null, module, declaration: null, isOutside: target.kind === "outside" };
  }

  /** Follows a name through the files that export it again. Null when the file does not export it. */
  #traceExport(path: string, name: string, visited: ReadonlySet<string>): Origin | null {
    const file = this.#filesByPath.get(path);
    const step = `${path}:${name}`;
    if (file === undefined || visited.has(step)) {
      return null;
    }
    const source = this.parse(file);
    const seen = new Set([...visited, step]);
    const { names, stars } = this.#exportsOf(source);
    const exported = names.get(name);
    if (exported === undefined) {
      const origins = stars.map((module) => this.#traceImport(source, name, module, seen));
      return origins.find((origin) => origin.file !== null) ?? origins.find((origin) => origin.isOutside) ?? null;
    }
    if (exported.kind === "from") {
      return this.#traceImport(source, exported.name, exported.module, seen);
    }
    if (exported.kind === "value") {
      return { name, file: path, module: path, declaration: exported.value, isOutside: false };
    }
    const imported = this.#importsOf(source).get(exported.name);
    if (imported !== undefined && (imported.exported !== null || imported.isDefault)) {
      return this.#traceImport(source, imported.exported ?? "default", imported.module, seen);
    }
    const declaration = this.#namesIn(source)?.get(exported.name) ?? null;
    // A default export has no name of its own.
    return {
      name: name === "default" ? exported.name : name,
      file: path,
      module: path,
      declaration,
      isOutside: false,
    };
  }

  #traceBinding(source: ts.SourceFile, { exported, isDefault, module }: ImportBinding): Origin | null {
    return exported === null && !isDefault
      ? null
      : this.#traceImport(source, exported ?? "default", module, new Set());
  }

  /** The name that a reference has where it is declared, whatever this file calls it. */
  exportedName(reference: ts.Expression): NamedReference | null {
    const expr = unwrapReference(reference);
    const source = expr.getSourceFile();
    const imports = this.#importsOf(source);
    const describe = (origin: Origin, module: string, fallback: string): NamedReference =>
      origin.file === null
        ? { name: origin.name === "default" ? fallback : origin.name, module: origin.module, file: null }
        : { name: origin.name === "default" ? fallback : origin.name, module, file: origin.file };

    if (ts.isIdentifier(expr)) {
      const local = this.#findLocal(expr);
      if (local === null) {
        return null;
      }
      const binding = imports.get(expr.text);
      const origin = binding === undefined ? null : this.#traceBinding(source, binding);
      return binding === undefined || origin === null
        ? { name: expr.text, module: binding?.module ?? null, file: local === undefined ? null : source.fileName }
        : describe(origin, binding.module, expr.text);
    }
    if (ts.isPropertyAccessExpression(expr) && ts.isIdentifier(expr.expression)) {
      const owner = expr.expression;
      const binding = this.#findLocal(owner) === undefined ? imports.get(owner.text) : undefined;
      return binding === undefined
        ? { name: expr.name.text, module: null, file: null }
        : describe(this.#traceImport(source, expr.name.text, binding.module, new Set()), binding.module, expr.name.text);
    }
    return null;
  }

  /** Whether a reference leads to a package that is not part of the project. */
  isOutside(reference: ts.Expression): boolean {
    const expr = unwrapReference(reference);
    const root = ts.isPropertyAccessExpression(expr) ? unwrapExpression(expr.expression) : expr;
    if (!ts.isIdentifier(root) || this.#findLocal(root) !== undefined) {
      return false;
    }
    const module = this.exportedName(expr)?.module ?? null;
    const file = this.exportedName(expr)?.file ?? null;
    return module !== null && file === null && this.#resolveModule(expr.getSourceFile().fileName, module).kind === "outside";
  }

  /** Whether the project gives a name its value, and not a caller, the platform or the result of another call. */
  isDeclared(identifier: ts.Identifier): boolean {
    const local = this.#findLocal(identifier);
    if (local === undefined) {
      return this.#importsOf(identifier.getSourceFile()).has(identifier.text);
    }
    let owner: ts.Node | null = local;
    while (owner !== null && ts.isPropertyAccessExpression(owner)) {
      owner = unwrapExpression(owner.expression);
    }
    return owner !== null && !ts.isCallExpression(owner) && !ts.isAwaitExpression(owner);
  }

  /** Whether a package made a value, as in `const t = initTRPC.create()` and then `t.router`. */
  comesFromOutside(expr: ts.Expression, depth = 0): boolean {
    let root = unwrapReference(expr);
    while (ts.isPropertyAccessExpression(root) || ts.isCallExpression(root) || ts.isNewExpression(root) || ts.isAwaitExpression(root)) {
      root = unwrapReference(root.expression);
    }
    if (!ts.isIdentifier(root) || depth > MAX_REFERENCE_DEPTH) {
      return false;
    }
    if (this.isOutside(root)) {
      return true;
    }
    const declared = this.#followIdentifier(root);
    return declared !== null && !isFunctionNode(declared) && this.comesFromOutside(declared, depth + 1);
  }

  /** The files that declare a name, at any level. */
  #filesByName(): ReadonlyMap<string, readonly ProjectFile[]> {
    if (this.#declaring === null) {
      const declaring = new Map<string, ProjectFile[]>();
      for (const file of this.files) {
        const names = new Set([...file.text.matchAll(DECLARATION_PATTERN)].flatMap((match) => match[1] ?? []));
        for (const name of names) {
          const others = declaring.get(name);
          if (others === undefined) {
            declaring.set(name, [file]);
          } else {
            others.push(file);
          }
        }
      }
      this.#declaring = declaring;
    }
    return this.#declaring;
  }

  /** Without a path to follow, a name that only one file declares is that one. */
  #findTopLevel(name: string): Declaration | null {
    const known = this.#topLevel.get(name);
    if (known !== undefined) {
      return known;
    }
    const found = (this.#filesByName().get(name) ?? [])
      .map((file) => this.#namesIn(this.parse(file))?.get(name))
      .filter((declaration) => declaration !== undefined);
    const only = found.length === 1 ? (found[0] ?? null) : null;
    this.#topLevel.set(name, only);
    return only;
  }

  #declarationOf(origin: Origin | null): Declaration | null {
    if (origin === null) {
      return null;
    }
    if (origin.file !== null) {
      return origin.declaration;
    }
    return origin.isOutside || isDrizzleModule(origin.module) || origin.name === "default"
      ? null
      : this.#findTopLevel(origin.name);
  }

  #followIdentifier(identifier: ts.Identifier): Declaration | null {
    const local = this.#findLocal(identifier);
    if (local !== undefined) {
      return local;
    }
    const source = identifier.getSourceFile();
    const binding = this.#importsOf(source).get(identifier.text);
    return binding === undefined ? null : this.#declarationOf(this.#traceBinding(source, binding));
  }

  #followProperty(access: ts.PropertyAccessExpression, depth: number): Declaration | null {
    const owner = this.readObject(access.expression, depth + 1);
    if (owner !== null) {
      const property = owner.properties.get(access.name.text);
      return property === undefined || ts.isMethodDeclaration(property) || owner.replaceable.has(access.name.text)
        ? null
        : property;
    }
    const namespace = unwrapExpression(access.expression);
    if (!ts.isIdentifier(namespace) || this.#findLocal(namespace) !== undefined) {
      return null;
    }
    const source = namespace.getSourceFile();
    const binding = this.#importsOf(source).get(namespace.text);
    return binding === undefined
      ? null
      : this.#declarationOf(this.#traceImport(source, access.name.text, binding.module, new Set()));
  }

  /** The value behind an expression, or null when this scan cannot tell. */
  resolve(expr: ts.Expression, depth = 0): Declaration | null {
    const value = unwrapReference(expr);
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

  /** Follows aliases as far as possible, keeping the furthest expression instead of dropping to null. */
  resolveExpression(expr: ts.Expression, depth = 0): ts.Expression {
    const value = unwrapReference(expr);
    if (depth > MAX_REFERENCE_DEPTH) {
      return value;
    }
    let declared: Declaration | null;
    if (ts.isPropertyAccessExpression(value)) {
      declared = this.#followProperty(value, depth);
    } else if (ts.isIdentifier(value) && value.text !== "undefined") {
      declared = this.#followIdentifier(value);
    } else {
      return value;
    }
    if (declared === null || ts.isFunctionDeclaration(declared)) {
      return value;
    }
    return this.resolveExpression(declared, depth + 1);
  }

  /** Whether some code depends on what a function receives. */
  usesParametersOf(node: ts.Node, fn: FunctionNode, depth = 0): boolean {
    return mentions(node, (identifier) => {
      const scope = this.#findScope(identifier);
      if (scope === fn) {
        return true;
      }
      const local = scope === null || depth > MAX_REFERENCE_DEPTH ? null : this.#namesIn(scope)?.get(identifier.text);
      return (
        scope !== null &&
        !ts.isSourceFile(scope) &&
        local !== null &&
        local !== undefined &&
        isInside(scope, fn) &&
        this.#dependsOnCaller(local, fn, depth + 1)
      );
    });
  }

  /** The same question for a value that many places in a function can mention. */
  #dependsOnCaller(local: Declaration, fn: FunctionNode, depth: number): boolean {
    let answers = this.#callerValues.get(fn);
    if (answers === undefined) {
      answers = new Map();
      this.#callerValues.set(fn, answers);
    }
    let answer = answers.get(local);
    if (answer === undefined) {
      answer = this.usesParametersOf(local, fn, depth);
      answers.set(local, answer);
    }
    return answer;
  }

  /** Code from the body of a function, with the arguments of one call in place of its parameters. */
  bindArguments(code: ts.Expression, fn: FunctionNode, args: readonly ts.Expression[]): ts.Expression {
    const values = new Map<string, ts.Expression>();
    for (const [position, { name, initializer, dotDotDotToken }] of fn.parameters.entries()) {
      const argument = args[position];
      if (dotDotDotToken !== undefined || args.slice(0, position + 1).some(ts.isSpreadElement)) {
        break;
      }
      if (ts.isIdentifier(name)) {
        values.set(name.text, argument ?? initializer ?? createUndefined(fn));
      } else if (ts.isObjectBindingPattern(name)) {
        const passed = argument ?? initializer;
        this.#bindPattern(name, passed === undefined ? null : this.readObject(passed), values);
      }
    }

    const replace = (identifier: ts.Identifier, depth: number): ts.Expression | null => {
      const scope = this.#findScope(identifier);
      if (scope === fn) {
        return values.get(identifier.text) ?? null;
      }
      if (scope === null || ts.isSourceFile(scope) || depth > MAX_REFERENCE_DEPTH || !isInside(scope, fn)) {
        return null;
      }
      const local = this.#namesIn(scope)?.get(identifier.text) ?? null;
      return local === null || ts.isFunctionDeclaration(local) || !this.#dependsOnCaller(local, fn, 0)
        ? null
        : substitute(local, (inner) => replace(inner, depth + 1));
    };
    return substitute(code, (identifier) => replace(identifier, 0));
  }

  #bindPattern(pattern: ts.ObjectBindingPattern, passed: ConfigObject | null, values: Map<string, ts.Expression>): void {
    const taken = new Set<string>();
    for (const { name, propertyName, initializer, dotDotDotToken } of pattern.elements) {
      if (!ts.isIdentifier(name)) {
        continue;
      }
      if (dotDotDotToken !== undefined) {
        const rest = [...(passed?.properties ?? [])].filter(([key]) => !taken.has(key));
        // The name of the rest itself stands for what is hidden. It is a parameter, so nothing can resolve it.
        values.set(name.text, createObject(rest, passed?.complete === true ? null : name, name));
        continue;
      }
      const key = propertyName === undefined ? name.text : getPropertyNameText(propertyName);
      if (key === null) {
        continue;
      }
      taken.add(key);
      const value = passed?.properties.get(key);
      if (value !== undefined && !ts.isMethodDeclaration(value) && passed?.replaceable.has(key) !== true) {
        values.set(name.text, value);
      } else if (value === undefined && passed?.complete === true) {
        values.set(name.text, initializer ?? createUndefined(name));
      }
    }
  }

  /** The only value that a helper of the project returns, before a call fills in its parameters. */
  #readHelper(call: ts.CallExpression): { readonly helper: FunctionNode; readonly returned: ts.Expression } | null {
    const helper = this.resolve(call.expression);
    const returned = isFunctionNode(helper) ? findOnlyReturnedValue(helper) : null;
    return returned === null || !isFunctionNode(helper) ? null : { helper, returned };
  }

  /** What a call to a helper of the project returns, or null when that takes running it. */
  expandCall(call: ts.CallExpression): ts.Expression | null {
    const found = this.#readHelper(call);
    return found === null ? null : this.bindArguments(found.returned, found.helper, call.arguments);
  }

  /** The call that a helper ends in, for a cheap look before `expandCall` copies its code. */
  finalCall(call: ts.CallExpression): ts.CallExpression | null {
    const returned = this.#readHelper(call)?.returned;
    const value = returned === undefined ? null : unwrapExpression(returned);
    return value !== null && ts.isCallExpression(value) ? value : null;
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
      const returned = depth > MAX_REFERENCE_DEPTH ? null : this.expandCall(value);
      return returned === null ? null : this.readObject(returned, depth + 1);
    }
    if (value === null || !ts.isObjectLiteralExpression(value)) {
      return null;
    }

    const properties = new Map<string, ts.Expression | ts.MethodDeclaration>();
    const replaceable = new Set<string>();
    let complete = true;
    const add = (name: string, item: ts.Expression | ts.MethodDeclaration): void => {
      properties.set(name, item);
      replaceable.delete(name);
    };
    for (const property of value.properties) {
      if (ts.isSpreadAssignment(property)) {
        const spread = this.readObject(property.expression, depth + 1);
        if (spread?.complete !== true) {
          complete = false;
          for (const name of properties.keys()) {
            replaceable.add(name);
          }
        }
        for (const [name, item] of spread?.properties ?? []) {
          add(name, item);
          if (spread?.replaceable.has(name) === true) {
            replaceable.add(name);
          }
        }
        continue;
      }
      const name = getPropertyNameText(property.name);
      if (name === null) {
        complete = false;
      } else if (ts.isPropertyAssignment(property)) {
        add(name, property.initializer);
      } else if (ts.isShorthandPropertyAssignment(property)) {
        add(name, property.name);
      } else if (ts.isMethodDeclaration(property)) {
        add(name, property);
      }
    }
    return { properties, complete, replaceable };
  }
}

function isInside(node: ts.Node, ancestor: ts.Node): boolean {
  for (let current: ts.Node | undefined = node; current !== undefined; current = current.parent) {
    if (current === ancestor) {
      return true;
    }
  }
  return false;
}
