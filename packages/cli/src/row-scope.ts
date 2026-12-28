import { findClosestTable } from "./source.js";
import type {
  IntrospectedColumn,
  IntrospectedOrm,
  IntrospectedRelation,
  IntrospectedTable,
} from "./types.js";

/** The field of `TalvyContext` that says whose rows a caller may read. */
export type OwnerField = "tenantId" | "userId";

/** One thing that has to hold before a caller may read a row. */
export type OwnerCondition =
  | { readonly kind: "column"; readonly column: IntrospectedColumn; readonly field: OwnerField }
  /** The row belongs to a record of another table, and callers have to be able to read that one. */
  | { readonly kind: "parent"; readonly relation: IntrospectedRelation; readonly parent: IntrospectedTable };

/** The conditions of every table. An empty list means that the schema doesn't say who owns a row. */
export type TableOwners = ReadonlyMap<IntrospectedTable, readonly OwnerCondition[]>;

const OWNER_COLUMN_PATTERNS: Readonly<Record<OwnerField, RegExp>> = {
  tenantId: /^(?:tenant|org(?:ani[sz]ation)?|workspace|team)_?id$/i,
  userId: /^(?:user|owner)_?id$/i,
};

const OWNER_TABLE_PATTERNS: Readonly<Record<OwnerField, RegExp>> = {
  tenantId: /^(?:tenant|org(?:ani[sz]ation)?|workspace|team)s?$/i,
  userId: /^users?$/i,
};

function matchOwner(patterns: Readonly<Record<OwnerField, RegExp>>, names: readonly string[]): OwnerField | null {
  const matches = (field: OwnerField): boolean => names.some((name) => patterns[field].test(name));
  return matches("tenantId") ? "tenantId" : matches("userId") ? "userId" : null;
}

export function readOwnerField(column: Pick<IntrospectedColumn, "name" | "sqlName">): OwnerField | null {
  return matchOwner(OWNER_COLUMN_PATTERNS, [column.name, column.sqlName]);
}

export function isOwnerColumn(column: Pick<IntrospectedColumn, "name" | "sqlName">): boolean {
  return readOwnerField(column) !== null;
}

/** The column that identifies a row, or null when it takes several. */
export function findKey(table: IntrospectedTable): IntrospectedColumn | null {
  return (
    table.columns.find((column) => column.isPrimaryKey) ?? table.columns.find((column) => column.name === "id") ?? null
  );
}

interface ParentLink {
  readonly relation: IntrospectedRelation;
  readonly column: IntrospectedColumn;
  readonly parent: IntrospectedTable;
}

type ParentLinks = ReadonlyMap<IntrospectedTable, readonly ParentLink[]>;

function listParents(table: IntrospectedTable, tables: readonly IntrospectedTable[]): readonly ParentLink[] {
  return table.relations.flatMap((relation) => {
    const column = table.columns.find((item) => item.name === relation.localKey);
    const parent = findClosestTable(tables, table.sourceFile, (item) => item.exportName === relation.targetTable);
    return relation.cardinality !== "one" || column === undefined || parent === null || parent === table
      ? []
      : [{ relation, column, parent }];
  });
}

/** In a table of people or tenants, a row belongs to the person or the tenant that it describes. */
function findOwnKey(table: IntrospectedTable, links: ParentLinks): OwnerCondition | null {
  for (const { column, relation, parent } of [...links.values()].flat()) {
    const field = parent === table ? readOwnerField(column) : null;
    const key = table.columns.find((item) => item.name === relation.targetKey);
    if (field !== null && key !== undefined) {
      return { kind: "column", column: key, field };
    }
  }
  const field = matchOwner(OWNER_TABLE_PATTERNS, [table.exportName, table.sqlName]);
  const key = findKey(table);
  return field === null || key === null ? null : { kind: "column", column: key, field };
}

function findOwnConditions(table: IntrospectedTable, links: ParentLinks): readonly OwnerCondition[] {
  const owners = table.columns.flatMap((column): readonly OwnerCondition[] => {
    const field = readOwnerField(column);
    return field === null ? [] : [{ kind: "column", column, field }];
  });
  const ownKey = owners.length === 0 ? findOwnKey(table, links) : null;
  return ownKey === null ? owners : [ownKey];
}

function reaches(
  from: IntrospectedTable,
  to: IntrospectedTable,
  links: ParentLinks,
  visited: Set<IntrospectedTable> = new Set(),
): boolean {
  if (from === to) {
    return true;
  }
  if (visited.has(from)) {
    return false;
  }
  visited.add(from);
  return (links.get(from) ?? []).some(({ parent }) => reaches(parent, to, links, visited));
}

/** How many foreign keys lie between each table and the closest one that says who owns its rows. */
function measureDistances(
  tables: readonly IntrospectedTable[],
  owned: Iterable<IntrospectedTable>,
  links: ParentLinks,
): ReadonlyMap<IntrospectedTable, number> {
  const distances = new Map<IntrospectedTable, number>([...owned].map((table) => [table, 0]));
  for (let distance = 1; ; distance += 1) {
    const next = tables.filter(
      (table) => !distances.has(table) && links.get(table)?.some(({ parent }) => distances.has(parent)) === true,
    );
    if (next.length === 0) {
      return distances;
    }
    for (const table of next) {
      distances.set(table, distance);
    }
  }
}

