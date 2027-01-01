import { posix } from "node:path";
import type { DatabaseExport } from "./database.js";
import { findKey, listOwnerTables, renderScope, toScopeName, toVariableName } from "./row-scope.js";
import type {
  DetectedFramework,
  GeneratedFile,
  IntrospectedColumn,
  IntrospectedDialect,
  IntrospectedRelation,
  IntrospectedTable,
  SecurityClassification,
} from "./types.js";

export interface PlanSourceFilesInput {
  readonly framework: DetectedFramework;
  /** The name that MCP clients see. */
  readonly appName: string;
  /** The folder of the source code: `src/`, or nothing for the root. */
  readonly sourceFolder: string;
  /** Whether relative imports have to end in `.js`. */
  readonly importExtensions: boolean;
}

export interface PlanInitFilesInput extends PlanSourceFilesInput {
  readonly database: DatabaseExport;
  /** Where sessions live. Memory needs no tables, and forgets everything on a restart. Defaults to memory. */
  readonly sessionStore?: "database" | "memory";
  /** Tables of one app and one database. */
  readonly tables: readonly IntrospectedTable[];
  readonly classifications: readonly SecurityClassification[];
}

interface Adapter {
  readonly module: string;
  readonly createEntity: string;
  readonly createStore: string;
  /** What the generated code calls the database. */
  readonly client: "db" | "prisma";
  /** The session tables that drizzle-kit finds in the schema. Prisma has its own models for them. */
  readonly sessionTables: readonly string[];
}

const listSessionTables = (prefix: string): readonly string[] =>
  ["Confirmations", "LedgerEntries", "Refs", "Sessions", "UiEvents", "UiState"].map((name) => `${prefix}${name}`);

const ADAPTERS: Readonly<Record<IntrospectedDialect, Adapter>> = {
  sqlite: {
    module: "@talvy/drizzle",
    createEntity: "drizzleEntity",
    createStore: "createDrizzleSessionStore",
    client: "db",
    sessionTables: listSessionTables("talvy"),
  },
  postgresql: {
    module: "@talvy/drizzle/pg",
    createEntity: "createDrizzlePgEntity",
    createStore: "createDrizzlePgSessionStore",
    client: "db",
    sessionTables: listSessionTables("talvyPg"),
  },
  mysql: {
    module: "@talvy/drizzle/mysql",
    createEntity: "createDrizzleMysqlEntity",
    createStore: "createDrizzleMysqlSessionStore",
    client: "db",
    sessionTables: listSessionTables("talvyMysql"),
  },
  prisma: {
    module: "@talvy/prisma",
    createEntity: "createPrismaEntity",
    createStore: "createPrismaSessionStore",
    client: "prisma",
    sessionTables: [],
  },
};

/** A table with what agents may see of it. */
interface ShownTable {
  readonly table: IntrospectedTable;
  readonly review: SecurityClassification;
  readonly columns: readonly IntrospectedColumn[];
}

interface ShownRelation {
  readonly relation: IntrospectedRelation;
  readonly target: ShownTable;
}

function toEntityName(table: IntrospectedTable): string {
  return toVariableName(table).replace(/^[^A-Za-z]+|\W/g, "");
}

const quote = (value: string): string => JSON.stringify(value);

/** A line break in a name would end the comment, and what follows it would be code. */
const toCommentText = (value: string): string => value.replace(/[\p{Cc}\p{Cf}\u2028\u2029]/gu, " ");

const renderKey = (name: string): string => (/^[A-Za-z_$][\w$]*$/.test(name) ? name : quote(name));

const renderList = (values: readonly string[]): string => `[${values.map(quote).join(", ")}]`;

/** Names that every query uses for something else. */
const RESERVED_PARAMETERS: ReadonlySet<string> = new Set(["orderBy", "limit", "offset", "aggregate"]);

type FilterName = "eq" | "contains" | "gte" | "lte";

function listFilters(column: IntrospectedColumn, isKey: boolean): readonly FilterName[] {
  const isReference = isKey || column.references !== undefined;
  const listOperators = (): readonly FilterName[] => {
    switch (column.kind) {
      case "string":
        return column.values === undefined && !isReference ? ["eq", "contains"] : ["eq"];
      case "integer":
      case "number":
      case "bigint":
      case "decimal":
        return isReference ? ["eq"] : ["eq", "gte", "lte"];
      case "uuid":
      case "boolean":
        return ["eq"];
      case "timestamp":
      case "label":
      case "opaque":
        return [];
      default: {
        const _exhaustive: never = column.kind;
        return _exhaustive;
      }
    }
  };
  return listOperators().filter((operator) => operator !== "eq" || !RESERVED_PARAMETERS.has(column.name));
}

function renderZodType(column: IntrospectedColumn): string {
  const renderType = (): string => {
    switch (column.kind) {
      case "string":
        return column.values === undefined ? "z.string()" : `z.enum(${renderList(column.values)})`;
      case "label":
      case "opaque":
        return "z.string()";
      case "uuid":
        return "z.guid()";
      case "integer":
        return "z.number().int()";
      case "number":
        return "z.number()";
      case "bigint":
        return "z.coerce.number().int()";
      case "decimal":
        return "z.coerce.number()";
      case "boolean":
        return "z.boolean()";
      case "timestamp":
        return "isoDate";
      default: {
        const _exhaustive: never = column.kind;
        return _exhaustive;
      }
    }
  };
  return column.nullable ? `${renderType()}.nullable()` : renderType();
}

interface ImportLine {
  readonly module: string;
  readonly names?: readonly string[];
  readonly defaultName?: string;
}

