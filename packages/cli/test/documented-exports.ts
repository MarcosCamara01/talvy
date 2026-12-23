import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

export const repoRoot = resolve(fileURLToPath(import.meta.url), "../../../..");

export interface PackageManifest {
  readonly name: string;
  readonly version: string;
  readonly description?: string;
  readonly license?: string;
  readonly keywords?: readonly string[];
  readonly type?: string;
  readonly files?: readonly string[];
  readonly engines?: Readonly<Record<string, string>>;
  readonly publishConfig?: { readonly access?: string };
  readonly bin?: Readonly<Record<string, string>>;
  readonly exports: Readonly<Record<string, { readonly types: string; readonly default: string }>>;
  readonly dependencies?: Readonly<Record<string, string>>;
  readonly peerDependencies?: Readonly<Record<string, string>>;
  readonly peerDependenciesMeta?: Readonly<Record<string, { readonly optional?: boolean }>>;
}

export function readManifest(packageDir: string): PackageManifest {
  return JSON.parse(readFileSync(join(packageDir, "package.json"), "utf8")) as PackageManifest;
}

/** Built type definitions behind an import path such as "@talvy/drizzle/pg", according to its package.json. */
function resolveTypesFile(entry: string): string {
  const [, packageName = "", ...subpath] = entry.split("/");
  const packageDir = join(repoRoot, "packages", packageName);
  const target = readManifest(packageDir).exports[[".", ...subpath].join("/")];
  if (target === undefined) throw new Error(`${entry} is not an entry point of its package.`);
  return join(packageDir, target.types);
}

/** What a document takes from each entry point, in its code and in text such as "`name` from `@talvy/core`". */
export function readDocumentedExports(markdown: string): ReadonlyMap<string, ReadonlySet<string>> {
  const namesByEntry = new Map<string, Set<string>>();
  const add = (entry: string, name: string) => {
    namesByEntry.set(entry, (namesByEntry.get(entry) ?? new Set()).add(name));
  };
  for (const [, names = "", entry = ""] of markdown.matchAll(
    /(?:import|export) (?:type )?\{([^}]*)\} from "(@talvy\/[^"]+)"/g,
  )) {
    for (const name of names.split(",")) {
      const exported = name.trim().replace(/^type /, "").split(" as ")[0];
      if (exported) add(entry, exported);
    }
  }
  for (const [, name = "", entry = ""] of markdown.matchAll(/`(\w+)(?:\([^`]*\))?` from `(@talvy\/[^`]+)`/g)) {
    add(entry, name);
  }
  return namesByEntry;
}

/** The documented names that the built packages don't export. */
export function findMissingExports(namesByEntry: ReadonlyMap<string, ReadonlySet<string>>): readonly string[] {
  const typesFiles = new Map([...namesByEntry.keys()].map((entry) => [entry, resolveTypesFile(entry)]));
  const program = ts.createProgram([...typesFiles.values()], {
    module: ts.ModuleKind.ESNext,
    moduleResolution: ts.ModuleResolutionKind.Bundler,
    skipLibCheck: true,
  });
  const checker = program.getTypeChecker();
  return [...namesByEntry].flatMap(([entry, names]) => {
    const source = program.getSourceFile(typesFiles.get(entry) ?? "");
    const module = source === undefined ? undefined : checker.getSymbolAtLocation(source);
    const exported = new Set(
      module === undefined ? [] : checker.getExportsOfModule(module).map((symbol) => symbol.name),
    );
    return [...names].filter((name) => !exported.has(name)).map((name) => `${name} from ${entry}`);
  });
}

/** `create-next-app` makes CommonJS projects. There, tsx refuses top-level await in a .ts file and accepts it in .mts. */
export const SCRIPT_WITHOUT_AWAIT = /\bscripts\/[\w-]+\.ts\b/;

export interface DocumentLink {
  readonly from: string;
  readonly link: string;
  readonly target: string;
  readonly isBroken: boolean;
}

/**
 * The links in Markdown files, which are keyed by their path. One to a missing file or heading is broken. `isOtherFile`
 * says which files exist besides the Markdown ones.
 */
export function readLinks(
  files: Readonly<Record<string, string>>,
  isOtherFile: (path: string) => boolean = () => false,
): readonly DocumentLink[] {
  const withoutCode = (markdown: string) => markdown.replace(/^```[\s\S]*?^```/gm, "");
  const anchorsOf = (markdown: string) =>
    [...withoutCode(markdown).matchAll(/^#+ (.+)$/gm)].map(([, title = ""]) =>
      title.toLowerCase().replace(/[^\w\s-]/g, "").replace(/\s/g, "-"),
    );

  return Object.entries(files).flatMap(([from, markdown]) =>
    [...withoutCode(markdown).matchAll(/\]\((?!https?:)([^)#]*)(?:#([^)]*))?\)/g)].map(([link, path = "", anchor]) => {
      const target = path === "" ? from : join(dirname(from), path);
      const content = files[target];
      const isBroken =
        content === undefined ? !isOtherFile(target) : anchor !== undefined && !anchorsOf(content).includes(anchor);
      return { from, link, target, isBroken };
    }),
  );
}