/** Says whose the rows of each table are: of the owners in their own columns, or of the records they belong to. */
export function findOwners(tables: readonly IntrospectedTable[]): TableOwners {
  const links: ParentLinks = new Map(tables.map((table) => [table, listParents(table, tables)] as const));
  const owners = new Map(
    tables
      .map((table) => [table, findOwnConditions(table, links)] as const)
      .filter(([, conditions]) => conditions.length > 0),
  );
  const distances = measureDistances(tables, owners.keys(), links);

  const resolve = (table: IntrospectedTable): readonly OwnerCondition[] => {
    const known = owners.get(table);
    if (known !== undefined) {
      return known;
    }
    const distance = distances.get(table) ?? 0;
    // Two tables can point at each other. The one closer to the owner decides then, or their scopes would never end.
    const parents = (links.get(table) ?? []).filter(({ parent }) => {
      const parentDistance = distances.get(parent);
      return parentDistance !== undefined && (parentDistance < distance || !reaches(parent, table, links));
    });
    // An optional parent only decides when no other does. Rows without it stay hidden then.
    const required = parents.filter(({ column }) => !column.nullable);
    const conditions = (required.length > 0 ? required : parents).map(({ relation, column, parent }): OwnerCondition => {
      const [first, ...others] = resolve(parent);
      return first?.kind === "column" && first.column.name === relation.targetKey && others.length === 0
        ? { kind: "column", column, field: first.field }
        : { kind: "parent", relation, parent };
    });
    owners.set(table, conditions);
    return conditions;
  };
  return new Map(tables.map((table) => [table, resolve(table)] as const));
}

/** The tables whose scopes a scope calls, however far away they are. */
export function listOwnerTables(
  table: IntrospectedTable,
  owners: TableOwners,
  visited: Set<IntrospectedTable> = new Set(),
): readonly IntrospectedTable[] {
  const result: IntrospectedTable[] = [];
  for (const condition of owners.get(table) ?? []) {
    if (condition.kind !== "parent" || visited.has(condition.parent)) {
      continue;
    }
    visited.add(condition.parent);
    result.push(condition.parent, ...listOwnerTables(condition.parent, owners, visited));
  }
  return result;
}

/** Whether a scope has to follow a key of several columns. Prisma does that by name, and Drizzle can't. */
export function followsCompositeKey(table: IntrospectedTable, owners: TableOwners): boolean {
  return [table, ...listOwnerTables(table, owners)].some((item) =>
    owners.get(item)?.some((condition) => condition.kind === "parent" && condition.relation.isUnsupported === true),
  );
}

/** The property of the Prisma client, and the prefix of the names in the code that `talvy init` writes. */
export function toVariableName({ exportName }: IntrospectedTable): string {
  return `${exportName.slice(0, 1).toLowerCase()}${exportName.slice(1)}`;
}

/** The function that `talvy init` writes for the rows of a table. */
export function toScopeName(table: IntrospectedTable): string {
  return `${toVariableName(table)}Scope`;
}

/** The ids of a context are text. Databases want a number for a number. */
function renderContextValue({ kind }: IntrospectedColumn, field: OwnerField): string {
  switch (kind) {
    case "integer":
    case "number":
      return `Number(ctx.${field})`;
    case "bigint":
      return `BigInt(ctx.${field})`;
    default:
      return `ctx.${field}`;
  }
}

const renderPropertyAccess = (target: string, name: string): string =>
  /^[A-Za-z_$][\w$]*$/.test(name) ? `${target}.${name}` : `${target}[${JSON.stringify(name)}]`;

const renderObjectKey = (name: string): string => (/^[A-Za-z_$][\w$]*$/.test(name) ? name : JSON.stringify(name));

function renderDrizzleCondition(condition: OwnerCondition): string {
  if (condition.kind === "column") {
    return `eq(${renderPropertyAccess("table", condition.column.name)}, ${renderContextValue(condition.column, condition.field)})`;
  }
  const { relation, parent } = condition;
  const name = parent.exportName;
  return `inArray(${renderPropertyAccess("table", relation.localKey)}, db.select({ id: ${renderPropertyAccess(name, relation.targetKey)} }).from(${name}).where(${toScopeName(parent)}(ctx, ${name})))`;
}

/** What a scope returns, as code that uses `ctx` and, for Drizzle, `table`. */
export function renderScope(orm: IntrospectedOrm, conditions: readonly OwnerCondition[]): string {
  if (orm === "prisma") {
    const fields = conditions.map((condition) =>
      condition.kind === "column"
        ? `${renderObjectKey(condition.column.name)}: ${renderContextValue(condition.column, condition.field)}`
        : `${renderObjectKey(condition.relation.name)}: ${toScopeName(condition.parent)}(ctx)`,
    );
    return `{ ${fields.join(", ")} }`;
  }
  const parts = conditions.map(renderDrizzleCondition);
  if (parts.length === 1) {
    return parts.join();
  }
  const isShort = conditions.every((condition) => condition.kind === "column");
  return isShort ? `and(${parts.join(", ")})` : `and(\n    ${parts.join(",\n    ")},\n  )`;
}

/** Says in words who can read the rows of a table. */
export function describeReaders(conditions: readonly OwnerCondition[]): string {
  if (conditions.length === 0) {
    return "No owner found. Reads return no rows until you define a scope.";
  }
  const parts = conditions.map((condition) =>
    condition.kind === "column"
      ? `${condition.column.name} is their ${condition.field}`
      : `they can read the ${condition.relation.name}`,
  );
  return `Callers can read the rows where ${parts.join(" and ")}.`;
}
