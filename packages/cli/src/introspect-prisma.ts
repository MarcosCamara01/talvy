import type { ProjectFile } from "./source.js";
import type {
  IntrospectedColumn,
  IntrospectedColumnKind,
  IntrospectedRelation,
  IntrospectedTable,
} from "./types.js";

const PRISMA_SCALAR_KINDS: ReadonlyMap<string, IntrospectedColumnKind> = new Map([
  ["String", "string"],
  ["Int", "integer"],
  ["BigInt", "bigint"],
  ["Float", "number"],
  ["Decimal", "decimal"],
  ["Boolean", "boolean"],
  ["DateTime", "timestamp"],
  ["Json", "opaque"],
  ["Bytes", "opaque"],
  // Unsupported("...") columns aren't part of the client.
]);

interface ParsedPrismaField {
  readonly name: string;
  readonly rawType: string;
  readonly baseType: string;
  readonly isArray: boolean;
  readonly nullable: boolean;
  readonly isId: boolean;
  readonly sqlName: string;
  /** The database type of `@db.Uuid` and the like. */
  readonly nativeType: string | null;
  readonly relationName?: string;
  readonly relationFields?: readonly string[];
  readonly relationReferences?: readonly string[];
}

interface ParsedPrismaModel {
  readonly sourceFile: string;
  readonly name: string;
  readonly sqlName: string;
  readonly fields: readonly ParsedPrismaField[];
}

function stripPrismaComments(source: string): string {
  let out = "";
  let inString = false;
  let inLineComment = false;
  let inBlockComment = false;

  for (let i = 0; i < source.length; i += 1) {
    const ch = source[i] ?? "";
    const next = source[i + 1] ?? "";

    if (inLineComment) {
      if (ch === "\n") {
        inLineComment = false;
        out += "\n";
      }
      continue;
    }

    if (inBlockComment) {
      if (ch === "*" && next === "/") {
        inBlockComment = false;
        i += 1;
      } else if (ch === "\n") {
        out += "\n";
      }
      continue;
    }

    if (inString) {
      out += ch;
      if (ch === "\\" && i + 1 < source.length) {
        out += next;
        i += 1;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }

    if (ch === '"') {
      inString = true;
      out += ch;
      continue;
    }

    if (ch === "/" && next === "/") {
      inLineComment = true;
      i += 1;
      continue;
    }

    if (ch === "/" && next === "*") {
      inBlockComment = true;
      i += 1;
      continue;
    }

    out += ch;
  }

  return out;
}

function extractPrismaDatasourceProvider(source: string): string | undefined {
  const dsMatch = /\bdatasource\s+[A-Za-z_][A-Za-z0-9_]*\s*\{([^}]*)\}/m.exec(source);
  if (dsMatch?.[1] === undefined) {
    return undefined;
  }
  const providerMatch = /\bprovider\s*=\s*"([^"]+)"/.exec(dsMatch[1]);
  return providerMatch?.[1];
}

function extractBraceBlocks(
  source: string,
  keyword: "model" | "enum",
): ReadonlyArray<{ readonly name: string; readonly body: string }> {
  const blocks: Array<{ readonly name: string; readonly body: string }> = [];
  const headerPattern = new RegExp(`\\b${keyword}\\s+([A-Za-z_][A-Za-z0-9_]*)\\s*\\{`, "g");

  for (
    let match = headerPattern.exec(source);
    match !== null;
    match = headerPattern.exec(source)
  ) {
    const name = match[1];
    if (name === undefined) {
      continue;
    }
    const openBraceIndex = match.index + match[0].length - 1;
    let depth = 1;
    let inString = false;
    let endIndex = -1;

    for (let i = openBraceIndex + 1; i < source.length; i += 1) {
      const ch = source[i] ?? "";
      if (inString) {
        if (ch === "\\") {
          i += 1;
        } else if (ch === '"') {
          inString = false;
        }
        continue;
      }
      if (ch === '"') {
        inString = true;
        continue;
      }
      if (ch === "{") {
        depth += 1;
      } else if (ch === "}") {
        depth -= 1;
        if (depth === 0) {
          endIndex = i;
          break;
        }
      }
    }

    if (endIndex > openBraceIndex) {
      blocks.push({
        name,
        body: source.slice(openBraceIndex + 1, endIndex),
      });
      headerPattern.lastIndex = endIndex + 1;
    }
  }

  return blocks;
}

function extractMapAttribute(attributes: string): string | null {
  const match = /@map\(\s*(?:name\s*:\s*)?"([^"]+)"\s*\)/.exec(attributes);
  return match?.[1] ?? null;
}

function extractModelMapAttribute(body: string): string | null {
  const match = /@@map\(\s*(?:name\s*:\s*)?"([^"]+)"\s*\)/.exec(body);
  return match?.[1] ?? null;
}

