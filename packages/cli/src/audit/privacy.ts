import { classifyColumnRisk as classifyByName, type ColumnRisk } from "../security.js";
import type { IntrospectedColumn, IntrospectedTable } from "../types.js";
import { toSnakeCase } from "./ownership.js";

/** Values that open a door and that `talvy init` does not know by name. Matched against snake_case names. */
const CREDENTIAL_PATTERN =
  /(?:^|_)(?:credentials?|headers|encrypted|otps?|totps?|cookies?|ciphertext|pass_?phrase|connection_(?:string|uri|url)|database_ur[il]|dsn|webhook_url|env|env_vars?|build_args|(?:invite|invitation|access|backup|recovery|verification|authorization|auth|pairing|one_time|sms|login)_codes?|(?:signing|encryption|license|ssh|service|client|webhook)_key|(?:access|recovery|backup)_codes?)(?:_|$)/;

const PERSONAL_PATTERN = /(?:^|_)(?:emails?|phones?|latitude|longitude|passport(?:_number)?|national_id|signature|iban)(?:_|$)/;

/** `tokenType` and `apiKeyId` say something about a secret without being one. */
const ABOUT_A_VALUE_PATTERN =
  /_(?:id|ids|type|expires?_in|expires|expiry|domains?|provider|count|limit|status|enabled|length|prefix|version|format|method|last_(?:four|4|used)|at|on|verified|required|template|subject|algorithm|scopes?|budget|usage|settings|preferences|quota|limits|reports|level|name|wildcard)$/;
/** These end like the ones above and are private all the same. */
/** Settings of a connection to another service. They usually hold its keys. */
const CONNECTION_CONFIG_PATTERN = /(?:^|_)(?:oidc|saml|sso|oauth|auth|smtp|agent|transport)_config$/;
const CONNECTION_TABLE_PATTERN =
  /(?:^|_)(?:integrations?|providers?|transports?|notifications?|channels?|connections?|connectors?|destinations?|environments?|data_?sources?)$/;
/** A hash of a file or a query is no secret. One of a password is. */
const HARMLESS_HASH_PATTERN = /^(?!.*(?:pass|key|token|secret|otp|code|pin|ip|email|phone)).+_hash$/;
const PRIVATE_ID_PATTERN = /(?:^|_)(?:tax|national|government|passport)_?id$|(?:birth|dob)/;

/** Tables whose rows sign someone in. Their columns can have names as harmless as `value`. */
const SIGN_IN_TABLE_PATTERN =
  /(?:^|_)(?:verifications?|(?:verification|access|refresh|reset|session|magic)_tokens?|password_resets?|magic_links?|otps?|one_time|two_factors?|passkeys?|authenticators?|device_codes?|(?:oauth|oidc|auth|authorization)_codes?|api_?keys?|jwks|auth_handoffs?|oidc_sessions?|(?:saml|jackson)_stores?)(?:_|$)/;
const SIGN_IN_VALUE_PATTERN = /^(?:value|code|identifier|hashed_key|key_hash|payload|data)$/;

type JudgedColumn = Pick<IntrospectedColumn, "name" | "sqlName" | "kind" | "values">;

/** Whether agents should be kept from reading a column, by its name, its type and the table that it is in. */
export function classifyColumnRisk(
  column: JudgedColumn,
  table?: Pick<IntrospectedTable, "exportName" | "sqlName">,
): ColumnRisk | null {
  // One value of a fixed list is no secret.
  if (column.kind === "boolean" || column.values !== undefined) {
    return null;
  }
  const names = [...new Set([toSnakeCase(column.name), toSnakeCase(column.sqlName)])];
  const isText = !["integer", "number", "bigint", "decimal", "timestamp"].includes(column.kind);
  const signsIn =
    table !== undefined &&
    [table.exportName, table.sqlName].some((name) => SIGN_IN_TABLE_PATTERN.test(toSnakeCase(name)));
  if (isText && signsIn && SIGN_IN_VALUE_PATTERN.test(toSnakeCase(column.name))) {
    return "credential";
  }
  if (names.some((name) => ABOUT_A_VALUE_PATTERN.test(name)) && !names.some((name) => PRIVATE_ID_PATTERN.test(name))) {
    return null;
  }
  if (names.every((name) => HARMLESS_HASH_PATTERN.test(name))) {
    return null;
  }
  const connects =
    table !== undefined && [table.exportName, table.sqlName].some((name) => CONNECTION_TABLE_PATTERN.test(toSnakeCase(name)));
  if (
    column.kind === "opaque" &&
    names.some((name) => CONNECTION_CONFIG_PATTERN.test(name) || (connects && /^(?:config|configuration)$/.test(name)))
  ) {
    return "credential";
  }
  if (isText && names.some((name) => CREDENTIAL_PATTERN.test(name))) {
    return "credential";
  }
  return classifyByName(column) ?? (isText && names.some((name) => PERSONAL_PATTERN.test(name)) ? "sensitive" : null);
}
