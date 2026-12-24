import type { PageInspection } from "@talvy/benchmark";
import { findOwners, isOwnerColumn, renderScope, type OwnerCondition, type TableOwners } from "../row-scope.js";
import { classifyColumnRisk } from "../security.js";
import type { IntrospectedColumn, IntrospectedTable } from "../types.js";
import { listExposedColumns, type ScannedAllowlist, type ScannedEntity } from "./entities.js";
import type { RouteScan } from "./routes.js";
import { MAX_ROW_TOKENS, PAGE_TOKEN_STEPS, type AuditCheckId } from "./rubric.js";
import type { ScannedScope } from "./scope.js";
import {
  ESTIMATED_ROWS,
  estimateRowChars,
  estimateTokens,
  listRowColumns,
  toTokens,
} from "./tokens.js";
import type { AuditFinding, AuditLocation, AuditSeverity, CheckResult } from "./types.js";

export interface ProjectScan extends RouteScan {
  readonly tables: readonly IntrospectedTable[];
  readonly entities: readonly ScannedEntity[];
  readonly hasStandaloneActions: boolean;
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

/** Counts what passed and what did not. Things that cannot be judged only leave a note. */
function openCheck(id: AuditCheckId) {
  const findings: AuditFinding[] = [];
  let passed = 0;
  let total = 0;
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
    note(message: string, location?: AuditLocation): void {
      report("info", message, location);
    },
    close(): CheckResult {
      return { id, passed, total, findings, ...(example !== undefined ? { example } : {}) };
    },
  };
}

function joinNames(names: readonly string[], limit = 6): string {
  const shown = names.slice(0, limit);
  const hidden = names.length - shown.length;
  if (hidden > 0) {
    return `${shown.join(", ")} and ${hidden} more`;
  }
  const last = shown.pop() ?? "";
  return shown.length === 0 ? last : `${shown.join(", ")} and ${last}`;
}

const namesOf = (columns: readonly IntrospectedColumn[]): readonly string[] =>
  columns.map((column) => column.name);

type JudgedColumn = Parameters<typeof classifyColumnRisk>[0];

const hasCredential = (columns: readonly JudgedColumn[]): boolean =>
  columns.some((column) => classifyColumnRisk(column) === "credential");

/** Names of the columns that agents should not read, credentials first. */
function listRiskyNames(columns: readonly JudgedColumn[]): readonly string[] {
  return (["credential", "sensitive"] as const).flatMap((risk) =>
    columns.filter((column) => classifyColumnRisk(column) === risk).map((column) => column.name),
  );
}

/** An allowlist that Talvy accepts, so it holds the key and is never empty. */
function exposeExample(columns: readonly IntrospectedColumn[]): string {
  const safe = columns
    .filter((column) => classifyColumnRisk(column) === null)
    .sort((a, b) => Number(b.isPrimaryKey) - Number(a.isPrimaryKey));
  const names = safe.length === 0 ? ["id"] : namesOf(safe.slice(0, 6));
  return `expose: [${names.map((name) => `"${name}"`).join(", ")}],`;
}

function tableLocation(table: IntrospectedTable): AuditLocation {
  return { file: table.sourceFile };
}

function checkAllowlists({ entities, tables }: ProjectScan): CheckResult {
  const check = openCheck("exposure-allowlists");

  if (entities.length === 0) {
    for (const table of tables) {
      const risky = listRiskyNames(table.columns);
      if (risky.length > 0) {
        check.fail({
          message: `Raw rows of ${table.exportName} let agents read ${joinNames(risky)}.`,
          location: tableLocation(table),
          example: exposeExample(table.columns),
        });
      } else if (table.hasHiddenColumns !== true) {
        check.pass();
      }
    }
    return check.close();
  }

  for (const allowlist of entities.flatMap((entity) => [entity, ...entity.relations])) {
    const { label, location, expose } = allowlist;
    if (expose.kind === "unreadable") {
      check.note(`${label} takes expose from code this scan cannot follow. Check that list by hand.`, location);
      continue;
    }
    if (allowlist.hasHiddenOptions) {
      check.note(`${label} takes other options from code this scan cannot follow. Check them by hand.`, location);
    }
    if (expose.kind === "computed") {
      check.fail({
        message: `${label} builds expose with code, so a new column reaches agents without a review.`,
        location,
        example: exposeExample(allowlist.table?.columns ?? []),
      });
      continue;
    }

    const columns = listExposedColumns(allowlist);
    const risky = listRiskyNames(columns);
    if (risky.length === 0) {
      check.pass();
      continue;
    }
    check.fail({
      ...(hasCredential(columns)
        ? { severity: "critical", message: `${label} lets agents read ${joinNames(risky)}.` }
        : { message: `${label} exposes data that looks private (${joinNames(risky)}).` }),
      location,
      example: exposeExample(columns),
    });
  }
  return check.close();
}