function parseListAttribute(
  relationBody: string,
  key: "fields" | "references",
): readonly string[] | undefined {
  const pattern = new RegExp(`${key}\\s*:\\s*\\[([^\\]]+)\\]`);
  const match = pattern.exec(relationBody);
  if (match?.[1] === undefined) {
    return undefined;
  }
  const items = match[1]
    .split(",")
    .map((item) => item.trim())
    .filter((item) => item.length > 0);
  return items.length > 0 ? items : undefined;
}

function parseRelationAttribute(attributes: string): {
  readonly relationName?: string;
  readonly relationFields?: readonly string[];
  readonly relationReferences?: readonly string[];
} {
  const match = /@relation\(([^)]*)\)/.exec(attributes);
  if (match?.[1] === undefined) {
    return {};
  }

  const body = match[1];
  const explicitNameMatch =
    /(?:^|,)\s*name\s*:\s*"([^"]+)"|^\s*"([^"]+)"/.exec(body);
  const relationName = explicitNameMatch?.[1] ?? explicitNameMatch?.[2];
  const relationFields = parseListAttribute(body, "fields");
  const relationReferences = parseListAttribute(body, "references");

  return {
    ...(relationName !== undefined ? { relationName } : {}),
    ...(relationFields !== undefined ? { relationFields } : {}),
    ...(relationReferences !== undefined ? { relationReferences } : {}),
  };
}

/** Null when a value has another name in the database, because not every Prisma version returns the same one. */
function parseEnumValues(body: string): readonly string[] | null {
  const lines = body
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !line.startsWith("@@"));
  return lines.some((line) => line.includes("@map")) ? null : lines;
}

