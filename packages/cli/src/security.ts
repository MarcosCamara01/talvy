import {
  describeReaders,
  findKey,
  findOwners,
  followsCompositeKey,
  readOwnerField,
  type TableOwners,
} from "./row-scope.js";
import type {
  ExcludedColumn,
  IntrospectedColumn,
  IntrospectedTable,
  SecurityClassification,
} from "./types.js";

export const SENSITIVE_COLUMN_PATTERN =
  /password|passwd|(?:^|_)pwd(?:$|_)|hash|secret|token|salt|(?:^|_)(?:otp|totp)(?:_|$)|(?:reset|verification|recovery|backup|login|otp)_?codes?|(?<![a-z])ssn(?![a-z])|credit(?!or)|card|cvv|iban|api_?key|access_?key|private_?key|tax_?id|(?:^|_)dob(?:$|_)|birth|(?<![a-z])pin(?![a-z])|cost|margin|wholesale|internal|private|email|phone|address|street|(?:^|_)ip(?:$|_)|ip_?addr(?:ess)?/i;

/** Values that let someone sign in, pay or impersonate a person. Matched against snake_case names. */
const CREDENTIAL_COLUMN_PATTERN =
  /(?:^|_)(?:password|passwd|pwd|secret|salt|ssn|cvv|iban|pin|tax_?id|credit_?card|(?:api|access|private|secret)_?key|(?:access|refresh|reset|session|auth|bearer)_?token|card_?(?:number|no))(?:$|_)/;

/** `emailVerified` or `passwordChangedAt` say something about a private value without holding it. */
const COLUMN_ABOUT_A_VALUE_PATTERN = /_(?:at|on|date|count|expires|verified)$/;

const PRIVATE_TABLE_PATTERN =
  /(?:^|_)(?:sessions?|users?|accounts?|customers?|profiles?|payments?|stripe|checkout|fulfillment|sync|audit|logs?|jobs?|queues?|outbox|webhooks?|internal|evidence|tokens?|credentials?|secrets?|migrations?|talvy)(?:_|$)/;

const SIGN_IN_TABLE_PATTERN =
  /(?:^|_)(?:verifications?|password_resets?|magic_links?|otps?|one_time|two_factors?|passkeys?|authenticators?|device_codes?|api_?keys?|jwks)(?:_|$)/;

/** Plumbing that `talvy init` leaves out: keys of files, ids at payment providers and raw requests. Matched against snake_case names. */
const INTERNAL_COLUMN_PATTERN =
  /(?:^|_)(?:first_name|last_name|full_name|customer_name|idempotency_key|session_id|encrypt(?:ion|ed)|wrapped|credentials?|payload|storage_?key|stripe|customer_id|subscription_id|provider_(?:account_)?id)(?:_|$)/;

export type ColumnRisk = "credential" | "sensitive";

function toSnakeCase(name: string): string {
  return name
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1_$2")
    .replace(/[^a-zA-Z0-9]+/g, "_")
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
  const isNumeric = ["integer", "number", "bigint", "decimal"].includes(column.kind);
  const hasOtherMatch = names.some((name) =>
    SENSITIVE_COLUMN_PATTERN.test(name.replace(/token|hash/g, "")),
  );
  return isNumeric && !hasOtherMatch ? null : "sensitive";
}

function holdsSignInCodes({ exportName, sqlName, columns }: IntrospectedTable): boolean {
  const names = [toSnakeCase(exportName), toSnakeCase(sqlName)];
  // Give expiring login sessions a more specific exclusion reason.
  const isLoginSession =
    names.some((name) => /(?:^|_)sessions?$/.test(name)) &&
    columns.some((column) =>
      [toSnakeCase(column.name), toSnakeCase(column.sqlName)].some((name) => /(?:^|_)expires?(?:_|$)/.test(name)),
    );
  return isLoginSession || names.some((name) => SIGN_IN_TABLE_PATTERN.test(name));
}