function checkRoutes({ directReads }: ProjectScan): CheckResult {
  const check = openCheck("exposure-routes");
  for (const { table, location, readsEveryColumn } of directReads) {
    const risky = listRiskyNames(table.columns);
    if (risky.length === 0) {
      continue;
    }
    if (readsEveryColumn) {
      check.fail({
        message: `This query reads every column of ${table.exportName}, with ${joinNames(risky)}.`,
        location,
      });
    } else {
      check.pass();
    }
  }
  return check.close();
}

function ownerColumnsOf(table: IntrospectedTable | null): readonly IntrospectedColumn[] {
  return table?.columns.filter(isOwnerColumn) ?? [];
}

/** The owner columns that a condition reads: by property, in raw SQL, or through the relation that holds them. */
function readOwnerColumns(scope: ScannedScope, table: IntrospectedTable): readonly IntrospectedColumn[] {
  if (scope.kind !== "filters") {
    return [];
  }
  const words = new Set(scope.text.split(/\W+/));
  return ownerColumnsOf(table).filter(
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
  return scope.kind === "filters" ? table !== null && !scope.delegates : scope.kind !== "unreadable";
}

function scopeExample(table: IntrospectedTable, tableOwners: TableOwners): string {
  const condition = renderScope(table.orm, tableOwners.get(table) ?? []);
  return table.orm === "prisma" ? `scope: (ctx) => (${condition}),` : `scope: (ctx, table) => ${condition},`;
}

function describeMissingScope(
  { label, hasReadGuard }: ScannedEntity,
  owners: string,
  relation?: string,
): Pick<Failure, "severity" | "message"> {
  const subject = `${relation ?? label} has no scope`;
  const effect = `reads the rows of all owners (${owners})${relation === undefined ? "" : ` through ${label}`}.`;
  return hasReadGuard
    ? { message: `${subject}. Every caller that authorizeRead lets in ${effect}` }
    : { severity: "critical", message: `${subject}, so every caller ${effect}` };
}

function checkScope({ entities, tables }: ProjectScan): CheckResult {
  const check = openCheck("isolation-scope");
  const tableOwners = findOwners(tables);
  for (const table of tables.filter((item) => item.hasHiddenColumns === true)) {
    check.note(
      `${table.exportName} has columns in code this scan cannot follow. Check them for owners and private data.`,
      tableLocation(table),
    );
  }

  if (entities.length === 0) {
    for (const table of tables) {
      const owners = ownerColumnsOf(table);
      if (owners.length > 0) {
        check.fail({
          message: `${table.exportName} has rows with an owner (${joinNames(namesOf(owners))}). Without a scope, an agent reads the rows of every owner.`,
          location: tableLocation(table),
          example: scopeExample(table, tableOwners),
        });
      }
    }
    return check.close();
  }

  const judge = (
    { label, location, scope, table }: ScannedAllowlist,
    /** The table whose readable rows lead to these. */
    parent: IntrospectedTable | null,
    judgeMissing: (owners: string, failure: Pick<Failure, "location" | "example">) => void,
  ): void => {
    const owners = namesOf(ownerColumnsOf(table));
    if (scope.kind === "denies") {
      const message = `${label} denies every read, because its scope lets no row through.`;
      const hasNoOwner = table !== null && owners.length === 0;
      check.fail({
        location,
        message: hasNoOwner ? `${message} Remove scope if every caller may read these rows.` : message,
        ...(table !== null && owners.length > 0 ? { example: scopeExample(table, tableOwners) } : {}),
      });
      return;
    }
    if (table === null) {
      return;
    }
    if (owners.length === 0) {
      // An order line has no owner of its own. The order that it belongs to has one.
      const leadsToParent = (owner: OwnerCondition): boolean =>
        owner.kind === "parent"
          ? owner.parent === parent
          : table.relations.some((item) => item.localKey === owner.column.name && item.targetTable === parent?.exportName);
      const distantOwners = (tableOwners.get(table) ?? []).filter((owner) => !leadsToParent(owner));
      if (scope.kind === "missing" && distantOwners.length > 0) {
        const paths = distantOwners.map((owner) => (owner.kind === "column" ? owner.column.name : owner.relation.name));
        check.note(
          `${label} has no scope, and its rows seem to belong to someone, through ${joinNames(paths)}. Check that every caller may read them all.`,
          location,
        );
      }
      return;
    }
    const failure = { location, example: scopeExample(table, tableOwners) };
    const cannotFollow = `${label} filters its rows with code this scan cannot follow. Check that it uses ${joinNames(owners)}.`;

    switch (scope.kind) {
      case "adapter":
      case "unreadable":
        check.note(cannotFollow, location);
        return;
      case "missing":
        judgeMissing(joinNames(owners), failure);
        return;
      case "everyRow":
        check.pass();
        check.note(
          `${label} allows every row on purpose, although its rows have an owner (${joinNames(owners)}).`,
          location,
        );
        break;
      case "filters": {
        const read = namesOf(readOwnerColumns(scope, table));
        const missed = owners.filter((name) => !read.includes(name));
        if (read.length > 0) {
          check.pass();
          if (missed.length > 0) {
            check.note(
              `${label} filters by ${joinNames(read)} but not by ${joinNames(missed)}. Check that you want that.`,
              location,
            );
          }
        } else if (scope.delegates) {
          check.note(cannotFollow, location);
        } else {
          check.fail({
            ...failure,
            message: `${label} has a scope that does not use its owner (${joinNames(owners)}), so callers can read the rows of others.`,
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

  for (const entity of entities) {
    judge(entity, null, (owners, failure) => {
      check.fail({ ...failure, ...describeMissingScope(entity, owners) });
    });
    if (entity.scope.kind === "denies") {
      // Nobody reaches the rows of its relations either.
      continue;
    }
    if (entity.table === null) {
      check.note(`No table was found for ${entity.label}, so its row-level scope was not checked.`, entity.location);
    }

    for (const relation of entity.relations) {
      judge(relation, entity.table, (owners, failure) => {
        const parentReads = entity.table === null ? [] : readOwnerColumns(entity.scope, entity.table);
        const sharesOwner = parentReads.some((column) =>
          ownerColumnsOf(relation.table).some((owner) => owner.name === column.name),
        );
        if (sharesOwner) {
          check.pass();
        } else if (!canFollowScope(entity)) {
          check.note(
            `${relation.label} has no scope of its own, and this scan cannot follow the one of ${entity.label}.`,
            relation.location,
          );
        } else if (parentReads.length > 0) {
          check.fail({
            ...failure,
            message: `${relation.label} has no scope of its own. Only the filter of ${entity.label} keeps out other owners (${owners}).`,
          });
        } else {
          check.fail({ ...failure, ...describeMissingScope(entity, owners, relation.label) });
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
    if (columns.length === 0) {
      continue;
    }
    const tokens = toTokens(estimateRowChars(columns));
    if (isCompact || tokens <= MAX_ROW_TOKENS) {
      if (!canBeLonger) {
        check.pass();
      }
    } else if (!canBeShorter) {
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
export const GET = createTalvyWellKnownHandler({ runtime, name: "My app" });`;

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
  } else if (!project.entities.some((entity) => entity.hasHiddenOptions)) {
    actions.fail({
      message: "No entity has actions, so agents can read but not act.",
      example: ACTION_EXAMPLE,
    });
  }

  return [entities.close(), manifest.close(), mcp.close(), actions.close()];
}

export function checkProject(project: ProjectScan): readonly CheckResult[] {
  return [
    checkAllowlists(project),
    checkRoutes(project),
    checkScope(project),
    checkRelations(project),
    checkRowSize(project),
    ...checkDiscovery(project),
  ];
}

export function checkPage(page: PageInspection): readonly CheckResult[] {
  const fields = openCheck("exposure-page");
  for (const entity of page.manifest?.entities ?? []) {
    const columns = entity.exposedFields.map((name) => ({ name, sqlName: name, kind: "string" }) as const);
    const risky = listRiskyNames(columns);
    if (risky.length === 0) {
      fields.pass();
      continue;
    }
    fields.fail({
      severity: hasCredential(columns) ? "critical" : "warning",
      message: `${entity.name} offers ${joinNames(risky)} to every agent that reads the manifest.`,
    });
  }

  const size = openCheck("context-page");
  const tokens = toTokens(page.snapshotChars);
  // An agent with typed tools does not have to read the page.
  const offersTools = (page.webMcpTools ?? []).length > 0 || (page.manifest?.mcpEndpoint ?? null) !== null;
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
    webMcp.note("The installed Chromium has no WebMCP, so the tools of the page were not checked. Update Playwright.");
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
