import type {
  ExcludedColumn,
  IntrospectedTable,
  SecurityClassification,
} from "./types.js";

export const SENSITIVE_COLUMN_PATTERN =
  /password|passwd|(?:^|_)pwd(?:$|_)|hash|secret|token|salt|ssn|credit|card|cvv|iban|api_?key|access_?key|private_?key|tax_?id|(?:^|_)dob(?:$|_)|birth|(?<![a-z])pin(?![a-z])|cost|margin|wholesale|internal|private|email|phone|address|street|(?:^|_)ip(?:$|_)|ip_?addr(?:ess)?/i;

const SCOPE_COLUMN_PATTERN =
  /^(tenant_?id|user_?id|owner_?id|organization_?id)$/i;

function findSensitiveMatch(name: string, sqlName: string): string | null {
  const nameMatch = SENSITIVE_COLUMN_PATTERN.exec(name);
  if (nameMatch !== null) {
    return nameMatch[0].toLowerCase();
  }
  const sqlMatch = SENSITIVE_COLUMN_PATTERN.exec(sqlName);
  if (sqlMatch !== null) {
    return sqlMatch[0].toLowerCase();
  }
  return null;
}

function isScopeColumn(name: string, sqlName: string): boolean {
  return SCOPE_COLUMN_PATTERN.test(name) || SCOPE_COLUMN_PATTERN.test(sqlName);
}

export function classifyTableSecurity(
  table: IntrospectedTable,
): SecurityClassification {
  const exposed: string[] = [];
  const excluded: ExcludedColumn[] = [];
  const scopeColumns: string[] = [];
  const warnings: string[] = [];

  for (const column of table.columns) {
    if (isScopeColumn(column.name, column.sqlName)) {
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
