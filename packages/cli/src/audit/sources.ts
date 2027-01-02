import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { builtinModules } from "node:module";
import { dirname, join, relative, sep } from "node:path";
import ts from "typescript";
import { readProjectFiles, type ModuleResolver, type ModuleTarget, type ProjectFile } from "../source.js";
import { scanStaticSite, type StaticSiteScan } from "./static.js";

/** The code of an app, with the packages of its own team that it imports. */
export interface AuditSources {
  /** Files of the audited folder. Only these can hold routes of the app. */
  readonly appFiles: readonly ProjectFile[];
  /** Files of the app and of the packages it imports. Paths are relative to the audited folder. */
  readonly code: readonly ProjectFile[];
  readonly prisma: readonly ProjectFile[];
  readonly staticManifest: string | null;
  readonly staticSite: StaticSiteScan;
  readonly resolveModule: ModuleResolver;
  /** Packages of the same team that were read too. */
  readonly packages: readonly string[];
  /** Packages of the same team that the app imports and that are not installed. */
  readonly missingPackages: readonly string[];
  /** Files that are too large to read, and folders that this user may not open. */
  readonly skipped: readonly string[];
}

const MAX_PACKAGE_FILES = 20_000;
const MAX_FILE_BYTES = 5_000_000;
const IMPORT_PATTERN = /(?:\bfrom|\bimport|\brequire)\s*\(?\s*["']([^"'\n]+)["']/g;
const PACKAGE_NAME_PATTERN = /^(?:@[a-z0-9-][\w.-]*\/)?[a-z0-9-][\w.-]*/i;
const NODE_MODULES = "/node_modules/";

interface PackageManifest {
  readonly name: string | null;
  readonly dependencies: ReadonlySet<string>;
  readonly workspaces: readonly string[];
  readonly isRestricted: boolean;
}

const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const listStrings = (value: unknown): readonly string[] =>
  Array.isArray(value) ? value.filter((item) => typeof item === "string") : [];

function readText(path: string): string | null {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return null;
  }
}

function readManifest(folder: string): PackageManifest | null {
  let content: unknown;
  try {
    content = JSON.parse(readText(join(folder, "package.json")) ?? "null");
  } catch {
    return null;
  }
  if (!isRecord(content)) {
    return null;
  }
  const { name, workspaces, license, publishConfig, private: isPrivate } = content;
  const dependencies = ["dependencies", "devDependencies", "peerDependencies", "optionalDependencies"].flatMap((key) => {
    const list = content[key];
    return isRecord(list) ? Object.keys(list) : [];
  });
  return {
    name: typeof name === "string" ? name : null,
    dependencies: new Set(dependencies),
    workspaces: listStrings(isRecord(workspaces) ? workspaces["packages"] : workspaces),
    isRestricted:
      isPrivate === true ||
      license === "UNLICENSED" ||
      (isRecord(publishConfig) && publishConfig["access"] === "restricted"),
  };
}

