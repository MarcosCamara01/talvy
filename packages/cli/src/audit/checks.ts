import type { PageInspection } from "@talvy/benchmark";
import { joinNames } from "../format.js";
import { findOwners, isOwnerColumn, renderScope, type TableOwners } from "../row-scope.js";
import type { IntrospectedColumn, IntrospectedTable } from "../types.js";
import { hasDestructiveActionVerb, type ClientActionScan } from "./client-actions.js";
import { listExposedColumns, type ScannedAllowlist, type ScannedEntity } from "./entities.js";
import { ownershipOf, type Ownership, type TableOwnership } from "./ownership.js";
import { classifyColumnRisk } from "./privacy.js";
import type { RouteScan } from "./routes.js";
import { MAX_ROW_TOKENS, PAGE_TOKEN_STEPS, type AuditCheckId } from "./rubric.js";
import type { ScannedScope } from "./scope.js";
import {
  findStaticArtifactIssues,
  resolveIndexedMarkdownPath,
  siblingMarkdownPath,
  type StaticSiteScan,
} from "./static.js";
import {
  ESTIMATED_ROWS,
  estimateRowChars,
  estimateTokens,
  listRowColumns,
  toTokens,
} from "./tokens.js";
import type { AuditFinding, AuditLocation, AuditSeverity, CheckResult } from "./types.js";

export interface ExtendedPageManifest {
  readonly name: string;
  readonly mcpEndpoint: string | null;
  readonly transport?: "rpc" | "static" | "client";
  readonly endpoints?: {
    readonly mcp?: string;
    readonly index?: string;
    readonly llms?: string;
  };
  readonly entities: ReadonlyArray<{
    readonly name: string;
    readonly exposedFields: readonly string[];
  }>;
  readonly actions?: ReadonlyArray<{
    readonly name: string;
    readonly description?: string;
  }>;
}

export type AuditedPageInspection = Omit<PageInspection, "manifest"> & {
  readonly manifest: ExtendedPageManifest | null;
  readonly hasTalvySurface?: boolean;
};

export interface ProjectScan extends RouteScan {
  readonly tables: readonly IntrospectedTable[];
  readonly entities: readonly ScannedEntity[];
  readonly hasStandaloneActions: boolean;
  readonly hasDatabaseSurface: boolean;
  readonly staticSite: StaticSiteScan;
  readonly clientActions: ClientActionScan;
  readonly targetDirHint: string;
}

interface Failure {
  readonly message: string;
  /** Defaults to `warning`. */
  readonly severity?: "critical" | "warning";
  readonly location?: AuditLocation;
  readonly example?: string;
  /** Part of the unit that still counts as passed, from 0 to 1. */
  readonly earned?: number;
}

/** Counts what passed, what did not and what nobody can judge from the code. */
function openCheck(id: AuditCheckId) {
  const findings: AuditFinding[] = [];
  let passed = 0;
  let total = 0;
  let notJudged = 0;
  let example: string | undefined;

  const report = (severity: AuditSeverity, message: string, location?: AuditLocation): void => {
    findings.push({ check: id, severity, message, ...(location !== undefined ? { location } : {}) });
  };

  return {
    pass(): void {
      passed += 1;
      total += 1;
    },
    fail(failure: Failure): void {
      passed += failure.earned ?? 0;
      total += 1;
      example ??= failure.example;
      report(failure.severity ?? "warning", failure.message, failure.location);
    },
    /** Not knowing never helps an app, so this takes part in the total like a failure. */
    doubt(message: string, location?: AuditLocation, cases = 1): void {
      total += cases;
      notJudged += cases;
      report("info", message, location);
    },
    note(message: string, location?: AuditLocation): void {
      report("info", message, location);
    },
    close(): CheckResult {
      return { id, passed, total, notJudged, findings, ...(example !== undefined ? { example } : {}) };
    },
  };
}

const namesOf = (columns: readonly IntrospectedColumn[]): readonly string[] =>
  columns.map((column) => column.name);

type JudgedColumn = Parameters<typeof classifyColumnRisk>[0];

const hasCredential = (columns: readonly JudgedColumn[], table?: IntrospectedTable): boolean =>
  columns.some((column) => classifyColumnRisk(column, table) === "credential");

/** Names of the columns that agents should not read, credentials first. */
function listRiskyNames(columns: readonly JudgedColumn[], table?: IntrospectedTable): readonly string[] {
  return (["credential", "sensitive"] as const).flatMap((risk) =>
    columns.filter((column) => classifyColumnRisk(column, table) === risk).map((column) => column.name),
  );
}