function parsePrismaModels(sourceFile: string, cleaned: string): readonly ParsedPrismaModel[] {
  const models: ParsedPrismaModel[] = [];

  for (const block of extractBraceBlocks(cleaned, "model")) {
    const modelName = block.name;
    const body = block.body;

    const sqlName = extractModelMapAttribute(body) ?? modelName;
    const fields: ParsedPrismaField[] = [];

    // Join multi-line attribute continuations (e.g. wrapped @relation(...)) onto their field line.
    const logicalLines: string[] = [];
    let parenDepth = 0;
    for (const rawLine of body.split(/\r?\n/)) {
      const trimmed = rawLine.trim();
      if (trimmed.length === 0) {
        continue;
      }
      if (parenDepth > 0 && logicalLines.length > 0) {
        logicalLines[logicalLines.length - 1] = `${logicalLines[logicalLines.length - 1]} ${trimmed}`;
      } else {
        logicalLines.push(trimmed);
      }
      for (const ch of trimmed) {
        if (ch === "(") parenDepth += 1;
        else if (ch === ")" && parenDepth > 0) parenDepth -= 1;
      }
    }

    for (const line of logicalLines) {
      if (line.length === 0 || line.startsWith("@@")) {
        continue;
      }

      const fieldMatch = /^([A-Za-z_][A-Za-z0-9_]*)\s+([A-Za-z_][A-Za-z0-9_]*(\[\]|\?)?)(.*)$/.exec(
        line,
      );
      if (fieldMatch === null) {
        continue;
      }

      const fieldName = fieldMatch[1];
      const rawType = fieldMatch[2];
      const attributes = fieldMatch[4] ?? "";
      if (fieldName === undefined || rawType === undefined) {
        continue;
      }

      const isArray = rawType.endsWith("[]");
      const nullable = rawType.endsWith("?");
      const baseType = isArray
        ? rawType.slice(0, -2)
        : nullable
          ? rawType.slice(0, -1)
          : rawType;

      const isId = /(?:^|\s)@id(?:\b|\()/.test(attributes);
      const mappedSqlName = extractMapAttribute(attributes) ?? fieldName;
      const relationInfo = parseRelationAttribute(attributes);

      fields.push({
        name: fieldName,
        rawType,
        baseType,
        isArray,
        nullable,
        isId,
        sqlName: mappedSqlName,
        nativeType: /@db\.(\w+)/.exec(attributes)?.[1] ?? null,
        ...relationInfo,
      });
    }

    models.push({
      sourceFile,
      name: modelName,
      sqlName,
      fields,
    });
  }

  return models;
}

/** Text that PostgreSQL doesn't store as text. */
const UNSEARCHABLE_NATIVE_TYPES: ReadonlySet<string | null> = new Set(["Inet", "Xml", "Bit", "VarBit"]);

/** Null for a type that isn't part of the client. */
function readColumnType(
  field: ParsedPrismaField,
  enums: ReadonlyMap<string, readonly string[] | null>,
): Pick<IntrospectedColumn, "kind" | "values"> | null {
  const kind = PRISMA_SCALAR_KINDS.get(field.baseType);
  const values = enums.get(field.baseType);
  if (kind === undefined && values === undefined) {
    return null;
  }
  if (field.isArray) {
    return { kind: "opaque" };
  }
  if (kind === undefined) {
    return values === undefined || values === null ? { kind: "label" } : { kind: "string", values };
  }
  if (kind !== "string") {
    return { kind };
  }
  return { kind: field.nativeType === "Uuid" ? "uuid" : UNSEARCHABLE_NATIVE_TYPES.has(field.nativeType) ? "label" : kind };
}

interface ResolvedForeignKey {
  readonly childModel: string;
  readonly parentModel: string;
  readonly childFkField: string;
  readonly parentPkField: string;
  readonly isComposite: boolean;
  readonly relationName?: string;
}

function resolveForeignKey(model: ParsedPrismaModel, field: ParsedPrismaField): ResolvedForeignKey | null {
  const childFkField = field.relationFields?.[0];
  const parentPkField = field.relationReferences?.[0];
  return childFkField === undefined || parentPkField === undefined
    ? null
    : {
        childModel: model.name,
        parentModel: field.baseType,
        childFkField,
        parentPkField,
        isComposite: (field.relationFields?.length ?? 0) > 1,
        ...(field.relationName !== undefined ? { relationName: field.relationName } : {}),
      };
}

export function introspectPrismaSource(
  sourceFilePath: string,
  sourceText: string,
): readonly IntrospectedTable[] {
  return introspectPrismaSchema([{ path: sourceFilePath, text: sourceText }]);
}

/** Each declaration keeps its own location. Types and foreign keys can refer to any file in the schema. */
export function introspectPrismaSchema(files: readonly ProjectFile[]): readonly IntrospectedTable[] {
  const models: ParsedPrismaModel[] = [];
  const enums = new Map<string, readonly string[] | null>();
  let prismaProvider: string | undefined;
  for (const { path, text } of files) {
    const source = stripPrismaComments(text);
    prismaProvider ??= extractPrismaDatasourceProvider(source);
    for (const block of extractBraceBlocks(source, "enum")) {
      enums.set(block.name, parseEnumValues(block.body));
    }
    models.push(...parsePrismaModels(path, source));
  }
  const modelNames = new Set(models.map((model) => model.name));
  const foreignKeys = models.flatMap((model) =>
    model.fields
      .filter((field) => modelNames.has(field.baseType) && !field.isArray)
      .map((field) => resolveForeignKey(model, field))
      .filter((key) => key !== null),
  );

  return models.map((model): IntrospectedTable => {
    const columns: IntrospectedColumn[] = [];
    const relations: IntrospectedRelation[] = [];
    const primaryKeyField = model.fields.find((field) => field.isId)?.name ?? "id";

    for (const field of model.fields) {
      if (modelNames.has(field.baseType)) {
        const key = field.isArray
          ? foreignKeys.find(
              (item) =>
                item.childModel === field.baseType &&
                item.parentModel === model.name &&
                (field.relationName === undefined || item.relationName === field.relationName),
            )
          : resolveForeignKey(model, field);
        if (field.isArray) {
          relations.push({
            name: field.name,
            targetTable: field.baseType,
            localKey: key?.parentPkField ?? primaryKeyField,
            targetKey: key?.childFkField ?? `${model.name.toLowerCase()}Id`,
            cardinality: "many",
            lazy: true,
            // Without a key, Prisma keeps a many-to-many relation in a table of its own.
            ...(key === undefined || key?.isComposite === true ? { isUnsupported: true } : {}),
          });
        } else if (key !== null && key !== undefined) {
          relations.push({
            name: field.name,
            targetTable: field.baseType,
            localKey: key.childFkField,
            targetKey: key.parentPkField,
            cardinality: "one",
            lazy: false,
            ...(key.isComposite ? { isUnsupported: true } : {}),
          });
        }
        continue;
      }

      const type = readColumnType(field, enums);
      if (type === null) {
        continue;
      }
      const key = foreignKeys.find((item) => item.childModel === model.name && item.childFkField === field.name);
      columns.push({
        name: field.name,
        sqlName: field.sqlName,
        ...type,
        isPrimaryKey: field.isId,
        nullable: field.nullable,
        ...(key !== undefined ? { references: { table: key.parentModel, column: key.parentPkField } } : {}),
      });
    }

    return {
      exportName: model.name,
      sqlName: model.sqlName,
      sourceFile: model.sourceFile,
      orm: "prisma",
      dialect: "prisma",
      ...(prismaProvider !== undefined ? { prismaProvider } : {}),
      columns,
      relations,
    };
  });
}
