import { isOwnerColumn } from "../row-scope.js";
import { findClosestTable } from "../source.js";
import type { IntrospectedColumn, IntrospectedTable } from "../types.js";

/**
 * Whose the rows of a table are.
 *
 * `talvy init` only looks at names that it can turn into a filter, such as `userId`. An audit needs more: a table that
 * it takes for public and that is not would count in favor of the app.
 */
export type Ownership =
  /** The row holds the id of a person, a team, a project or the like. */
  | { readonly kind: "column"; readonly columns: readonly IntrospectedColumn[] }
  /** The row belongs to a record of another table, which belongs to someone. */
  | { readonly kind: "parent"; readonly columns: readonly IntrospectedColumn[] }
  /** The row is the person, the team or the project. */
  | { readonly kind: "self"; readonly columns: readonly IntrospectedColumn[] }
  /** Nothing in the row says whose it is. */
  | { readonly kind: "none"; readonly columns: readonly [] }
  /** Some columns come from code that nobody can read without running it, so one of them can be the owner. */
  | { readonly kind: "unknown"; readonly columns: readonly [] };

export type TableOwnership = ReadonlyMap<IntrospectedTable, Ownership>;

const PRINCIPALS =
  "user|member|customer|tenant|org|organi[sz]ation|workspace|team|project|company|account|household|merchant|principal|grantee";
const OWNER_NAME = new RegExp(`(?:^|_)(?:owner|${PRINCIPALS})(?:_?(?:id|uuid|ref|key))$`);
const PRINCIPAL_TABLE = new RegExp(`^(?:(?:app|auth|better_auth|sys)_)?(?:${PRINCIPALS}|profile)s?$|^(?:people|companies)$`);
/** Says who did something. That person is the owner only when nothing else says whose the row is. */
const ACTOR_NAME =
  /(?:^|_)(?:creator|author|updater|deleter|inviter|actor|assignee|approver|uploader|sender|reporter|reviewer|moderator|assigned_to|[a-z]+ed_by|sent_by)(?:_user)?(?:_?id)?$/;

export function toSnakeCase(name: string): string {
  return name
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1_$2")
    .toLowerCase();
}

const namesOf = ({ name, sqlName }: Pick<IntrospectedColumn, "name" | "sqlName">): readonly string[] => [
  toSnakeCase(name),
  toSnakeCase(sqlName),
];

const singular = (name: string): string =>
  name.replace(/(?<=[^aeiou])ies$/, "y").replace(/(?<=ss|sh|ch|x)es$/, "").replace(/(?<=[^s])s$/, "");

const isPrincipal = (table: IntrospectedTable): boolean =>
  [table.exportName, table.sqlName].some((name) => PRINCIPAL_TABLE.test(toSnakeCase(name)));

const isActor = (column: IntrospectedColumn): boolean => namesOf(column).some((name) => ACTOR_NAME.test(name));

interface Link {
  readonly column: IntrospectedColumn;
  readonly target: IntrospectedTable;
}

/** The records that a row points at: by its foreign keys, or by names such as `chatId` when there are none. */
function listLinks(table: IntrospectedTable, tables: readonly IntrospectedTable[]): readonly Link[] {
  return table.columns.flatMap((column): readonly Link[] => {
    const relation = table.relations.find((item) => item.cardinality === "one" && item.localKey === column.name);
    const targetName = relation?.targetTable ?? column.references?.table ?? null;
    if (targetName !== null) {
      const target = findClosestTable(tables, table.sourceFile, (item) => item.exportName === targetName);
      return target === null || target === table ? [] : [{ column, target }];
    }
    const [, stem] = /^(.+)_(?:id|uuid)$/.exec(toSnakeCase(column.name)) ?? [];
    if (stem === undefined) {
      return [];
    }
    const target = findClosestTable(
      tables,
      table.sourceFile,
      (item) =>
        item !== table &&
        item.orm === table.orm &&
        [item.exportName, item.sqlName].some((name) => singular(toSnakeCase(name)) === stem),
    );
    return target === null ? [] : [{ column, target }];
  });
}

const NOBODY: Ownership = { kind: "none", columns: [] };

export function ownershipOf(tables: readonly IntrospectedTable[]): TableOwnership {
  const links = new Map(tables.map((table) => [table, listLinks(table, tables)] as const));
  const owned = new Map<IntrospectedTable, Ownership>();

  for (const table of tables) {
    const pointsAtPrincipal = (column: IntrospectedColumn): boolean =>
      links.get(table)?.some((link) => link.column === column && isPrincipal(link.target)) === true;
    const owners = table.columns.filter(
      (column) =>
        !isActor(column) &&
        !(column.isPrimaryKey && column.name === "id") &&
        (isOwnerColumn(column) || namesOf(column).some((name) => OWNER_NAME.test(name)) || pointsAtPrincipal(column)),
    );
    const key = table.columns.find((column) => column.isPrimaryKey) ?? table.columns.find(({ name }) => name === "id");
    if (isPrincipal(table)) {
      owned.set(table, { kind: "self", columns: key === undefined ? owners : [key, ...owners] });
    } else if (owners.length > 0) {
      owned.set(table, { kind: "column", columns: owners });
    }
  }

  // An answer belongs to its question, and that to its form. Each round goes one step further away from the owner.
  for (let changed = true; changed; ) {
    changed = false;
    for (const table of tables.filter((item) => !owned.has(item))) {
      const parents = (links.get(table) ?? []).filter(({ target }) => {
        const kind = owned.get(target)?.kind;
        return kind === "column" || kind === "parent";
      });
      if (parents.length > 0) {
        owned.set(table, { kind: "parent", columns: parents.map(({ column }) => column) });
        changed = true;
      }
    }
  }

  return new Map(
    tables.map((table): readonly [IntrospectedTable, Ownership] => {
      const known = owned.get(table);
      if (known !== undefined) {
        return [table, known];
      }
      const actors = table.columns.filter(isActor);
      if (actors.length > 0) {
        return [table, { kind: "column", columns: actors }];
      }
      return [table, table.hasHiddenColumns === true ? { kind: "unknown", columns: [] } : NOBODY];
    }),
  );
}