/** An allowlist that Talvy accepts, so it holds the key and is never empty. */
function exposeExample(columns: readonly IntrospectedColumn[], table?: IntrospectedTable): string {
  const safe = columns
    .filter((column) => classifyColumnRisk(column, table) === null)
    .sort((a, b) => Number(b.isPrimaryKey) - Number(a.isPrimaryKey));
  const names = safe.length === 0 ? ["id"] : namesOf(safe.slice(0, 6));
  return `expose: [${names.map((name) => `"${name}"`).join(", ")}],`;
}

function tableLocation(table: IntrospectedTable): AuditLocation {
  return { file: table.sourceFile };
}

function checkAllowlists({ entities, tables, reads }: ProjectScan): CheckResult {
  const check = openCheck("exposure-allowlists");

  if (entities.length === 0) {
    for (const table of tables) {
      if (reads.some((read) => read.routerPath !== undefined && read.table === table)) continue;
      const risky = listRiskyNames(table.columns, table);
      if (risky.length > 0) {
        check.fail({
          message: `Raw rows of ${table.exportName} let agents read ${joinNames(risky, 6)}.`,
          location: tableLocation(table),
          example: exposeExample(table.columns, table),
        });
      } else if (table.hasHiddenColumns === true) {
        check.doubt(hiddenColumns(table), tableLocation(table));
      } else {
        check.pass();
      }
    }
    return check.close();
  }

  for (const allowlist of entities.flatMap((entity) => [entity, ...entity.relations])) {
    const { label, location, expose } = allowlist;
    if (expose.kind === "unreadable") {
      check.doubt(`${label} takes expose from code this scan cannot follow. Check that list by hand.`, location);
      continue;
    }
    if (allowlist.hasHiddenOptions) {
      check.note(`${label} takes other options from code this scan cannot follow. Check them by hand.`, location);
    }
    if (expose.kind === "computed") {
      check.fail({
        message: `${label} builds expose with code, so a new column reaches agents without a review.`,
        location,
        example: exposeExample(allowlist.table?.columns ?? [], allowlist.table ?? undefined),
      });
      continue;
    }

    const columns = listExposedColumns(allowlist);
    const table = allowlist.table ?? undefined;
    const risky = listRiskyNames(columns, table);
    if (risky.length === 0) {
      check.pass();
      continue;
    }
    check.fail({
      ...(hasCredential(columns, table)
        ? { severity: "critical", message: `${label} lets agents read ${joinNames(risky, 6)}.` }
        : { message: `${label} exposes data that looks private (${joinNames(risky, 6)}).` }),
      location,
      example: exposeExample(columns, table),
    });
  }
  return check.close();
}

const hiddenColumns = (table: IntrospectedTable): string =>
  `${table.exportName} has columns in code this scan cannot follow. Check them for owners and private data.`;

function checkRoutes({ reads, unreadRoutes, unreadStyles }: ProjectScan): CheckResult {
  const check = openCheck("exposure-routes");
  const routesByQuery = new Map<string, Set<string>>();
  const queryOf = ({ location, position, table }: RouteScan["reads"][number]): string =>
    `${location.file}:${position}:${table.exportName}`;
  for (const read of reads) {
    routesByQuery.set(queryOf(read), (routesByQuery.get(queryOf(read)) ?? new Set()).add(read.route));
  }
  const queries = new Map(
    // A query that sits in a route counts as such, also when other routes reach it.
    [...reads].sort((a, b) => Number(a.isInRoute) - Number(b.isInRoute)).map((read) => [queryOf(read), read] as const),
  );
  for (const [query, { table, location, readsEveryColumn, isInRoute }] of queries) {
    const risky = listRiskyNames(table.columns, table);
    if (risky.length === 0) {
      continue;
    }
    if (readsEveryColumn === false) {
      check.pass();
    } else if (readsEveryColumn === null) {
      check.doubt(`This query on ${table.exportName} takes its columns from code this scan cannot follow.`, location);
    } else if (isInRoute) {
      check.fail({
        message: `This query reads every column of ${table.exportName}, with ${joinNames(risky, 6)}.`,
        location,
      });
    } else {
      const routes = [...(routesByQuery.get(query) ?? [])];
      check.doubt(
        `This query reads every column of ${table.exportName}, with ${joinNames(risky, 6)}. Check what ${joinNames(routes, 2)} ${routes.length === 1 ? "returns" : "return"}.`,
        location,
      );
    }
  }
  for (const { name, amount, location } of unreadStyles) {
    check.doubt(`This audit doesn't look at what ${name} return (about ${amount}).`, location, amount);
  }
  for (const { file, path, reason, location } of unreadRoutes) {
    // An opaque MCP mount counts against route coverage. Its tools use the entity allowlists.
    if (path?.endsWith("/mcp")) continue;
    check.doubt(`Not every query of ${path ?? file} is known, because ${reason}.`, location);
  }
  return check.close();
}

const UNKNOWN_OWNER: Ownership = { kind: "unknown", columns: [] };