function explainMissingEntity(table: IntrospectedTable, key: IntrospectedColumn | null): string | null {
  if (table.columns.length === 0) {
    return "init can't read its columns";
  }
  if (key === null) {
    return "it has no single key column";
  }
  if (findSensitiveMatch(key.name, key.sqlName) !== null) {
    return `its key ${key.name} looks private`;
  }
  return key.kind === "opaque" ? `init can't read the type of its key ${key.name}` : null;
}

function classifyTable(table: IntrospectedTable, allOwners: TableOwners): SecurityClassification {
  const owners = allOwners.get(table) ?? [];
  const hiddenBecause = holdsSignInCodes(table)
    ? "it holds codes that sign people in"
    : [table.exportName, table.sqlName].some((name) => PRIVATE_TABLE_PATTERN.test(toSnakeCase(name)))
      ? "identity, payment or internal records need an explicit access policy"
      : table.orm === "drizzle" && followsCompositeKey(table, allOwners)
        ? "the owner of its rows is behind a key of several columns"
        : null;
  if (hiddenBecause !== null) {
    return { table: table.exportName, exposed: [], excluded: [], owners, notQueryable: hiddenBecause, warnings: [] };
  }

  const exposed: string[] = [];
  const excluded: ExcludedColumn[] = [];
  const key = findKey(table);
  for (const column of table.columns) {
    const ownerField = column === key ? null : readOwnerField(column);
    const sensitiveMatch = findSensitiveMatch(column.name, column.sqlName);
    const internalMatch = [column.name, column.sqlName]
      .map((name) => INTERNAL_COLUMN_PATTERN.exec(toSnakeCase(name))?.[0].replace(/^_|_$/g, ""))
      .find((match) => match !== undefined);
    const reason =
      sensitiveMatch !== null
        ? `matches the sensitive pattern "${sensitiveMatch}"`
        : internalMatch !== undefined && column !== key && column.references === undefined
          ? `looks like an internal value, because of "${internalMatch}"`
        : ownerField !== null
          ? `owner, compared with ctx.${ownerField} in scope`
          : column.kind === "opaque"
            ? "entities can only hold text, numbers and booleans"
            : null;
    if (reason === null) {
      exposed.push(column.name);
    } else {
      excluded.push({ column: column.name, reason });
    }
  }

  return {
    table: table.exportName,
    exposed,
    excluded,
    owners,
    notQueryable: explainMissingEntity(table, key),
    warnings:
      table.hasHiddenColumns === true
        ? [`${table.exportName} has columns in code that init can't follow. Check them for owners and private data.`]
        : [],
  };
}

/** Decides what `talvy init` shows of each table. It takes all of them, because one can hold the owners of another. */
export function classifyTables(tables: readonly IntrospectedTable[]): readonly SecurityClassification[] {
  const owners = findOwners(tables);
  return tables.map((table) => classifyTable(table, owners));
}

/** Lists what agents would read, what stays out of their reach and who can read which rows. */
export function formatSecurityReport(classifications: readonly SecurityClassification[]): string {
  const entities = classifications.filter((item) => item.notQueryable === null);
  const others = classifications.filter((item) => item.notQueryable !== null);
  const lines = ["Security review", "==============="];

  for (const { table, exposed, excluded, owners } of entities) {
    lines.push("", table, `  Agents can read: ${exposed.join(", ")}`);
    if (excluded.length > 0) {
      lines.push(`  Left out (${excluded.length}):`);
      lines.push(...excluded.map(({ column, reason }) => `    ${column}: ${reason}`));
    }
    lines.push(`  ${describeReaders(owners)}`);
  }
  if (others.length > 0) {
    lines.push("", `Without an entity (${others.length}):`);
    lines.push(...others.map(({ table, notQueryable }) => `  ${table}: ${notQueryable ?? ""}`));
  }

  const warnings = classifications.flatMap((item) => item.warnings);
  if (warnings.length > 0) {
    lines.push("", ...warnings.map((warning) => `! ${warning}`));
  }
  return lines.join("\n");
}
