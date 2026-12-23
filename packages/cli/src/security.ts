import type {
  ExcludedColumn,
  IntrospectedColumn,
  IntrospectedTable,
  SecurityClassification,
} from "./types.js";

export const SENSITIVE_COLUMN_PATTERN =
  /password|passwd|(?:^|_)pwd(?:$|_)|hash|secret|token|salt|(?<![a-z])ssn(?![a-z])|credit|card|cvv|iban|api_?key|access_?key|private_?key|tax_?id|(?:^|_)dob(?:$|_)|birth|(?<![a-z])pin(?![a-z])|cost|margin|wholesale|internal|private|email|phone|address|street|(?:^|_)ip(?:$|_)|ip_?addr(?:ess)?/i;

/** Values that let someone sign in, pay or impersonate a person. Matched against snake_case names. */
const CREDENTIAL_COLUMN_PATTERN =
  /(?:^|_)(?:password|passwd|pwd|secret|salt|ssn|cvv|iban|pin|tax_?id|credit_?card|(?:api|access|private|secret)_?key|(?:access|refresh|reset|session|auth|bearer)_?token|card_?(?:number|no))(?:$|_)/;

/** `emailVerified` or `passwordChangedAt` say something about a private value without holding it. */
const COLUMN_ABOUT_A_VALUE_PATTERN = /_(?:at|on|date|count|expires|verified)$/;

const OWNER_COLUMN_PATTERN = /^(tenant_?id|user_?id|owner_?id|org(?:anization)?_?id)$/i;

export type ColumnRisk = "credential" | "sensitive";

function toSnakeCase(name: string): string {
  return name
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1_$2")
    .toLowerCase();
}

function findSensitiveMatch(name: string, sqlName: string): string | null {
  for (const candidate of [name, sqlName, toSnakeCase(name)]) {
    const match = SENSITIVE_COLUMN_PATTERN.exec(candidate);
    if (match !== null) {
      return match[0].toLowerCase();
    }
  }
  return null;
}

/** Whether agents should be kept from reading a column. It only flags columns that `talvy init` leaves out too. */
export function classifyColumnRisk(
  column: Pick<IntrospectedColumn, "name" | "sqlName" | "kind">,
): ColumnRisk | null {
  if (column.kind === "boolean" || findSensitiveMatch(column.name, column.sqlName) === null) {
    return null;
  }

  const names = [toSnakeCase(column.name), toSnakeCase(column.sqlName)];
  if (
    names.some((name) => COLUMN_ABOUT_A_VALUE_PATTERN.test(name) && !/birth|dob/.test(name))
  ) {
    return null;
  }
  if (names.some((name) => CREDENTIAL_COLUMN_PATTERN.test(name))) {
    return "credential";
  }

  // `maxTokens: integer` counts LLM tokens. `token: text` is usually an invitation or a session.
  const isNumeric = column.kind === "integer" || column.kind === "number";
  const hasOtherMatch = names.some((name) =>
    SENSITIVE_COLUMN_PATTERN.test(name.replace(/token|hash/g, "")),
  );
  return isNumeric && !hasOtherMatch ? null : "sensitive";
}

export function isOwnerColumn(column: Pick<IntrospectedColumn, "name" | "sqlName">): boolean {
  return OWNER_COLUMN_PATTERN.test(column.name) || OWNER_COLUMN_PATTERN.test(column.sqlName);
}

export function classifyTableSecurity(
  table: IntrospectedTable,
): SecurityClassification {
  const exposed: string[] = [];
  const excluded: ExcludedColumn[] = [];
  const scopeColumns: string[] = [];
  const warnings: string[] = [];

  for (const column of table.columns) {
    if (isOwnerColumn(column)) {
      scopeColumns.push(column.name);
    }

    const sensitiveMatch = findSensitiveMatch(column.name, column.sqlName);
    if (sensitiveMatch !== null) {
      if (column.isPrimaryKey) {
        exposed.push(column.name);
        warnings.push(
          `Primary key column "${column.name}" matches sensitive pattern "${sensitiveMatch}" and remains exposed as the entity key; consider using a non-sensitive surrogate key.`,
        );
      } else {
        excluded.push({
          column: column.name,
          reason: `Matches sensitive pattern "${sensitiveMatch}"`,
        });
      }
      continue;
    }

    exposed.push(column.name);
  }

  if (exposed.length === 0 && table.columns.length > 0) {
    const fallbackColumn = table.columns[0];
    if (fallbackColumn !== undefined) {
      exposed.push(fallbackColumn.name);
      const excludedIndex = excluded.findIndex(
        (item) => item.column === fallbackColumn.name,
      );
      if (excludedIndex >= 0) {
        excluded.splice(excludedIndex, 1);
      }
      warnings.push(
        `All columns matched sensitive patterns; keeping "${fallbackColumn.name}" exposed as a fallback key. Replace with a non-sensitive identifier before deploying.`,
      );
    }
  }

  if (table.hasHiddenColumns === true) {
    warnings.push(
      `"${table.exportName}" has columns in code that init cannot follow. Check them for owners and private data.`,
    );
  }

  return {
    table: table.exportName,
    exposed,
    excluded,
    needsScopeTodo: scopeColumns.length > 0,
    scopeColumns,
    warnings,
  };
}

export function formatSecurityReport(
  classifications: readonly SecurityClassification[],
): string {
  const lines: string[] = [];
  lines.push("Talvy Security Review");
  lines.push("=====================");

  if (classifications.length === 0) {
    lines.push("No schema tables were introspected.");
    return lines.join("\n");
  }

  for (const item of classifications) {
    lines.push("");
    lines.push(`Entity: ${item.table}`);
    lines.push(
      `  Exposed columns (${item.exposed.length}): ${item.exposed.length > 0 ? item.exposed.join(", ") : "(none)"}`,
    );

    if (item.excluded.length > 0) {
      lines.push(`  Auto-excluded sensitive columns (${item.excluded.length}):`);
      for (const excluded of item.excluded) {
        lines.push(`    - ${excluded.column}: ${excluded.reason}`);
      }
    } else {
      lines.push("  Auto-excluded sensitive columns (0): none");
    }

    if (item.warnings.length > 0) {
      lines.push("  Warnings:");
      for (const warning of item.warnings) {
        lines.push(`    ! ${warning}`);
      }
    }

    if (item.needsScopeTodo) {
      lines.push(
        `  TODO (Row-level scope): Detected scope column(s) [${item.scopeColumns.join(", ")}]. Enforce tenant/user isolation in scope(ctx, table) before deploying.`,
      );
    } else {
      lines.push(
        "  TODO (Row-level scope): Verify whether this entity requires tenant/user scoping in scope(ctx, table).",
      );
    }
  }

  return lines.join("\n");
}