/** The owner columns that a condition reads: by property, in raw SQL, or through the relation that holds them. */
function readOwnerColumns(
  scope: ScannedScope,
  table: IntrospectedTable,
  owners: readonly IntrospectedColumn[],
): readonly IntrospectedColumn[] {
  if (scope.kind !== "filters") {
    return [];
  }
  const words = new Set(scope.text.split(/\W+/));
  return owners.filter(
    (column) =>
      scope.names.includes(column.name) ||
      words.has(column.sqlName) ||
      table.relations.some(
        (relation) => relation.localKey === column.name && scope.names.includes(relation.name),
      ),
  );
}

/** Whether this scan can say which rows of an entity its filter lets through. */
function canFollowScope({ scope, table }: ScannedEntity): boolean {
  return scope.kind === "filters" ? table !== null && !scope.delegates : scope.kind !== "unreadable" && scope.kind !== "adapter";
}

/** Undefined when nothing that `talvy init` knows can filter the rows. */
function scopeExample(table: IntrospectedTable, tableOwners: TableOwners): string | undefined {
  const conditions = tableOwners.get(table) ?? [];
  if (conditions.length === 0) {
    return undefined;
  }
  const condition = renderScope(table.orm, conditions);
  return table.orm === "prisma" ? `scope: (ctx) => (${condition}),` : `scope: (ctx, table) => ${condition},`;
}

function describeMissingScope(
  { label, hasReadGuard }: ScannedEntity,
  owners: string,
  isCertain: boolean,
  relation?: string,
): Pick<Failure, "severity" | "message"> {
  const subject = `${relation ?? label} has no scope`;
  const effect = `reads the rows of all owners (${owners})${relation === undefined ? "" : ` through ${label}`}.`;
  if (hasReadGuard) {
    return { message: `${subject}. Every caller that authorizeRead lets in ${effect}` };
  }
  return { ...(isCertain ? { severity: "critical" } : {}), message: `${subject}, so every caller ${effect}` };
}

function describeOwnedTable(table: IntrospectedTable, ownership: Ownership): string {
  const names = joinNames(namesOf(ownership.columns), 6);
  switch (ownership.kind) {
    case "parent":
      return `${table.exportName} has rows that belong to someone through another table (${names}).`;
    case "self":
      return `${table.exportName} has a row for each person, team or project (${names}).`;
    default:
      return `${table.exportName} has rows with an owner (${names}).`;
  }
}