/** Reads the `packages` list of pnpm-workspace.yaml, which is a list of strings. */
function readPnpmWorkspaces(folder: string): readonly string[] {
  const [, list = ""] = /^packages:[^\n]*\n((?:[ \t]*(?:-|#)[^\n]*\n?|[ \t]*\n)*)/m.exec(
    readText(join(folder, "pnpm-workspace.yaml")) ?? "",
  ) ?? [];
  return [...list.matchAll(/^[ \t]*-[ \t]*["']?([^"'#\n]+?)["']?[ \t]*(?:#.*)?$/gm)].flatMap((match) => match[1] ?? []);
}

function listFolders(folder: string): readonly string[] {
  try {
    return readdirSync(folder, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && entry.name !== "node_modules" && !entry.name.startsWith("."))
      .map((entry) => join(folder, entry.name));
  } catch {
    return [];
  }
}

const MAX_GLOB_DEPTH = 4;

/** Follows `packages/*` and `packages/**`, the only wildcards that workspaces need. */
function expandWorkspace(folder: string, segments: readonly string[], depth = 0): readonly string[] {
  const [segment, ...rest] = segments;
  if (segment === undefined || segment === "" || segment === ".") {
    return segment === undefined ? [folder] : expandWorkspace(folder, rest, depth);
  }
  if (segment === "**") {
    const deeper = depth >= MAX_GLOB_DEPTH ? [] : listFolders(folder);
    return [
      ...expandWorkspace(folder, rest, depth),
      ...deeper.flatMap((child) => expandWorkspace(child, segments, depth + 1)),
    ];
  }
  if (!segment.includes("*")) {
    return expandWorkspace(join(folder, segment), rest, depth);
  }
  const [start = "", end = ""] = segment.split("*");
  return listFolders(folder)
    .filter((child) => {
      const name = child.slice(folder.length + 1);
      return name.startsWith(start) && name.endsWith(end);
    })
    .flatMap((child) => expandWorkspace(child, rest, depth));
}

function listParents(folder: string): readonly string[] {
  const parent = dirname(folder);
  return parent === folder ? [folder] : [folder, ...listParents(parent)];
}

interface Repository {
  readonly root: string;
  /** The folder of each package of the repository, by its name. */
  readonly workspaces: ReadonlyMap<string, string>;
}

function readRepository(appFolder: string): Repository {
  const parents = listParents(appFolder);
  const end = parents.findIndex((folder) => existsSync(join(folder, ".git")));
  // Without a repository around it, nothing says that the folders above belong to the app.
  const candidates = end === -1 ? parents.slice(0, 3) : parents.slice(0, end + 1);
  for (const root of candidates) {
    const globs = [...(readManifest(root)?.workspaces ?? []), ...readPnpmWorkspaces(root)];
    const folders = globs
      .filter((glob) => !glob.startsWith("!"))
      .flatMap((glob) => expandWorkspace(root, glob.split("/")));
    const workspaces = new Map(
      [...folders, root].flatMap((folder) => {
        const name = readManifest(folder)?.name ?? null;
        return name === null ? [] : [[name, folder] as const];
      }),
    );
    if (globs.length > 0 && [root, ...folders].includes(appFolder)) {
      return { root, workspaces };
    }
  }
  return { root: end === -1 ? appFolder : (candidates.at(-1) ?? appFolder), workspaces: new Map() };
}

const scopeOf = (name: string): string | null => (name.startsWith("@") ? (name.split("/")[0] ?? null) : null);

/** The npm scopes of the team: those of its own packages, and those it takes from a registry of its own. */
function readOwnScopes(appFolder: string, { root, workspaces }: Repository): ReadonlySet<string> {
  const names = [readManifest(appFolder)?.name ?? "", ...workspaces.keys()];
  const registries = [...new Set([root, appFolder])].flatMap((folder) =>
    [...(readText(join(folder, ".npmrc")) ?? "").matchAll(/^\s*(@[\w.-]+):registry\s*=/gm)].flatMap(
      (match) => match[1] ?? [],
    ),
  );
  return new Set([...names.map(scopeOf).filter((scope) => scope !== null), ...registries]);
}

export const packageNameOf = (specifier: string): string | null => PACKAGE_NAME_PATTERN.exec(specifier)?.[0] ?? null;

/** Talvy's own code defines no entities of an app, also when both sit in one repository. */
const isTalvy = (name: string | null): boolean => name !== null && /^@?talvy(?:\/|$)/.test(name);

const listImports = (text: string): ReadonlySet<string> =>
  new Set([...text.matchAll(IMPORT_PATTERN)].flatMap((match) => match[1] ?? []));

/** Resolves imports as TypeScript does, also when the packages of a monorepo are not installed or not built. */
class ImportResolver {
  readonly #targets = new Map<string, string | null>();
  readonly #options = new Map<string, ts.CompilerOptions>();
  readonly #manifests = new Map<string, PackageManifest | null>();
  readonly #host: ts.ModuleResolutionHost;

  constructor(readonly repository: Repository) {
    const isFolder = (path: string): boolean => /\/node_modules(?:\/@[^/]+)?\/?$/.test(path) || ts.sys.directoryExists(path);
    this.#host = {
      // Declarations say nothing about tables. The code next to them does.
      fileExists: (path) => !/\.d\.[cm]?ts$/.test(path) && ts.sys.fileExists(this.#locate(path)),
      readFile: (path) => ts.sys.readFile(this.#locate(path)),
      directoryExists: (path) => isFolder(this.#locate(path)),
      realpath: (path) => ts.sys.realpath?.(this.#locate(path)) ?? this.#locate(path),
    };
  }

  /** Points `node_modules/@acme/db` to the folder of that package in the repository. */
  #locate(path: string): string {
    const start = path.lastIndexOf(NODE_MODULES);
    const inside = start === -1 ? "" : path.slice(start + NODE_MODULES.length);
    const name = packageNameOf(inside);
    const folder = name === null ? undefined : this.repository.workspaces.get(name);
    return folder === undefined || name === null ? path : folder + inside.slice(name.length);
  }

  #optionsFor(folder: string): ts.CompilerOptions {
    const known = this.#options.get(folder);
    if (known !== undefined) {
      return known;
    }
    const file = ["tsconfig.json", "jsconfig.json"].map((name) => join(folder, name)).find((path) => existsSync(path));
    let options: ts.CompilerOptions = {};
    if (file !== undefined) {
      const { config } = ts.readConfigFile(file, (path) => ts.sys.readFile(path));
      const host = { ...ts.sys, readDirectory: () => [] };
      const { baseUrl, paths, pathsBasePath } = ts.parseJsonConfigFileContent(config ?? {}, host, folder).options;
      options = {
        ...(baseUrl === undefined ? {} : { baseUrl }),
        ...(paths === undefined ? {} : { paths }),
        ...(pathsBasePath === undefined ? {} : { pathsBasePath }),
      };
    }
    const isTop = folder === this.repository.root || folder === dirname(folder);
    // A solution file only lists other configurations, and one of a subfolder can say nothing about paths.
    const inherited = options.paths === undefined && options.baseUrl === undefined && !isTop;
    const found = inherited ? this.#optionsFor(dirname(folder)) : options;
    this.#options.set(folder, found);
    return found;
  }

  #resolveWith(specifier: string, fromFile: string, options: ts.CompilerOptions): string | null {
    const { resolvedModule } = ts.resolveModuleName(
      specifier,
      fromFile,
      { ...options, allowJs: true, module: ts.ModuleKind.ESNext, moduleResolution: ts.ModuleResolutionKind.Bundler },
      this.#host,
    );
    return resolvedModule?.resolvedFileName ?? null;
  }

  /** The file behind an import, or null when it is not on this computer. */
  resolve(fromFile: string, specifier: string): string | null {
    const folder = dirname(fromFile);
    const key = `${folder}\0${specifier}`;
    const known = this.#targets.get(key);
    if (known !== undefined) {
      return known;
    }
    let target = this.#resolveWith(specifier, fromFile, this.#optionsFor(folder));
    const name = packageNameOf(specifier);
    const workspace = name === null ? undefined : this.repository.workspaces.get(name);
    if (target === null && workspace !== undefined && name !== null) {
      // Its package.json points to build output that is not there.
      const path = specifier.slice(name.length);
      for (const candidate of path === "" ? ["/src/index", "/index", "/src"] : [`/src${path}`, path, `${path}/index`]) {
        target ??= this.#resolveWith(`.${candidate}`, join(workspace, "package.json"), {});
      }
    }
    this.#targets.set(key, target);
    return target;
  }

  /** Whether the closest package.json asks for a package, so its name can't be an alias for a folder. */
  isDeclared(fromFile: string, name: string): boolean {
    for (const folder of listParents(dirname(fromFile))) {
      let manifest = this.#manifests.get(folder);
      if (manifest === undefined) {
        manifest = readManifest(folder);
        this.#manifests.set(folder, manifest);
      }
      if (manifest?.dependencies.has(name) === true) {
        return true;
      }
      if (folder === this.repository.root) {
        break;
      }
    }
    return false;
  }
}

/** The schemas of a repository whose app uses Prisma from another folder. */
function findPrismaAbove(appFolder: string, root: string): readonly string[] {
  return listParents(appFolder)
    .filter((folder) => folder.startsWith(root))
    .map((folder) => join(folder, "prisma"))
    .filter((folder) => existsSync(folder));
}

/** Reads an app and, through its imports, the packages of its own team. Nothing here runs their code. */
export function readAuditSources(rootDir: string): AuditSources {
  const appFolder = realpathSync(rootDir);
  const app = readProjectFiles(appFolder);
  const repository = readRepository(appFolder);
  const ownScopes = readOwnScopes(appFolder, repository);
  const resolver = new ImportResolver(repository);
  const toPath = (file: string): string => relative(appFolder, file).split(sep).join("/");

  const code = new Map(app.code.map((file) => [file.path, file]));
  const prisma = new Map(app.prisma.map((file) => [file.path, file]));
  const packages = new Set<string>();
  const missingPackages = new Set<string>();
  const skipped = [...app.skipped];
  const restricted = new Map<string, boolean>();

  const isOwnPackage = (file: string): boolean => {
    const start = file.lastIndexOf(NODE_MODULES);
    if (start === -1) {
      return true;
    }
    const name = packageNameOf(file.slice(start + NODE_MODULES.length));
    if (name === null) {
      return false;
    }
    let isOwn = restricted.get(name);
    if (isOwn === undefined) {
      const folder = file.slice(0, start + NODE_MODULES.length) + name;
      isOwn = ownScopes.has(scopeOf(name) ?? "") || readManifest(folder)?.isRestricted === true;
      restricted.set(name, isOwn);
    }
    return isOwn;
  };

  const addPrismaOf = (folder: string): void => {
    for (const file of readProjectFiles(folder).prisma) {
      const path = toPath(join(folder, file.path));
      prisma.set(path, { path, text: file.text });
    }
  };

  const notePackage = (file: string): void => {
    const folder = listParents(dirname(file)).find((parent) => existsSync(join(parent, "package.json")));
    const name = folder === undefined ? null : (readManifest(folder)?.name ?? null);
    if (folder === undefined || name === null || folder === appFolder || packages.has(name)) {
      return;
    }
    packages.add(name);
    if (folder !== repository.root && !appFolder.startsWith(`${folder}/`)) {
      addPrismaOf(folder);
    }
  };

  const queue = [...app.code];
  const notedFolders = new Set<string>();
  for (let file = queue.shift(); file !== undefined; file = queue.shift()) {
    const fromFile = join(appFolder, file.path);
    for (const specifier of listImports(file.text)) {
      const name = specifier.startsWith(".") ? null : packageNameOf(specifier);
      if (isTalvy(name)) {
        continue;
      }
      const target = resolver.resolve(fromFile, specifier);
      if (target === null) {
        const workspace = name === null ? undefined : repository.workspaces.get(name);
        if (workspace !== undefined) {
          // Some of its files only exist after a build, such as the client that Prisma generates.
          notePackage(join(workspace, "package.json"));
        } else if (name !== null && ownScopes.has(scopeOf(name) ?? "") && resolver.isDeclared(fromFile, name)) {
          missingPackages.add(name);
        }
        continue;
      }
      const path = toPath(target);
      if (code.has(path) || !/\.(?:[cm]?[jt]s|[jt]sx)$/.test(target) || !isOwnPackage(target)) {
        continue;
      }
      if (!path.startsWith("..") && !path.includes("node_modules/")) {
        // The app's own folder was read already, without its tests and its build output.
        continue;
      }
      if (code.size - app.code.length >= MAX_PACKAGE_FILES || statSync(target).size > MAX_FILE_BYTES) {
        skipped.push(path);
        continue;
      }
      const text = readText(target);
      if (text === null) {
        skipped.push(path);
        continue;
      }
      const read = { path, text };
      code.set(path, read);
      queue.push(read);
      if (!notedFolders.has(dirname(target))) {
        notedFolders.add(dirname(target));
        notePackage(target);
      }
    }
  }
  if (prisma.size === 0 && [...code.values()].some((file) => /@prisma\/client|\bPrismaClient\b/.test(file.text))) {
    const [folder] = findPrismaAbove(appFolder, repository.root);
    if (folder !== undefined) {
      addPrismaOf(folder);
    }
  }

  const resolveModule = (fromFile: string, specifier: string): ModuleTarget => {
    const from = join(appFolder, fromFile);
    if (isTalvy(packageNameOf(specifier))) {
      return { kind: "outside" };
    }
    const target = resolver.resolve(from, specifier);
    if (target !== null) {
      return isOwnPackage(target) ? { kind: "file", path: toPath(target) } : { kind: "outside" };
    }
    const name = specifier.startsWith(".") ? null : packageNameOf(specifier);
    const isPackage = name !== null && (specifier.startsWith("node:") || builtinModules.includes(name) || resolver.isDeclared(from, name));
    return { kind: isPackage ? "outside" : "unknown" };
  };

  return {
    appFiles: app.code,
    code: [...code.values()],
    prisma: [...prisma.values()],
    staticManifest: app.staticManifest,
    staticSite: scanStaticSite(appFolder),
    resolveModule,
    packages: [...packages].sort(),
    missingPackages: [...missingPackages].sort(),
    skipped,
  };
}
