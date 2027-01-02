/** A category is a share of the 100 points. Its checks split that share by their own weights. */
export const AUDIT_CATEGORIES = [
  { id: "exposure", title: "Exposure hygiene", weight: 30 },
  { id: "isolation", title: "Row-level isolation", weight: 30 },
  { id: "context", title: "Context efficiency", weight: 20 },
  { id: "discovery", title: "Discovery and actions", weight: 20 },
] as const;

export type AuditCategoryId = (typeof AUDIT_CATEGORIES)[number]["id"];

export interface AuditCheckDefinition {
  readonly category: AuditCategoryId;
  readonly weight: number;
  readonly title: string;
  /** What to do when the check does not pass. */
  readonly fix: string;
}

export const AUDIT_CHECKS = {
  "exposure-allowlists": {
    category: "exposure",
    weight: 3,
    title: "Allowlists keep sensitive columns out",
    fix: "Leave sensitive columns out of what agents read",
  },
  "exposure-routes": {
    category: "exposure",
    weight: 1,
    title: "Routes name the columns they read",
    fix: "Name the columns in routes that read tables with sensitive ones",
  },
  "exposure-page": {
    category: "exposure",
    weight: 2,
    title: "The public manifest offers no sensitive fields",
    fix: "Take sensitive fields out of the entities in the public manifest",
  },
  "isolation-scope": {
    category: "isolation",
    weight: 1,
    title: "Rows with an owner are filtered by that owner",
    fix: "Set scope to the rows each caller may read",
  },
  "context-relations": {
    category: "context",
    weight: 3,
    title: "One-to-many relations are lazy and limited",
    fix: "Load one-to-many relations on demand and with a limit",
  },
  "context-rows": {
    category: "context",
    weight: 2,
    title: "Rows stay under 150 tokens",
    fix: "Send shorter rows to the model",
  },
  "context-page": {
    category: "context",
    weight: 3,
    title: "The page is cheap to read or offers typed tools",
    fix: "Offer typed tools, so agents do not have to read the whole page",
  },
  "discovery-entities": {
    category: "discovery",
    weight: 1,
    title: "Talvy entities are defined",
    fix: "Define your first entities",
  },
  "discovery-manifest": {
    category: "discovery",
    weight: 1,
    title: "The app serves /.well-known/talvy.json",
    fix: "Serve the discovery manifest",
  },
  "discovery-mcp": {
    category: "discovery",
    weight: 1,
    title: "The app has an MCP endpoint",
    fix: "Add an MCP endpoint",
  },
  "discovery-actions": {
    category: "discovery",
    weight: 1,
    title: "Agents have actions to run",
    fix: "Give an entity its first action",
  },
  "discovery-page-manifest": {
    category: "discovery",
    weight: 1,
    title: "The live site serves /.well-known/talvy.json",
    fix: "Serve the discovery manifest on the live site",
  },
  "discovery-page-webmcp": {
    category: "discovery",
    weight: 1,
    title: "The live page registers WebMCP tools",
    fix: "Register WebMCP tools on the page",
  },
  "static-exposure": {
    category: "exposure",
    weight: 3,
    title: "Static agent artifacts stay free of unsafe paths, injections, and secrets",
    fix: "Remove unsafe URLs, hidden injections, control characters, or secrets from static agent artifacts",
  },
  "static-markdown": {
    category: "context",
    weight: 3,
    title: "Static pages publish a valid index and clean sibling Markdown",
    fix: "Build static Markdown pages and /talvy/index.json",
  },
  "static-discovery": {
    category: "discovery",
    weight: 2,
    title: "Static site advertises discovery manifest, llms.txt, and HTML head links",
    fix: "Publish /.well-known/talvy.json, /llms.txt, and <head> discovery links",
  },
  "static-edge": {
    category: "context",
    weight: 1,
    title: "Hosting headers or edge middleware advertise discovery and Markdown negotiation",
    fix: "Add hosting headers or edge middleware for discovery links and Accept: text/markdown",
  },
  "client-actions-safety": {
    category: "exposure",
    weight: 3,
    title: "Client actions mark destructive operations and avoid hardcoded secrets",
    fix: "Mark destructive client actions accurately and remove hardcoded secrets from client code",
  },
  "client-actions-schema": {
    category: "context",
    weight: 2,
    title: "Client actions declare names, descriptions, and concrete Zod object schemas",
    fix: "Give every client action a name, description, and concrete z.object(...) inputSchema",
  },
  "client-actions-discovery": {
    category: "discovery",
    weight: 2,
    title: "Client actions are registered for browser agents",
    fix: "Register every client action with registerClientActions(...) or registerStaticTalvyBrowser({ actions })",
  },
} as const satisfies Readonly<Record<string, AuditCheckDefinition>>;

export type AuditCheckId = keyof typeof AUDIT_CHECKS;

/** A critical finding means an agent can read private data today, so the score cannot look like a pass. */
export const CRITICAL_SCORE_CAP = 49;

/** The share of tables, allowlists and owned rows that the audit has to judge before it gives a total. */
export const MIN_JUDGED_SHARE = 0.8;

export const MAX_ROW_TOKENS = 150;

/** Share of the check that a page without typed tools earns, by the tokens of its accessibility snapshot. */
export const PAGE_TOKEN_STEPS: ReadonlyArray<{ readonly upTo: number; readonly earns: number }> = [
  { upTo: 1_000, earns: 1 },
  { upTo: 2_500, earns: 0.75 },
  { upTo: 5_000, earns: 0.5 },
  { upTo: 10_000, earns: 0.25 },
  { upTo: Number.POSITIVE_INFINITY, earns: 0 },
];