function checkScope({ entities, tables, reads }: ProjectScan, ownership: TableOwnership): CheckResult {
  const check = openCheck("isolation-scope");
  const tableOwners = findOwners(tables);
  const ownershipFor = (table: IntrospectedTable): Ownership => ownership.get(table) ?? UNKNOWN_OWNER;
  const exampleFor = (table: IntrospectedTable): Pick<Failure, "example"> => {
    const example = scopeExample(table, tableOwners);
    return example === undefined ? {} : { example };
  };

  const routed = new Set<IntrospectedTable>();
  for (const { table, routerPath, location, filters } of reads) {
    if (routerPath === undefined) continue;
    routed.add(table);
    const owner = ownershipFor(table);
    if (owner.kind === "none") continue;
    const names = namesOf(owner.columns);
    if (owner.kind === "unknown") {
      check.doubt(`Check which rows of ${table.exportName} the route ${routerPath} can read. Its owner filter is unclear.`, location);
    } else if (names.some((name) => filters.trusted.includes(name))) {
      check.pass();
    } else if (filters.hasUnknown || names.some((name) => filters.unclear.includes(name))) {
      check.doubt(`Check which rows of ${table.exportName} the route ${routerPath} can read. Its owner filter is unclear.`, location);
    } else {
      check.fail({
        message: `The query on ${table.exportName} in ${routerPath} does not filter by its owner (${joinNames(names, 6)}).`,
        location,
      });
    }
  }

  if (entities.length === 0) {
    for (const table of tables) {
      if (routed.has(table)) continue;
      const owner = ownershipFor(table);
      if (owner.kind === "unknown") {
        check.doubt(hiddenColumns(table), tableLocation(table));
      } else if (owner.kind !== "none") {
        check.fail({
          message: `${describeOwnedTable(table, owner)} Without a scope, an agent reads the rows of every owner.`,
          location: tableLocation(table),
          ...exampleFor(table),
        });
      }
    }
    return check.close();
  }

  const judge = (
    { label, location, scope, table }: ScannedAllowlist,
    /** The table whose readable rows lead to these. */
    parent: IntrospectedTable | null,
    judgeMissing: (owner: Ownership, failure: Pick<Failure, "location" | "example">) => void,
  ): void => {
    const owner = table === null ? UNKNOWN_OWNER : ownershipFor(table);
    if (scope.kind === "denies") {
      const message = `${label} denies every read, because its scope lets no row through.`;
      check.fail({
        location,
        message: owner.kind === "none" ? `${message} Remove scope if every caller may read these rows.` : message,
        ...(table === null ? {} : exampleFor(table)),
      });
      return;
    }
    if (table === null) {
      if (scope.kind === "everyRow") {
        check.pass();
        return;
      }
      check.doubt(`No table was found for ${label}, so its row-level scope was not checked.`, location);
      return;
    }
    if (owner.kind === "none") {
      return;
    }
    if (owner.kind === "unknown") {
      if (scope.kind === "everyRow") {
        check.pass();
      } else {
        check.doubt(hiddenColumns(table), tableLocation(table));
      }
      return;
    }

    const names = joinNames(namesOf(owner.columns), 6);
    const failure = { location, ...exampleFor(table) };
    const cannotFollow = `${label} filters its rows with code this scan cannot follow. Check that it uses ${names}.`;

    switch (scope.kind) {
      case "adapter":
      case "unreadable":
        check.doubt(cannotFollow, location);
        return;
      case "missing": {
        // The lines of an order that a caller may read need no filter of their own.
        const leadsToParent = table.relations.some(
          (item) =>
            item.cardinality === "one" &&
            item.targetTable === parent?.exportName &&
            owner.columns.some((column) => column.name === item.localKey),
        );
        if (owner.kind !== "parent" || !leadsToParent) {
          judgeMissing(owner, failure);
        }
        return;
      }
      case "everyRow":
        check.pass();
        check.note(
          `${label} allows every row on purpose, although its rows have an owner (${names}).`,
          location,
        );
        break;
      case "filters": {
        const read = namesOf(readOwnerColumns(scope, table, owner.columns));
        const missed = namesOf(owner.columns).filter((name) => !read.includes(name));
        if (read.length > 0) {
          check.pass();
          if (missed.length > 0) {
            check.note(
              `${label} filters by ${joinNames(read, 6)} but not by ${joinNames(missed, 6)}. Check that you want that.`,
              location,
            );
          }
        } else if (scope.delegates) {
          check.doubt(cannotFollow, location);
        } else {
          check.fail({
            ...failure,
            message: `${label} has a scope that does not use its owner (${names}), so callers can read the rows of others.`,
          });
        }
        break;
      }
      default: {
        const _exhaustive: never = scope;
        return _exhaustive;
      }
    }
    if (scope.deniesSomeCallers) {
      check.note(`${label} returns no condition for some callers. Talvy answers them with FORBIDDEN.`, location);
    }
  };

  /** Other names than these, such as `projectId`, can mean something else than an owner. */
  const isCertain = (owner: Ownership): boolean => owner.columns.some(isOwnerColumn);

  for (const entity of entities) {
    judge(entity, null, (owner, failure) => {
      check.fail({
        ...failure,
        ...describeMissingScope(entity, joinNames(namesOf(owner.columns), 6), isCertain(owner)),
      });
    });
    if (entity.scope.kind === "denies") {
      // Nobody reaches the rows of its relations either.
      continue;
    }

    for (const relation of entity.relations) {
      judge(relation, entity.table, (owner, failure) => {
        const names = joinNames(namesOf(owner.columns), 6);
        const parentReads =
          entity.table === null
            ? []
            : readOwnerColumns(entity.scope, entity.table, ownershipFor(entity.table).columns);
        const sharesOwner = parentReads.some((column) => owner.columns.some((item) => item.name === column.name));
        if (sharesOwner) {
          check.pass();
        } else if (!canFollowScope(entity)) {
          check.doubt(
            `${relation.label} has no scope of its own, and this scan cannot follow the one of ${entity.label}.`,
            relation.location,
          );
        } else if (parentReads.length > 0) {
          check.fail({
            ...failure,
            message: `${relation.label} has no scope of its own. Only the filter of ${entity.label} keeps out other owners (${names}).`,
          });
        } else {
          check.fail({ ...failure, ...describeMissingScope(entity, names, isCertain(owner), relation.label) });
        }
      });
    }
  }
  return check.close();
}

const RELATION_EXAMPLE = 'cardinality: "many", lazy: true, maxItemsPerParent: 10,';

function checkRelations({ entities, tables }: ProjectScan): CheckResult {
  const check = openCheck("context-relations");

  if (entities.length === 0) {
    for (const table of tables) {
      const { rawTokensWithChildren } = estimateTokens(table.exportName, table, [], tables);
      for (const relation of table.relations.filter((item) => item.cardinality === "many")) {
        check.fail({
          message: `${table.exportName} has many ${relation.targetTable}. ${ESTIMATED_ROWS} rows with all their children cost about ${(rawTokensWithChildren ?? 0).toLocaleString("en-US")} tokens.`,
          location: tableLocation(table),
          example: RELATION_EXAMPLE,
        });
      }
    }
    return check.close();
  }

  for (const relation of entities.flatMap((entity) => entity.relations)) {
    if (relation.cardinality !== "many") {
      continue;
    }
    if (relation.lazy && relation.hasItemLimit) {
      check.pass();
      continue;
    }
    if (relation.hasHiddenOptions) {
      check.doubt(`${relation.label} takes options from code this scan cannot follow. Check that it is lazy and limited.`, relation.location);
      continue;
    }
    check.fail({
      message: relation.lazy
        ? `${relation.label} does not set maxItemsPerParent, so it relies on the default of 10.`
        : `${relation.label} is not lazy, so every row carries its children.`,
      location: relation.location,
      example: RELATION_EXAMPLE,
    });
  }
  return check.close();
}