function renderImports(imports: readonly ImportLine[]): string {
  const modules = [...new Set(imports.map((item) => item.module))];
  return modules
    .map((module) => {
      const lines = imports.filter((item) => item.module === module);
      const names = [...new Set(lines.flatMap((item) => item.names ?? []))].sort();
      const parts = [
        ...lines.flatMap((item) => item.defaultName ?? []),
        ...(names.length === 0 ? [] : [`{ ${names.join(", ")} }`]),
      ];
      const isTypeOnly = names.length > 0 && names.every((name) => name.startsWith("type "));
      return parts.length === 0
        ? ""
        : isTypeOnly
          ? `import type { ${names.map((name) => name.slice("type ".length)).join(", ")} } from ${quote(module)};\n`
          : `import ${parts.join(", ")} from ${quote(module)};\n`;
    })
    .join("");
}

function createImportPath(importExtensions: boolean): (from: string, to: string) => string {
  return (from, to) => {
    const path = posix.relative(posix.dirname(from), to);
    const target = importExtensions
      ? path.replace(/\.([cm]?)tsx?$/, ".$1js")
      : path.replace(/\.[cm]?[jt]sx?$/, "").replace(/(^|\/)index$/, "");
    return target.startsWith(".") ? target : `./${target}`;
  };
}

function importDatabase({ name }: DatabaseExport, module: string, client: string): ImportLine {
  return name === null
    ? { module, defaultName: client }
    : { module, names: [name === client ? name : `${name} as ${client}`] };
}

function listShownRelations(
  { table, review }: ShownTable,
  shown: ReadonlyMap<string, ShownTable>,
): readonly ShownRelation[] {
  // Every row that callers can read has the same owner, which is the caller.
  const ownerKeys = review.owners.flatMap((owner) => (owner.kind === "column" ? [owner.column.name] : []));
  return table.relations.flatMap((relation) => {
    const target = shown.get(relation.targetTable);
    const leadsToCaller = relation.cardinality === "one" && ownerKeys.includes(relation.localKey);
    return relation.isUnsupported === true || leadsToCaller || target === undefined ? [] : [{ relation, target }];
  });
}

function renderScopeFunction({ table, review }: ShownTable): string {
  if (review.owners.length === 0) {
    const deny = table.orm === "prisma" ? "({ OR: [] })" : "sql`1 = 0`";
    return `// No owner found. Replace this condition with the access policy for ${toVariableName(table)}.\nconst ${toScopeName(table)} = () => ${deny};\n`;
  }
  const parameters = table.orm === "prisma" ? "ctx: TalvyContext" : `ctx: TalvyContext, table: typeof ${table.exportName}`;
  const body = renderScope(table.orm, review.owners);
  return `const ${toScopeName(table)} = (${parameters}) =>\n  ${table.orm === "prisma" ? `(${body})` : body};\n`;
}

function renderRow({ table, columns }: ShownTable): string {
  const fields = columns.map((column) => `  ${renderKey(column.name)}: ${renderZodType(column)},\n`);
  return `const ${toVariableName(table)}Row = z.object({\n${fields.join("")}});\n`;
}

function renderRelation({ relation, target }: ShownRelation): string {
  const { table, review } = target;
  const isMany = relation.cardinality === "many";
  const lines = [
    table.orm === "prisma" ? `model: ${quote(toVariableName(table))},` : `table: ${table.exportName},`,
    `localKey: ${quote(relation.localKey)},`,
    `targetKey: ${quote(relation.targetKey)},`,
    ...(isMany ? ['cardinality: "many",', "lazy: true,", "maxItemsPerParent: 10,"] : []),
    `expose: ${renderList(review.exposed)},`,
    `scope: ${toScopeName(table)},`,
  ];
  return `    ${renderKey(relation.name)}: {\n${lines.map((line) => `      ${line}\n`).join("")}    },\n`;
}

function renderEntity(shownTable: ShownTable, relations: readonly ShownRelation[], adapter: Adapter): string {
  const { table, review, columns } = shownTable;
  const variable = toVariableName(table);
  const key = findKey(table);

  const filters = [
    ...columns.map((column) => [column.name, listFilters(column, column === key)] as const),
    // Relations that load with their row can be searched too, such as products by the name of their category.
    ...relations
      .filter(({ relation }) => relation.cardinality === "one")
      .flatMap(({ relation, target }) =>
        target.columns
          .filter((column) => column.kind === "string" && column.values === undefined)
          .map((column) => [`${relation.name}.${column.name}`, ["contains"]] as const),
      ),
  ].filter(([, operators]) => operators.length > 0);
  const relationFields = relations.map(({ relation, target }) => {
    const row = `${toVariableName(target.table)}Row`;
    return `    ${renderKey(relation.name)}: ${relation.cardinality === "many" ? `z.array(${row})` : `${row}.nullable()`},\n`;
  });
  const leftOut = review.excluded.filter(({ reason }) => !reason.startsWith("owner")).map(({ column }) => column);
  const isCaseSensitive =
    (table.prismaProvider === "postgresql" ||
      table.prismaProvider === "postgres" ||
      table.prismaProvider === "cockroachdb") &&
    filters.some(([, names]) => names.includes("contains"));

  return [
    ...(leftOut.length > 0 ? [`// Left out: ${leftOut.map(toCommentText).join(", ")}.`] : []),
    `export const ${variable}Entity = ${adapter.createEntity}({`,
    `  name: ${quote(toEntityName(table))},`,
    `  ${adapter.client},`,
    table.orm === "prisma" ? `  model: ${quote(variable)},` : `  table: ${table.exportName},`,
    relationFields.length === 0
      ? `  schema: ${variable}Row,`
      : `  schema: ${variable}Row.extend({\n${relationFields.join("")}  }),`,
    ...(key === null || key.name === "id" ? [] : [`  key: ${quote(key.name)},`]),
    `  expose: ${renderList(review.exposed)},`,
    `  scope: ${toScopeName(table)},`,
    `  filters: {\n${filters.map(([path, names]) => `    ${renderKey(path)}: ${renderList(names)},\n`).join("")}  },`,
    ...(isCaseSensitive ? ['  containsMode: "insensitive",'] : []),
    ...(relations.length === 0 ? [] : [`  relations: {\n${relations.map(renderRelation).join("")}  },`]),
    "});\n",
  ].join("\n");
}

