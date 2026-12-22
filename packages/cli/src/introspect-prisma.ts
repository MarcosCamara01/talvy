import { readFileSync } from "node:fs";
import type {
  IntrospectedColumn,
  IntrospectedColumnKind,
  IntrospectedColumnReference,
  IntrospectedRelation,
  IntrospectedTable,
} from "./types.js";

const PRISMA_SCALAR_KINDS: Readonly<Record<string, IntrospectedColumnKind>> = {
  String: "string",
  Int: "integer",
  BigInt: "integer",
  Float: "number",
  Decimal: "number",
  Boolean: "boolean",
  DateTime: "string",
  Json: "string",
  Bytes: "string",
};

interface ParsedPrismaField {
  readonly name: string;
  readonly rawType: string;
  readonly baseType: string;
  readonly isArray: boolean;
  readonly nullable: boolean;
  readonly isId: boolean;
  readonly sqlName: string;
  readonly relationName?: string;
  readonly relationFields?: readonly string[];
  readonly relationReferences?: readonly string[];
}

interface ParsedPrismaModel {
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
  const match = /@map\(\s*"([^"]+)"\s*\)/.exec(attributes);
  return match?.[1] ?? null;
}

function extractModelMapAttribute(body: string): string | null {
  const match = /@@map\(\s*"([^"]+)"\s*\)/.exec(body);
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
    /(?:name\s*:\s*)?"([^"]+)"/.exec(body);
  const relationName = explicitNameMatch?.[1];
  const relationFields = parseListAttribute(body, "fields");
  const relationReferences = parseListAttribute(body, "references");

  return {
    ...(relationName !== undefined ? { relationName } : {}),
    ...(relationFields !== undefined ? { relationFields } : {}),
    ...(relationReferences !== undefined ? { relationReferences } : {}),
  };
}

function parsePrismaModels(source: string): {
  readonly models: readonly ParsedPrismaModel[];
  readonly enumNames: ReadonlySet<string>;
} {
  const cleaned = stripPrismaComments(source);
  const enumNames = new Set<string>(
    extractBraceBlocks(cleaned, "enum").map((block) => block.name),
  );

  const models: ParsedPrismaModel[] = [];

  for (const block of extractBraceBlocks(cleaned, "model")) {
    const modelName = block.name;
    const body = block.body;

    const sqlName = extractModelMapAttribute(body) ?? modelName;
    const fields: ParsedPrismaField[] = [];

    for (const rawLine of body.split(/\r?\n/)) {
      const line = rawLine.trim();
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
        ...relationInfo,
      });
    }

    models.push({
      name: modelName,
      sqlName,
      fields,
    });
  }

  return { models, enumNames };
}

interface ResolvedForeignKey {
  readonly childModel: string;
  readonly parentModel: string;
  readonly childFkField: string;
  readonly parentPkField: string;
  readonly relationName?: string;
}

export function introspectPrismaSource(
  sourceFilePath: string,
  sourceText: string,
): readonly IntrospectedTable[] {
  const prismaProvider = extractPrismaDatasourceProvider(
    stripPrismaComments(sourceText),
  );
  const { models, enumNames } = parsePrismaModels(sourceText);
  const modelByName = new Map<string, ParsedPrismaModel>();
  for (const model of models) {
    modelByName.set(model.name, model);
  }

  const fkIndex: ResolvedForeignKey[] = [];
  const columnRefsByModel = new Map<string, Map<string, IntrospectedColumnReference>>();

  for (const model of models) {
    const colRefs = new Map<string, IntrospectedColumnReference>();
    columnRefsByModel.set(model.name, colRefs);

    for (const field of model.fields) {
      if (!modelByName.has(field.baseType) || field.isArray) {
        continue;
      }
      const fkCol = field.relationFields?.[0];
      const pkCol = field.relationReferences?.[0];
      if (fkCol !== undefined && pkCol !== undefined) {
        colRefs.set(fkCol, {
          table: field.baseType,
          column: pkCol,
        });
        fkIndex.push({
          childModel: model.name,
          parentModel: field.baseType,
          childFkField: fkCol,
          parentPkField: pkCol,
          ...(field.relationName !== undefined ? { relationName: field.relationName } : {}),
        });
      }
    }
  }

  const tables: IntrospectedTable[] = [];

  for (const model of models) {
    const colRefs = columnRefsByModel.get(model.name);
    const columns: IntrospectedColumn[] = [];
    const relations: IntrospectedRelation[] = [];
    const primaryKeyField = model.fields.find((field) => field.isId)?.name ?? "id";

    for (const field of model.fields) {
      if (modelByName.has(field.baseType)) {
        if (field.isArray) {
          const matchedFk = fkIndex.find(
            (fk) =>
              fk.childModel === field.baseType &&
              fk.parentModel === model.name &&
              (field.relationName === undefined || fk.relationName === field.relationName),
          );

          relations.push({
            name: field.name,
            targetTable: field.baseType,
            localKey: matchedFk?.parentPkField ?? primaryKeyField,
            targetKey: matchedFk?.childFkField ?? `${model.name.toLowerCase()}Id`,
            cardinality: "many",
            lazy: true,
          });
        } else {
          const fkCol = field.relationFields?.[0];
          const pkCol = field.relationReferences?.[0];
          if (fkCol !== undefined && pkCol !== undefined) {
            relations.push({
              name: field.name,
              targetTable: field.baseType,
              localKey: fkCol,
              targetKey: pkCol,
              cardinality: "one",
              lazy: false,
            });
          }
        }
        continue;
      }

      const scalarKind = Object.prototype.hasOwnProperty.call(
        PRISMA_SCALAR_KINDS,
        field.baseType,
      )
        ? PRISMA_SCALAR_KINDS[field.baseType]
        : enumNames.has(field.baseType)
          ? "string"
          : undefined;

      if (scalarKind === undefined) {
        continue;
      }

      const ref = colRefs?.get(field.name);
      columns.push({
        name: field.name,
        sqlName: field.sqlName,
        kind: scalarKind,
        isPrimaryKey: field.isId,
        nullable: field.nullable,
        ...(ref !== undefined ? { references: ref } : {}),
      });
    }

    tables.push({
      exportName: model.name,
      sqlName: model.sqlName,
      sourceFile: sourceFilePath,
      orm: "prisma",
      dialect: "prisma",
      ...(prismaProvider !== undefined ? { prismaProvider } : {}),
      columns,
      relations,
    });
  }

  return tables;
}

export function introspectPrismaFile(
  filePath: string,
): readonly IntrospectedTable[] {
  const sourceText = readFileSync(filePath, "utf8");
  return introspectPrismaSource(filePath, sourceText);
}