const PREVIEW_EXAMPLE = "compactPreview: ({ id, name }) => ({ id, name }),";

function checkRowSize({ entities, tables }: ProjectScan): CheckResult {
  const check = openCheck("context-rows");
  const rows =
    entities.length === 0
      ? tables.map((table) => ({
          name: table.exportName,
          columns: table.columns,
          location: tableLocation(table),
          isCompact: false,
          canBeLonger: table.hasHiddenColumns === true,
          canBeShorter: false,
        }))
      : entities.map((entity) => ({
          name: entity.label,
          columns: listRowColumns(entity),
          location: entity.location,
          isCompact: entity.hasCompactPreview,
          canBeLonger: false,
          canBeShorter: entity.hasHiddenOptions,
        }));

  for (const { name, columns, location, isCompact, canBeLonger, canBeShorter } of rows) {
    const cannotEstimate = `The size of a row of ${name} is unknown, because this scan cannot follow all its fields.`;
    if (columns.length === 0) {
      check.doubt(cannotEstimate, location);
      continue;
    }
    const tokens = toTokens(estimateRowChars(columns));
    if (isCompact || tokens <= MAX_ROW_TOKENS) {
      if (canBeLonger) {
        check.doubt(cannotEstimate, location);
      } else {
        check.pass();
      }
    } else if (canBeShorter) {
      check.doubt(cannotEstimate, location);
    } else {
      check.fail({
        message: `${name} costs about ${tokens} tokens per row.`,
        location,
        example: PREVIEW_EXAMPLE,
      });
    }
  }
  return check.close();
}

const MANIFEST_EXAMPLE = `// app/.well-known/talvy.json/route.ts
export const GET = createTalvyWellKnownHandler({ runtime, getContext, name: "My app" });`;

const MCP_EXAMPLE = `// app/api/mcp/route.ts
const handler = createTalvyMcpHttpHandler({ name: "my-app", version: "1.0.0", runtime, getContext });
export { handler as GET, handler as POST, handler as DELETE };`;

const WEB_MCP_EXAMPLE = `import { registerTalvyWebMcp } from "@talvy/client/webmcp";
await registerTalvyWebMcp();`;

const ACTION_EXAMPLE = `actions: {
  archive: defineAction({
    risk: "reversible",
    params: {},
    authorize: ({ ctx }) => ctx.roles.includes("editor"),
    execute: async ({ rows, tx }) => { /* change the rows */ },
  }),
},`;

function checkDiscovery(project: ProjectScan): readonly CheckResult[] {
  const entities = openCheck("discovery-entities");
  const manifest = openCheck("discovery-manifest");
  const mcp = openCheck("discovery-mcp");
  const actions = openCheck("discovery-actions");

  if (project.entities.length > 0) {
    entities.pass();
  } else {
    entities.fail({
      message:
        "No Talvy entity was found, so agents have no typed way to read this app. The init command writes entities with allowlists, owner filters and lazy relations.",
      example: "npx @talvy/cli init",
    });
  }
  if (project.manifestFile !== null) {
    manifest.pass();
  } else {
    manifest.fail({
      message: "Nothing serves /.well-known/talvy.json, so agents cannot find out what the app offers.",
      example: MANIFEST_EXAMPLE,
    });
  }
  if (project.mcpFile !== null) {
    mcp.pass();
  } else {
    mcp.fail({
      message: "No MCP endpoint was found, so MCP clients cannot connect.",
      example: MCP_EXAMPLE,
    });
  }
  if (project.hasStandaloneActions || project.entities.some((entity) => entity.hasActions)) {
    actions.pass();
  } else if (project.entities.some((entity) => entity.hasHiddenOptions)) {
    actions.doubt("Some entities take options from code this scan cannot follow, so their actions are unknown.");
  } else {
    actions.fail({
      message: "No entity has actions, so agents can read but not act.",
      example: ACTION_EXAMPLE,
    });
  }

  return [entities.close(), manifest.close(), mcp.close(), actions.close()];
}

const CLIENT_ACTION_SCHEMA_EXAMPLE = `defineClientAction({
  name: "my_action",
  description: "Describe what this action does.",
  readOnly: true,
  inputSchema: z.object({ query: z.string().min(1) }),
  execute: (input) => ({ ok: true, query: input.query }),
});`;