const ISO_DATE = `// Dates arrive as objects, and entities can only hold text, numbers and booleans.
const isoDate = z.preprocess((value) => (value instanceof Date ? value.toISOString() : value), z.string());
`;

interface RenderContext {
  readonly input: PlanInitFilesInput;
  readonly adapter: Adapter;
  readonly entities: readonly ShownTable[];
  readonly importPath: (from: string, to: string) => string;
}

function renderEntitiesFile(path: string, { input, adapter, entities, importPath }: RenderContext): string {
  const reviewed = new Map(
    input.tables.flatMap((table) => {
      const review = input.classifications.find((item) => item.table === table.exportName);
      const columns = table.columns.filter((column) => review?.exposed.includes(column.name) === true);
      return review === undefined ? [] : [[table.exportName, { table, review, columns }] as const];
    }),
  );
  const shown = new Map([...reviewed].filter(([, { columns }]) => columns.length > 0));
  const parts = entities.map((entity) => ({ entity, relations: listShownRelations(entity, shown) }));
  const rows = [...shown.values()].filter((item) =>
    parts.some(({ entity, relations }) => entity.table === item.table || relations.some(({ target }) => target === item)),
  );
  const owners = new Map([...reviewed.values()].map(({ table, review }) => [table, review.owners] as const));
  const tables = new Set(rows.flatMap(({ table }) => [table, ...listOwnerTables(table, owners)]));
  const scopes = [...reviewed.values()].filter(({ table }) => tables.has(table));
  const scopeCode = scopes.map(renderScopeFunction);
  const isDrizzle = adapter.client === "db";

  return [
    renderImports([
      ...(scopes.some(({ review }) => review.owners.length > 0) ? [{ module: "@talvy/core", names: ["type TalvyContext"] }] : []),
      { module: adapter.module, names: [adapter.createEntity] },
      {
        module: "drizzle-orm",
        names: isDrizzle ? [
          ...[...scopeCode.join("").matchAll(/\b(and|eq|inArray)\(/g)].flatMap((match) => match[1] ?? []),
          ...(scopes.some(({ review }) => review.owners.length === 0) ? ["sql"] : []),
        ] : [],
      },
      { module: "zod", names: ["z"] },
      importDatabase(input.database, importPath(path, input.database.file), adapter.client),
      ...(isDrizzle
        ? [...tables].map((table) => ({ module: importPath(path, table.sourceFile), names: [table.exportName] }))
        : []),
    ]),
    ...(rows.some(({ columns }) => columns.some((column) => column.kind === "timestamp")) ? [ISO_DATE] : []),
    ...(scopes.length === 0 ? [] : [`// Who can read which rows. Relations use these too.\n${scopeCode.join("\n")}`]),
    ...rows.map(renderRow),
    ...parts.map(({ entity, relations }) => renderEntity(entity, relations, adapter)),
  ].join("\n");
}

/** The session store of the generated runtime. */
interface StoreCode {
  readonly imports: readonly ImportLine[];
  /** Code that comes before the runtime. */
  readonly setup: string;
  /** The `store` option of the runtime. */
  readonly option: string;
}

const MEMORY_STORE: StoreCode = {
  imports: [{ module: "@talvy/core", names: ["createMemorySessionStore", "type SessionStore"] }],
  // Next.js builds a page and a route into separate modules, and the page approves what the route left in the store.
  setup: `// Sessions live in the memory of this process. A restart forgets them, and other servers don't see them.
// globalThis keeps one store when the framework loads this file more than once.
const shared = globalThis as typeof globalThis & { talvySessionStore?: SessionStore };
const store = (shared.talvySessionStore ??= createMemorySessionStore());
`,
  option: "store",
};

function renderRuntimeFile(entityVariables: readonly string[], entitiesModule: string, store: StoreCode): string {
  return `${renderImports([
    { module: "@talvy/core", names: ["createTalvyRuntime"] },
    ...store.imports,
    { module: entitiesModule, names: entityVariables },
  ])}
${store.setup === "" ? "" : `${store.setup}\n`}export const talvyRuntime = createTalvyRuntime({
  entities: [
${entityVariables.map((name) => `    ${name},\n`).join("")}  ],
  ${store.option},
});
`;
}

function renderSessionTablesFile({ adapter }: RenderContext): string {
  return `// The tables of Talvy's sessions, refs and pending approvals. drizzle-kit creates them from here.
export {
${adapter.sessionTables.map((name) => `  ${name},\n`).join("")}} from ${quote(adapter.module)};
`;
}

const CONTEXT_FILE = `import type { TalvyContext } from "@talvy/core";

type GetTalvyContext = (req: { headers: Headers }) => Promise<TalvyContext | null>;

// TODO: Return who is signed in. Until then, every request gets a 401.
// Read it from your own session on the server, never from the body of the request:
//
//   export const getTalvyContext: GetTalvyContext = async (req) => {
//     const session = await getSession(req.headers);
//     if (session === null) return null;
//     return { tenantId: session.orgId, userId: session.userId, sessionId: session.id, roles: [session.role] };
//   };
//
// An app without tenants can use the same tenantId for everyone.
export const getTalvyContext: GetTalvyContext = async () => null;
`;

interface RouteImports {
  readonly context: string;
  readonly mcpContext: string;
  readonly runtime: string;
}

function renderApiRoute({ context, runtime }: RouteImports): string {
  return `import { createTalvyHandler } from "@talvy/next";
import { getTalvyContext } from ${quote(context)};
import { talvyRuntime } from ${quote(runtime)};

export const { GET, POST } = createTalvyHandler({
  runtime: talvyRuntime,
  getContext: getTalvyContext,
  approvalUrl: (id) => "/approvals/" + encodeURIComponent(id),
  // The rows that a card shows after an action ran.
  afterActionCard: async (ctx, entity) => {
    const { card } = await talvyRuntime.query(ctx, entity, {}, { actor: "human", recordUiEvent: false });
    return card;
  },
});
`;
}

function renderWellKnownRoute({ context, runtime, mcpContext }: RouteImports, appName: string): string {
  return `import { createTalvyWellKnownHandler } from "@talvy/next";
import { getMcpContext } from ${quote(mcpContext)};
import { getTalvyContext } from ${quote(context)};
import { talvyRuntime } from ${quote(runtime)};

export const GET = createTalvyWellKnownHandler({
  runtime: talvyRuntime,
  getContext: (req) => req.headers.has("authorization") ? getMcpContext(req) : getTalvyContext(req),
  name: ${quote(appName)},
  endpoints: { rpc: "/api/talvy", mcp: "/api/mcp" },
});
`;
}

function renderMcpRoute({ mcpContext, runtime }: RouteImports, appName: string): string {
  return `import { createTalvyMcpHttpHandler } from "@talvy/mcp";
import { getMcpContext } from ${quote(mcpContext)};
import { talvyRuntime } from ${quote(runtime)};

const handler = createTalvyMcpHttpHandler({
  name: ${quote(appName)},
  version: "1.0.0",
  runtime: talvyRuntime,
  getContext: getMcpContext,
  // The page where a person approves what an agent asked for. Set APP_URL when you deploy.
  approvalUrl: (id) => \`\${process.env["APP_URL"] ?? "http://localhost:3000"}/approvals/\${encodeURIComponent(id)}\`,
});

// Clients may also GET a stream of messages from the server. Talvy has none to send, so Next.js answers 405.
export { handler as POST };
`;
}

const TOKEN_CONTEXT_FILE = `import type { TalvyContext } from "@talvy/core";
import { createBearerContext } from "@talvy/mcp";

// Verify audience, expiry and revocation. Resolve the real session of the approving user.
// Never derive identity from cookies, unverified claims or a fixed session ID.
export const getMcpContext = createBearerContext(async (_token): Promise<TalvyContext | null> => {
  return null;
});
`;

const BROWSER = `"use client";

import { useEffect } from "react";
import { registerTalvyAgentSurface, registerTalvyWebMcp } from "@talvy/client";

export function TalvyBrowser({ webMcp = true, browser = true } = {}) {
  useEffect(() => {
    if (new URLSearchParams(location.search).getAll("talvy_ui").includes("human")) return;
    const controller = new AbortController();
    const { signal } = controller;
    if (webMcp) void registerTalvyWebMcp({ mode: "compact", signal }).catch(() => undefined);
    if (browser) void registerTalvyAgentSurface({
      mode: "api-only", skipWhenWebMcpSupported: false, signal,
    }).catch(() => undefined);
    return () => controller.abort();
  }, [webMcp, browser]);
  return null;
}
`;

function renderServerRoutes(
  framework: "hono" | "express",
  { context, mcpContext, runtime }: RouteImports,
  approvals: string,
  appName: string,
): string {
  const hono = framework === "hono";
  const imports = hono ? 'import { Hono } from "hono";' : `import { getRequestListener } from "@hono/node-server";
import { Router } from "express";`;
  const routes = hono ? `export const talvyRoutes = new Hono();
talvyRoutes.all("/api/talvy/*", (c) => pages(c.req.raw));
talvyRoutes.all("/api/mcp", (c) => mcp(c.req.raw));
talvyRoutes.get("/.well-known/talvy.json", (c) => manifest(c.req.raw));
talvyRoutes.get("/llms.txt", (c) => discovery(c.req.raw));
talvyRoutes.get("/.well-known/mcp/server-card.json", (c) => discovery(c.req.raw));
talvyRoutes.route("/approvals", approvals);` : `export const talvyRoutes = Router();
talvyRoutes.use("/api/talvy", getRequestListener(pages));
talvyRoutes.all("/api/mcp", getRequestListener(mcp));
talvyRoutes.get("/.well-known/talvy.json", getRequestListener(manifest));
talvyRoutes.get("/llms.txt", getRequestListener(discovery));
talvyRoutes.get("/.well-known/mcp/server-card.json", getRequestListener(discovery));
talvyRoutes.use("/approvals", getRequestListener(approvals.fetch));`;
  return `${imports}
import { createDiscoveryHandler, createTalvyFetchHandler, createTalvyWellKnownFetchHandler } from "@talvy/core/http";
import { createTalvyMcpHttpHandler } from "@talvy/mcp";
import { approvals } from ${quote(approvals)};
import { getTalvyContext } from ${quote(context)};
import { getMcpContext } from ${quote(mcpContext)};
import { talvyRuntime } from ${quote(runtime)};

const discover = createDiscoveryHandler(talvyRuntime, {
  name: ${quote(appName)},
  authSchemes: ["bearer"],
  getContext: (req) => req.headers.has("authorization") ? getMcpContext(req) : getTalvyContext(req),
});

async function discovery(request: Request) {
  return (await discover(request)) ?? new Response(null, { status: 404 });
}

const pages = createTalvyFetchHandler({
  runtime: talvyRuntime,
  getContext: getTalvyContext,
  approvalUrl: (id) => "/approvals/" + encodeURIComponent(id),
  afterActionCard: async (ctx, entity) =>
    (await talvyRuntime.query(ctx, entity, {}, { actor: "human", recordUiEvent: false })).card,
});

const agents = createTalvyMcpHttpHandler({
  name: ${quote(appName)},
  version: "1.0.0",
  runtime: talvyRuntime,
  getContext: getMcpContext,
  approvalUrl: (id) => \`\${process.env["APP_URL"] ?? "http://localhost:3000"}/approvals/\${encodeURIComponent(id)}\`,
});

// A GET would open a stream that never sends a message.
function mcp(req: Request) {
  return req.method === "POST" ? agents(req) : new Response(null, { status: 405 });
}

const manifest = createTalvyWellKnownFetchHandler({
  runtime: talvyRuntime,
  getContext: (req) => req.headers.has("authorization") ? getMcpContext(req) : getTalvyContext(req),
  name: ${quote(appName)},
  endpoints: { rpc: "/api/talvy", mcp: "/api/mcp" },
});

${routes}
`;
}

function renderApprovals({ context, runtime }: RouteImports): string {
  return `import { isTalvyError } from "@talvy/core";
import { validateOrigin } from "@talvy/core/http";
import { Hono } from "hono";
import { html } from "hono/html";
import { getTalvyContext } from ${quote(context)};
import { talvyRuntime } from ${quote(runtime)};

export const approvals = new Hono();

approvals.use("*", async (c, next) => {
  await next();
  c.header("content-security-policy", "frame-ancestors 'none'");
  c.header("x-frame-options", "DENY");
  c.header("cache-control", "no-store");
  c.header("x-content-type-options", "nosniff");
});

approvals.get("/:id", async (c) => {
  const ctx = await getTalvyContext(c.req.raw);
  if (ctx === null) return c.notFound();
  const id = c.req.param("id");
  const request = await talvyRuntime.store.getConfirmation(ctx, id);
  if (request === null) return c.notFound();
  const report = await talvyRuntime.checkApproval(ctx, id);
  if (report.status !== "waiting") return c.text(report.note);
  return c.html(html\`<meta name="referrer" content="same-origin">
    <form method="post"><p>\${request.summary}</p>
      <button name="decision" value="approve">Approve</button>
      <button name="decision" value="refuse">Refuse</button></form>\`);
});

approvals.post("/:id", async (c) => {
  const ctx = await getTalvyContext(c.req.raw);
  if (ctx === null) return c.notFound();
  const allowedOrigins = process.env["APP_URL"] ? [process.env["APP_URL"]] : undefined;
  if (!validateOrigin(c.req.raw, allowedOrigins, { requireOrigin: true })) {
    return c.text("This request needs a matching origin.", 403);
  }
  const id = c.req.param("id");
  const { decision } = await c.req.parseBody();
  if (decision === "refuse") {
    const { note } = await talvyRuntime.cancelConfirmation(ctx, id);
    return c.text(note);
  }
  if (decision !== "approve") return c.text("Choose Approve or Refuse.", 400);
  try {
    const result = await talvyRuntime.confirmAction(ctx, id);
    switch (result.status) {
      case "executed":
        return c.text("Approved and done.");
      case "outcome_unknown":
        return c.text("Check the record before trying again. The outcome is unknown.");
      case "guard_rejected":
        if ((await talvyRuntime.checkApproval(ctx, id)).status === "waiting") {
          await talvyRuntime.cancelConfirmation(ctx, id);
        }
        return c.text(\`Not done. \${result.reason}\`);
      default:
        return c.text("Not done.");
    }
  } catch (error) {
    if (!isTalvyError(error)) throw error;
    if ("committed" in error && error.committed === true) return c.text(error.message, 500);
    const { status, note } = await talvyRuntime.checkApproval(ctx, id);
    if (status === "waiting") {
      await talvyRuntime.cancelConfirmation(ctx, id);
    }
    return c.text(status === "waiting" ? \`Not done. \${error.message}\` : note, 409);
  }
});
`;
}

function renderApprovalPage({ context, runtime }: RouteImports): string {
  return `import { isTalvyError, type ApprovalReport, type TalvyContext } from "@talvy/core";
import { headers } from "next/headers";
import { notFound, redirect } from "next/navigation";
import { Suspense } from "react";
import { getTalvyContext } from ${quote(context)};
import { talvyRuntime } from ${quote(runtime)};

// Under "no-referrer", which some sites send with every page, browsers hide where a form comes from and Next.js refuses it.
export const metadata = { referrer: "same-origin" } as const;

// Why an approval didn't go through. Only a code travels in the URL, so nobody can craft a link with their own text.
const PROBLEMS: ReadonlyMap<string, string> = new Map([
  ["CONFIRMATION_INVALID", "Not done. The record changed after this was requested. Ask your assistant to try again."],
  ["FORBIDDEN", "Not done. You don't have permission to approve this."],
  ["NOT_FOUND", "Not done. The record is gone, or you can no longer see it."],
  ["GUARD", "Not done. The record is not in a state that allows it."],
]);

/** Anybody can write the code in the URL, so it only adds a reason while the server says that nothing ran. */
function describeState({ status, note }: ApprovalReport, result: string | undefined): string | null {
  if (status !== "waiting") return note;
  return result === undefined ? null : (PROBLEMS.get(result) ?? "Not done. Try again.");
}

/** The person who is signed in on this site, in the session where agents leave their requests. */
async function getApprover(): Promise<TalvyContext | null> {
  return getTalvyContext({ headers: await headers() });
}

interface ApprovalProps {
  params: Promise<{ id: string }>;
  searchParams: Promise<{ result?: string }>;
}

async function Approval({ params, searchParams }: ApprovalProps) {
  const { id } = await params;
  const { result } = await searchParams;
  const approver = await getApprover();
  const request = approver === null ? null : await talvyRuntime.store.getConfirmation(approver, id);
  if (approver === null || request === null) notFound();
  const report = await talvyRuntime.checkApproval(approver, id);

  async function approve() {
    "use server";
    const caller = await getApprover();
    if (caller === null) notFound();
    let outcome = "done";
    try {
      const { status } = await talvyRuntime.confirmAction(caller, id);
      if (status === "guard_rejected") outcome = "GUARD";
      if (status === "outcome_unknown") outcome = "UNKNOWN";
    } catch (error) {
      if (!isTalvyError(error)) throw error;
      outcome = error.code;
    }
    if (outcome !== "done" && (await talvyRuntime.checkApproval(caller, id)).status === "waiting") {
      await talvyRuntime.cancelConfirmation(caller, id);
    }
    redirect(\`/approvals/\${encodeURIComponent(id)}?result=\${outcome}\`);
  }

  async function refuse() {
    "use server";
    const caller = await getApprover();
    if (caller === null) notFound();
    await talvyRuntime.cancelConfirmation(caller, id);
    redirect(\`/approvals/\${encodeURIComponent(id)}?result=refused\`);
  }

  const message = describeState(report, result);
  return (
    <form action={approve} style={{ maxWidth: 480, margin: "64px auto", padding: 16 }}>
      <p style={{ marginBottom: 16 }}>{request.summary}</p>
      {message !== null && <p role="status">{message}</p>}
      {report.status === "waiting" && (
        <>
          <button style={{ border: "1px solid", borderRadius: 6, padding: "4px 12px" }}>Approve</button>
          <button formAction={refuse} style={{ marginLeft: 12, padding: "4px 12px" }}>Refuse</button>
        </>
      )}
    </form>
  );
}

/** Where a person approves what an agent asked for over MCP. Agents have no tool for it. */
export default function ApprovalPage(props: ApprovalProps) {
  return (
    <Suspense>
      <Approval {...props} />
    </Suspense>
  );
}
`;
}

function renderReactCard(entity: string): string {
  return `"use client";

import type { TalvyQueryResponse } from "@talvy/client";
import { TalvyCard, TalvyProvider, defineEntityView, useTalvy, type EntityViewProps } from "@talvy/react";
import { useEffect, useState } from "react";

function toText(value: unknown): string {
  if (value === null || value === undefined) return "";
  return typeof value === "object" ? Object.values(value).map(toText).join(", ") : String(value);
}

function StarterCardView({ card, busy, error }: EntityViewProps) {
  const columns = Object.keys(card.rows[0] ?? {}).filter((name) => name !== "_actions");
  const pending = card.pendingConfirmation;

  return (
    <section aria-busy={busy} style={{ border: "1px solid #e2e8f0", borderRadius: 8, padding: 16 }}>
      <strong>{card.entity}</strong> {card.count} of {card.totalCount}
      {error !== null && <p role="alert">{error}</p>}
      {pending !== undefined && (
        <a href={"/approvals/" + encodeURIComponent(pending.confirmationId)}>Review: {pending.summary}</a>
      )}
      <table style={{ width: "100%", textAlign: "left" }}>
        <thead>
          <tr>
            {columns.map((column) => (
              <th key={column}>{column}</th>
            ))}
          </tr>
        </thead>
        <tbody>
          {card.rows.map((row, index) => (
            <tr key={card.ids[index] ?? index}>
              {columns.map((column) => (
                <td key={column}>{toText(row[column])}</td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </section>
  );
}

export const starterCardView = defineEntityView(${quote(entity)}, StarterCardView);

const views = [starterCardView];

function StarterRows() {
  const { queryEntity } = useTalvy();
  const [response, setResponse] = useState<TalvyQueryResponse>();
  const [error, setError] = useState<string>();

  useEffect(() => {
    queryEntity(${quote(entity)}).then(setResponse, (reason: unknown) => {
      setError(reason instanceof Error ? reason.message : String(reason));
    });
  }, [queryEntity]);

  if (error !== undefined) return <p role="alert">{error}</p>;
  return response === undefined ? <p>Loading</p> : <TalvyCard card={response.card} />;
}

/** The first ${entity} that the signed-in person can read. */
export function StarterCard() {
  return (
    <TalvyProvider views={views}>
      <StarterRows />
    </TalvyProvider>
  );
}
`;
}

function renderElementViews(entities: readonly string[]): string {
  return `import { defineTalvyCardElement, registerTalvyView, type TalvyCardViewProps } from "@talvy/client";

function toText(value: unknown): string {
  if (value === null || value === undefined) return "";
  return typeof value === "object" ? Object.values(value).map(toText).join(", ") : String(value);
}

function renderStarterCard(
  container: HTMLElement | ShadowRoot,
  { card, error }: TalvyCardViewProps,
): void {
  const title = document.createElement("strong");
  title.textContent = \`\${card.entity} \${card.count} of \${card.totalCount}\`;

  const list = document.createElement("ul");
  for (const { _actions, ...row } of card.rows) {
    const item = document.createElement("li");
    item.textContent = toText(row);
    list.append(item);
  }
  container.replaceChildren(title, list);

  if (error !== null) {
    const message = document.createElement("p");
    message.textContent = error;
    container.append(message);
  }

  const pending = card.pendingConfirmation;
  if (pending !== undefined) {
    const link = document.createElement("a");
    link.href = "/approvals/" + encodeURIComponent(pending.confirmationId);
    link.textContent = pending.summary;
    container.append(link);
  }
}

/** Call this once in the browser, then use <talvy-card entity=${quote(entities[0] ?? "")}></talvy-card>. */
export function registerTalvyViews(): void {
  defineTalvyCardElement();
${entities.map((entity) => `  registerTalvyView(${quote(entity)}, renderStarterCard);\n`).join("")}}
`;
}

const STARTER_ENTITY = "tasks";

const STARTER_ENTITIES_FILE = `import { createSourceEntity, type TalvyContext } from "@talvy/core";
import { z } from "zod";

interface Task {
  id: string;
  title: string;
  status: "open" | "done";
}

// TODO: Call your own API or service here, and return only the rows of this tenant.
async function fetchTasks(tenantId: string): Promise<Task[]> {
  return [
    { id: "1", title: \`Replace these sample rows of \${tenantId}\`, status: "open" },
    { id: "2", title: "Return who is signed in from context.ts", status: "open" },
    { id: "3", title: "Run talvy init", status: "done" },
  ];
}

export const ${STARTER_ENTITY}Entity = createSourceEntity({
  name: "${STARTER_ENTITY}",
  schema: z.object({
    id: z.string(),
    title: z.string(),
    status: z.enum(["open", "done"]),
  }),
  // Agents only see these fields. Leave out what they should never read.
  expose: ["id", "title", "status"],
  filters: {
    title: ["eq", "contains"],
    status: ["eq"],
  },
  // Whose rows a caller can read. It can ask another service, and undefined denies the read.
  scope: (ctx: TalvyContext) => ({ tenantId: ctx.tenantId }),
  source: {
    // Returns every row in scope, and Talvy filters, sorts and pages them. For a long list, pass "query" and "byIds"
    // instead, which leave that to your service.
    list: ({ scope }) => fetchTasks(scope.tenantId),
  },
});
`;

interface AppFilesInput extends PlanSourceFilesInput {
  readonly runtimePath: string;
  readonly importPath: (from: string, to: string) => string;
  readonly entities: readonly string[];
  /** The entity of the starter card. */
  readonly mainEntity: string;
}

/** The files around the runtime, which depend on the framework and not on where the rows come from. */
function planAppFiles(input: AppFilesInput): readonly GeneratedFile[] {
  const { framework, sourceFolder, runtimePath, importPath, entities, mainEntity } = input;
  const cardFile = {
    relativePath: `${sourceFolder}components/talvy/StarterCard.tsx`,
    content: renderReactCard(mainEntity),
  };

  const contextPath = `${sourceFolder}talvy/context.ts`;
  const mcpContextPath = `${sourceFolder}talvy/mcp-context.ts`;
  const importsOf = (path: string): RouteImports => ({
    context: importPath(path, contextPath),
    mcpContext: importPath(path, mcpContextPath),
    runtime: importPath(path, runtimePath),
  });

  const discoveryPath = `${sourceFolder}talvy/discovery.ts`;
  const discovery = {
    relativePath: discoveryPath,
    content: `import { createDiscoveryHandler } from "@talvy/core/http";
import { talvyRuntime } from ${quote(importsOf(discoveryPath).runtime)};
import { getTalvyContext } from ${quote(importsOf(discoveryPath).context)};
import { getMcpContext } from ${quote(importsOf(discoveryPath).mcpContext)};

const discover = createDiscoveryHandler(talvyRuntime, {
  name: ${quote(input.appName)},
  authSchemes: ["bearer"],
  getContext: (req) => req.headers.has("authorization") ? getMcpContext(req) : getTalvyContext(req),
});

export async function GET(request: Request) {
  return (await discover(request)) ?? new Response(null, { status: 404 });
}
`,
  };
  const views = { relativePath: `${sourceFolder}talvy/register-views.ts`, content: renderElementViews(entities) };

  switch (framework) {
    case "hono":
    case "express": {
      const routes = `${sourceFolder}talvy/routes.ts`;
      const approvals = `${sourceFolder}talvy/approvals.ts`;
      return [
        views,
        { relativePath: contextPath, content: CONTEXT_FILE },
        { relativePath: mcpContextPath, content: TOKEN_CONTEXT_FILE },
        { relativePath: approvals, content: renderApprovals(importsOf(approvals)) },
        { relativePath: routes, content: renderServerRoutes(framework, importsOf(routes), importPath(routes, approvals), input.appName) },
      ];
    }
    case "nextjs": {
      const apiPath = `${sourceFolder}app/api/talvy/[...talvy]/route.ts`;
      const wellKnownPath = `${sourceFolder}app/.well-known/talvy.json/route.ts`;
      const mcpPath = `${sourceFolder}app/api/mcp/route.ts`;
      const approvalPath = `${sourceFolder}app/approvals/[id]/page.tsx`;
      return [
        { relativePath: contextPath, content: CONTEXT_FILE },
        { relativePath: mcpContextPath, content: TOKEN_CONTEXT_FILE },
        discovery,
        { relativePath: `${sourceFolder}talvy/browser.tsx`, content: BROWSER },
        ...["llms.txt", ".well-known/mcp/server-card.json"].map((route) => {
          const relativePath = `${sourceFolder}app/${route}/route.ts`;
          return { relativePath, content: `export { GET } from ${quote(importPath(relativePath, discoveryPath))};\n` };
        }),
        { relativePath: apiPath, content: renderApiRoute(importsOf(apiPath)) },
        { relativePath: wellKnownPath, content: renderWellKnownRoute(importsOf(wellKnownPath), input.appName) },
        { relativePath: mcpPath, content: renderMcpRoute(importsOf(mcpPath), input.appName) },
        { relativePath: approvalPath, content: renderApprovalPage(importsOf(approvalPath)) },
        cardFile,
      ];
    }
    case "react":
      return [cardFile];
    case "astro":
    case "angular":
    case "vue":
    case "vanilla":
      return [views];
    default: {
      const _exhaustive: never = framework;
      return _exhaustive;
    }
  }
}

/** Plans every file that `talvy init` writes, with the ones that others import first. No entities means no files. */
export function planInitFiles(input: PlanInitFilesInput): readonly GeneratedFile[] {
  const { sourceFolder, classifications, tables } = input;
  const entities = tables.flatMap((table) => {
    const review = classifications.find((item) => item.table === table.exportName);
    return review === undefined || review.notQueryable !== null
      ? []
      : [{ table, review, columns: table.columns.filter((column) => review.exposed.includes(column.name)) }];
  });
  const [firstTable] = tables;
  // The one with the most fields is usually what the app is about.
  const [main] = [...entities].sort((a, b) => b.columns.length - a.columns.length);
  if (firstTable === undefined || main === undefined) {
    return [];
  }
  const adapter = ADAPTERS[firstTable.dialect];
  const importPath = createImportPath(input.importExtensions);
  const context: RenderContext = { input, adapter, entities, importPath };

  const entitiesPath = `${sourceFolder}talvy/entities.ts`;
  const runtimePath = `${sourceFolder}talvy/runtime.ts`;
  const isInMemory = input.sessionStore !== "database";
  const store: StoreCode = isInMemory
    ? MEMORY_STORE
    : {
        imports: [
          { module: adapter.module, names: [adapter.createStore] },
          importDatabase(input.database, importPath(runtimePath, input.database.file), adapter.client),
        ],
        setup: "",
        option: `store: ${adapter.createStore}(${adapter.client})`,
      };
  return [
    ...(isInMemory || adapter.sessionTables.length === 0
      ? []
      : [
          {
            relativePath: posix.join(posix.dirname(firstTable.sourceFile), "talvy-schema.ts"),
            content: renderSessionTablesFile(context),
          },
        ]),
    { relativePath: entitiesPath, content: renderEntitiesFile(entitiesPath, context) },
    {
      relativePath: runtimePath,
      content: renderRuntimeFile(
        entities.map(({ table }) => `${toVariableName(table)}Entity`),
        importPath(runtimePath, entitiesPath),
        store,
      ),
    },
    ...planAppFiles({
      ...input,
      runtimePath,
      importPath,
      entities: entities.map(({ table }) => toEntityName(table)),
      mainEntity: toEntityName(main.table),
    }),
  ];
}

/** Plans the files of an app whose rows come from an API or a service, with one entity of sample rows to replace. */
export function planSourceFiles(input: PlanSourceFilesInput): readonly GeneratedFile[] {
  const importPath = createImportPath(input.importExtensions);
  const entitiesPath = `${input.sourceFolder}talvy/entities.ts`;
  const runtimePath = `${input.sourceFolder}talvy/runtime.ts`;
  return [
    { relativePath: entitiesPath, content: STARTER_ENTITIES_FILE },
    {
      relativePath: runtimePath,
      content: renderRuntimeFile([`${STARTER_ENTITY}Entity`], importPath(runtimePath, entitiesPath), MEMORY_STORE),
    },
    ...planAppFiles({
      ...input,
      runtimePath,
      importPath,
      entities: [STARTER_ENTITY],
      mainEntity: STARTER_ENTITY,
    }),
  ];
}

function renderClientActionsFile(appName: string): string {
  return `import { defineClientAction, registerClientActions } from "@talvy/client";
import { z } from "zod";

const inspectStateInputSchema = z.object({
  query: z.string().trim().min(1).describe("Item or topic to inspect in client state"),
});

export const inspectStateAction = defineClientAction({
  name: "inspect_state",
  description: "Read current client-side state for a query without modifying the page.",
  readOnly: true,
  inputSchema: inspectStateInputSchema,
  execute: ({ query }) => ({
    query,
    summary: \`Replace this starter handler for "\${query}" with your client-side logic.\`,
  }),
});

export const clientActions = [inspectStateAction] as const;

/** Call once in your browser entry point to expose typed actions via WebMCP and window.talvy. */
export function startTalvyClientActions() {
  return registerClientActions({
    name: ${quote(appName)},
    actions: clientActions,
  });
}
`;
}

/** Plans a minimal browser-only client-actions starter with no backend or database. */
export function planClientFiles(input: PlanSourceFilesInput): readonly GeneratedFile[] {
  return [
    {
      relativePath: `${input.sourceFolder}talvy/actions.ts`,
      content: renderClientActionsFile(input.appName),
    },
  ];
}