const CLIENT_ACTION_REGISTER_EXAMPLE = `await registerClientActions({
  name: "My App",
  actions: [myAction],
});`;

function checkStaticExposure(staticSite: StaticSiteScan): CheckResult {
  const check = openCheck("static-exposure");
  const hiddenByMdPath = new Map<string, readonly string[]>();
  for (const page of staticSite.pages) {
    if (page.hiddenSnippets.length > 0) {
      hiddenByMdPath.set(siblingMarkdownPath(page.path), page.hiddenSnippets);
    }
  }

  const artifacts: Array<{
    readonly file: { readonly path: string; readonly text: string };
    readonly kind: "index" | "manifest" | "llms" | "markdown";
    readonly hiddenSnippets?: readonly string[];
  }> = [];

  if (staticSite.indexJson !== null) {
    artifacts.push({ file: staticSite.indexJson, kind: "index" });
  }
  if (staticSite.manifestJson !== null) {
    artifacts.push({ file: staticSite.manifestJson, kind: "manifest" });
  }
  if (staticSite.llmsTxt !== null) {
    artifacts.push({ file: staticSite.llmsTxt, kind: "llms" });
  }
  for (const [mdPath, mdFile] of staticSite.markdownFiles) {
    artifacts.push({
      file: mdFile,
      kind: "markdown",
      hiddenSnippets: hiddenByMdPath.get(mdPath) ?? [],
    });
  }

  for (const { file, kind, hiddenSnippets } of artifacts) {
    const issues = findStaticArtifactIssues(file, kind, hiddenSnippets);
    if (issues.length === 0) {
      check.pass();
      continue;
    }
    for (const issue of issues) {
      check.fail({
        severity: "critical",
        message: issue,
        location: { file: file.path },
      });
    }
  }

  return check.close();
}

function checkStaticMarkdown(
  staticSite: StaticSiteScan,
  hasClientActions: boolean,
  targetDirHint: string,
): CheckResult {
  const check = openCheck("static-markdown");
  const example = `npx @talvy/cli build --static ${targetDirHint}`;

  if (staticSite.indexJson === null) {
    check.fail({
      message: "Missing /talvy/index.json. Build the static index so agents can query pages without scraping HTML.",
      example,
    });
  } else if (staticSite.parsedIndex === null) {
    check.fail({
      message: `${staticSite.indexJson.path} does not match the Talvy static site index schema.`,
      location: { file: staticSite.indexJson.path },
      example,
    });
  } else {
    check.pass();
  }

  const indexedMdPaths =
    staticSite.parsedIndex === null
      ? null
      : new Set(
          staticSite.parsedIndex.pages.map((record) =>
            resolveIndexedMarkdownPath(
              record.markdownUrl,
              staticSite.parsedIndex?.basePath,
              staticSite.staticPrefix,
            ),
          ),
        );

  for (const page of staticSite.pages) {
    if (page.isEmptySpaShell && !hasClientActions) {
      check.fail({
        message: `${page.path} looks like an empty client-rendered SPA shell (0 words) with no client actions.`,
        location: { file: page.path },
        example,
      });
      continue;
    }

    const expectedMd = siblingMarkdownPath(page.path);
    const mdFile = staticSite.markdownFiles.get(expectedMd);
    if (mdFile === undefined) {
      check.fail({
        message: `${page.path} has no sibling Markdown file (${expectedMd}).`,
        location: { file: page.path },
        example,
      });
      continue;
    }
    if (mdFile.text.trim().length === 0) {
      check.fail({
        message: `${expectedMd} is empty.`,
        location: { file: expectedMd },
        example,
      });
      continue;
    }
    if (indexedMdPaths !== null && !indexedMdPaths.has(expectedMd)) {
      check.fail({
        message: `${page.path} is not listed in talvy/index.json with markdownUrl matching ${expectedMd}.`,
        location: { file: page.path },
        example,
      });
      continue;
    }
    check.pass();
  }

  if (staticSite.parsedIndex !== null && staticSite.indexJson !== null) {
    for (const record of staticSite.parsedIndex.pages) {
      const mdPath = resolveIndexedMarkdownPath(
        record.markdownUrl,
        staticSite.parsedIndex.basePath,
        staticSite.staticPrefix,
      );
      if (!staticSite.markdownFiles.has(mdPath)) {
        check.fail({
          message: `talvy/index.json references "${record.markdownUrl}", but ${mdPath} does not exist.`,
          location: { file: staticSite.indexJson.path },
          example,
        });
      }
    }
  }

  return check.close();
}

function checkStaticDiscovery(
  staticSite: StaticSiteScan,
  dynamicManifestFile: string | null,
  targetDirHint: string,
): CheckResult {
  const check = openCheck("static-discovery");
  const example = `npx @talvy/cli build --static ${targetDirHint}`;

  if (staticSite.manifestJson !== null) {
    if (staticSite.parsedManifest !== null) {
      check.pass();
    } else {
      check.fail({
        message: `${staticSite.manifestJson.path} does not match the Talvy discovery manifest schema.`,
        location: { file: staticSite.manifestJson.path },
        example,
      });
    }
  } else if (dynamicManifestFile !== null) {
    check.pass();
  } else {
    check.fail({
      message: "Missing /.well-known/talvy.json discovery manifest.",
      example,
    });
  }

  if (staticSite.llmsTxt !== null && staticSite.llmsTxt.text.trim().length > 0) {
    check.pass();
  } else {
    check.fail({
      message: "Missing or empty /llms.txt capability summary.",
      example,
    });
  }

  for (const page of staticSite.pages) {
    const missing: string[] = [];
    if (!page.hasDescribedByLink) {
      missing.push('rel="describedby"');
    }
    if (!page.hasAlternateMarkdownLink) {
      missing.push('rel="alternate" type="text/markdown"');
    }
    if (!page.hasBrowserScript) {
      missing.push("/talvy/browser.js script");
    } else if (staticSite.browserJsPath === null) {
      missing.push("built /talvy/browser.js bundle");
    }

    if (missing.length === 0) {
      check.pass();
    } else {
      check.fail({
        message: `${page.path} is missing <head> discovery links (${missing.join(", ")}).`,
        location: { file: page.path },
        example,
      });
    }
  }

  return check.close();
}

function checkStaticEdge(staticSite: StaticSiteScan, targetDirHint: string): CheckResult {
  const check = openCheck("static-edge");
  if (staticSite.hosting.hasDiscoveryHeaders || staticSite.hosting.hasMarkdownNegotiation) {
    check.pass();
  } else {
    check.fail({
      message:
        "No hosting headers (_headers, vercel.json, netlify.toml) or edge middleware (functions/_middleware.js, middleware.js, netlify/edge-functions/*) advertise discovery or Accept: text/markdown negotiation.",
      example: `npx @talvy/cli build --static ${targetDirHint} --headers cloudflare --edge cloudflare`,
    });
  }
  return check.close();
}

function checkClientActionsSafety(clientActions: ClientActionScan): CheckResult {
  const check = openCheck("client-actions-safety");

  for (const action of clientActions.actions) {
    const label = action.name ?? action.variableName ?? "unnamed client action";
    if (action.name !== null && hasDestructiveActionVerb(action.name)) {
      if (action.readOnly === true) {
        check.fail({
          severity: "critical",
          message: `${label} uses a destructive verb name but is marked readOnly: true.`,
          location: action.location,
          example: "readOnly: false,\ndestructive: true,",
        });
        continue;
      }
      if (action.destructive !== true) {
        check.fail({
          severity: "warning",
          message: `${label} uses a destructive verb name but is not marked destructive: true.`,
          location: action.location,
          example: "readOnly: false,\ndestructive: true,",
        });
        continue;
      }
    }
    check.pass();
  }

  for (const file of clientActions.files) {
    const secrets = clientActions.secretFindings.filter((finding) => finding.file === file);
    if (secrets.length === 0) {
      check.pass();
      continue;
    }
    for (const secret of secrets) {
      check.fail({
        severity: "critical",
        message: `Client action file ${file} contains a ${secret.label}. Never embed credentials in browser code.`,
        location: secret.location,
      });
    }
  }

  return check.close();
}

function checkClientActionsSchema(clientActions: ClientActionScan): CheckResult {
  const check = openCheck("client-actions-schema");

  for (const action of clientActions.actions) {
    const label = action.name ?? action.variableName ?? "unnamed client action";
    if (action.name === null || action.name === "") {
      check.fail({
        message: `${label} is missing a non-empty name.`,
        location: action.location,
        example: CLIENT_ACTION_SCHEMA_EXAMPLE,
      });
      continue;
    }
    if (action.description === null || action.description === "") {
      check.fail({
        message: `${label} is missing a non-empty description.`,
        location: action.location,
        example: CLIENT_ACTION_SCHEMA_EXAMPLE,
      });
      continue;
    }
    if (action.inputSchemaKind === "missing") {
      check.fail({
        message: `${label} is missing a concrete z.object(...) inputSchema.`,
        location: action.location,
        example: CLIENT_ACTION_SCHEMA_EXAMPLE,
      });
      continue;
    }
    if (action.inputSchemaKind === "weak") {
      check.fail({
        message: `${label} uses an unconstrained inputSchema (such as z.any() or z.unknown()). Pass a concrete z.object(...) schema.`,
        location: action.location,
        example: CLIENT_ACTION_SCHEMA_EXAMPLE,
      });
      continue;
    }
    if (action.inputSchemaKind === "unreadable") {
      check.doubt(
        `${label} takes inputSchema from code this scan cannot follow. Check that it uses z.object(...).`,
        action.location,
      );
      continue;
    }
    check.pass();
  }

  return check.close();
}

function checkClientActionsDiscovery(clientActions: ClientActionScan): CheckResult {
  const check = openCheck("client-actions-discovery");

  for (const action of clientActions.actions) {
    const label = action.name ?? action.variableName ?? "unnamed client action";
    if (action.registered) {
      check.pass();
      continue;
    }
    if (clientActions.hasDynamicRegistration) {
      check.doubt(
        `${label} could not be matched to a registration call because actions are registered from a dynamic list.`,
        action.location,
      );
      continue;
    }
    check.fail({
      message: `${label} is defined with defineClientAction but never registered via registerClientAction(s) or registerStaticTalvyBrowser.`,
      location: action.location,
      example: CLIENT_ACTION_REGISTER_EXAMPLE,
    });
  }

  return check.close();
}

export function isStaticAuditActive(project: Pick<ProjectScan, "hasDatabaseSurface" | "staticSite" | "clientActions">): boolean {
  if (project.staticSite.hasStaticArtifacts) {
    return true;
  }
  return !project.hasDatabaseSurface && !project.clientActions.hasClientActions && project.staticSite.pages.length > 0;
}

export function checkProject(project: ProjectScan): readonly CheckResult[] {
  const results: CheckResult[] = [];

  if (project.hasDatabaseSurface) {
    const ownership = ownershipOf(project.tables);
    results.push(
      checkAllowlists(project),
      checkRoutes(project),
      checkScope(project, ownership),
      checkRelations(project),
      checkRowSize(project),
      ...checkDiscovery(project),
    );
  }

  if (isStaticAuditActive(project)) {
    results.push(
      checkStaticExposure(project.staticSite),
      checkStaticMarkdown(project.staticSite, project.clientActions.hasClientActions, project.targetDirHint),
      checkStaticDiscovery(project.staticSite, project.manifestFile, project.targetDirHint),
      checkStaticEdge(project.staticSite, project.targetDirHint),
    );
  }

  if (project.clientActions.hasClientActions) {
    results.push(
      checkClientActionsSafety(project.clientActions),
      checkClientActionsSchema(project.clientActions),
      checkClientActionsDiscovery(project.clientActions),
    );
  }

  return results;
}

export function checkPage(page: AuditedPageInspection): readonly CheckResult[] {
  const fields = openCheck("exposure-page");
  for (const entity of page.manifest?.entities ?? []) {
    const columns = entity.exposedFields.map((name): JudgedColumn => ({ name, sqlName: name, kind: "string" }));
    const risky = listRiskyNames(columns);
    if (risky.length === 0) {
      fields.pass();
      continue;
    }
    fields.fail({
      severity: hasCredential(columns) ? "critical" : "warning",
      message: `${entity.name} offers ${joinNames(risky, 6)} to every agent that reads the manifest.`,
    });
  }

  const size = openCheck("context-page");
  const tokens = toTokens(page.snapshotChars);
  // An agent with typed tools, a static discovery index, or a window.talvy surface does not have to scrape the page.
  const offersTools =
    (page.webMcpTools ?? []).length > 0 ||
    (page.manifest?.mcpEndpoint ?? null) !== null ||
    page.manifest?.transport === "static" ||
    page.manifest?.transport === "client" ||
    (page.manifest?.endpoints?.index ?? null) !== null ||
    page.hasTalvySurface === true;
  const earned = offersTools ? 1 : (PAGE_TOKEN_STEPS.find((step) => tokens <= step.upTo)?.earns ?? 0);
  if (earned === 1) {
    size.pass();
  } else {
    size.fail({
      message: `An agent spends about ${tokens.toLocaleString("en-US")} tokens each time it reads this page.`,
      earned,
    });
  }

  const manifest = openCheck("discovery-page-manifest");
  if (page.manifest !== null) {
    manifest.pass();
  } else {
    manifest.fail({
      message: `${new URL(page.url).origin} does not serve /.well-known/talvy.json.`,
      example: MANIFEST_EXAMPLE,
    });
  }

  const webMcp = openCheck("discovery-page-webmcp");
  if (page.webMcpTools === null) {
    webMcp.doubt("The installed Chromium has no WebMCP, so the tools of the page were not checked. Update Playwright.");
  } else if (page.webMcpTools.length > 0) {
    webMcp.pass();
  } else {
    webMcp.fail({
      message: "The page offers no WebMCP tools to browser agents. They need HTTPS or localhost.",
      example: WEB_MCP_EXAMPLE,
    });
  }

  return [fields.close(), size.close(), manifest.close(), webMcp.close()];
}
