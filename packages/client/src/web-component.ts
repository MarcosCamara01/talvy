import {
  ROW_ACTIONS_KEY,
  cardDescriptorSchema,
  isActionAvailable,
  talvyDiscoveryActionSchema,
  type CardDescriptor,
  type EntityId,
  type TalvyDiscoveryAction,
  type TalvyTelemetry,
} from "@talvy/core/client";
import { z } from "zod";
import { createCardController, type CardController } from "./controller.js";
import { isReservedKey, parseUrlSafe } from "./input.js";
import { createMcpAppTransport } from "./mcp-bridge.js";
import {
  getTalvyView,
  subscribeTalvyViews,
  type TalvyCardViewProps,
} from "./registry.js";
import { createTalvyClient, type TalvyClient } from "./rpc.js";

export interface TalvyCardChangeDetail {
  readonly card: CardDescriptor;
}

export interface TalvyTelemetryEventDetail {
  readonly telemetry: TalvyTelemetry;
}

export interface TalvyCardElementInstance extends HTMLElement {
  card: CardDescriptor | null;
  client: TalvyClient | null;
  endpoint: string;
  entity: string;
  actions: readonly TalvyDiscoveryAction[] | null;
  webMcpDeclarative: boolean;
  approvalBaseUrl: string | null;
  inlineConfirm: boolean;
  targetOrigin: string | null;
}

type TalvyTransportMode = "http" | "mcp-app";

const DEFAULT_ENDPOINT = "/api/talvy";
const DEFAULT_TAG_NAME = "talvy-card";
const DEFAULT_APPROVAL_BASE_URL = "/approvals";
const CONTROL_CHAR_PATTERN = /[\u0000-\u001f\u007f]/;
const actionsAttributeSchema = z.array(talvyDiscoveryActionSchema);

const DEFAULT_STYLES = `
:host {
  display: block;
  font-family: ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
  color: #111827;
}
.talvy-card {
  border: 1px solid #e5e7eb;
  border-radius: 10px;
  background: #ffffff;
  overflow: hidden;
}
.talvy-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 12px 16px;
  border-bottom: 1px solid #e5e7eb;
  background: #f9fafb;
}
.talvy-title {
  margin: 0;
  font-size: 14px;
  font-weight: 600;
  text-transform: capitalize;
}
.talvy-meta {
  display: flex;
  align-items: center;
  gap: 10px;
  font-size: 12px;
  color: #4b5563;
}
.talvy-busy {
  font-size: 12px;
  font-weight: 500;
  color: #2563eb;
}
.talvy-error {
  padding: 10px 16px;
  background: #fef2f2;
  color: #b91c1c;
  font-size: 13px;
  border-bottom: 1px solid #fecaca;
}
.talvy-confirmation {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 12px;
  padding: 12px 16px;
  background: #fffbeb;
  border-bottom: 1px solid #fde68a;
  font-size: 13px;
  color: #92400e;
}
.talvy-approval-link {
  color: #1d4ed8;
  font-weight: 500;
  text-decoration: underline;
}
.talvy-confirm-btn {
  padding: 6px 12px;
  border: none;
  border-radius: 6px;
  background: #111827;
  color: #ffffff;
  font-size: 12px;
  font-weight: 600;
  cursor: pointer;
}
.talvy-confirm-btn:disabled {
  opacity: 0.55;
  cursor: not-allowed;
}
.talvy-table-wrap {
  overflow-x: auto;
}
.talvy-table {
  width: 100%;
  border-collapse: collapse;
  font-size: 13px;
}
.talvy-table th,
.talvy-table td {
  text-align: left;
  padding: 8px 12px;
  border-bottom: 1px solid #f3f4f6;
  vertical-align: middle;
}
.talvy-table th {
  font-size: 11px;
  font-weight: 600;
  text-transform: uppercase;
  letter-spacing: 0.03em;
  color: #6b7280;
}
.talvy-actions-cell {
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.talvy-action-form {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
}
.talvy-param-group {
  display: inline-flex;
  align-items: center;
  gap: 4px;
}
.talvy-param-label {
  font-size: 11px;
  color: #4b5563;
}
.talvy-param-input {
  padding: 4px 8px;
  border: 1px solid #d1d5db;
  border-radius: 6px;
  font-size: 12px;
  color: #111827;
  background: #ffffff;
}
.talvy-action-submit {
  padding: 5px 10px;
  border: 1px solid #d1d5db;
  border-radius: 6px;
  background: #111827;
  color: #ffffff;
  font-size: 12px;
  font-weight: 500;
  cursor: pointer;
}
.talvy-action-submit:disabled {
  opacity: 0.55;
  cursor: not-allowed;
}
.talvy-action-note {
  font-size: 11px;
  color: #92400e;
}
.talvy-empty {
  margin: 0;
  padding: 16px;
  font-size: 13px;
  color: #6b7280;
}
`;

interface DefaultCardRenderOptions {
  readonly actions: readonly TalvyDiscoveryAction[];
  readonly webMcpDeclarative: boolean;
  readonly approvalBaseUrl: string | null;
  readonly inlineConfirm: boolean;
}

function isPlainRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function stripBidiControls(value: string): string {
  return value.replace(/\p{Bidi_Control}/gu, "");
}

function hashTokenParts(parts: readonly string[]): string {
  let hash = 0x811c9dc5;
  const text = parts.join("\0");
  for (let i = 0; i < text.length; i += 1) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(36).padStart(7, "0").slice(0, 7);
}

function sanitizeToolToken(raw: string): string {
  const token = raw.replace(/[^A-Za-z0-9_]/g, "_").replace(/_+/g, "_").replace(/^_|_$/g, "");
  return token === "" ? "item" : token;
}

function buildUniqueToolName(
  rawParts: readonly string[],
  baseCounts: ReadonlyMap<string, number>,
  usedNames: Set<string>,
): string {
  const sanitizedParts = rawParts.map((part) => sanitizeToolToken(part));
  const base = sanitizedParts.join("_");
  const isExact = rawParts.every((part, index) => part === sanitizedParts[index]);
  let candidate =
    (baseCounts.get(base) ?? 0) > 1 && !isExact
      ? `${base}_${hashTokenParts(rawParts)}`
      : base;
  if (usedNames.has(candidate)) {
    const hashed = `${base}_${hashTokenParts(rawParts)}`;
    candidate = usedNames.has(hashed) ? candidate : hashed;
  }
  let suffix = 2;
  const stem = candidate;
  while (usedNames.has(candidate)) {
    candidate = `${stem}_${suffix}`;
    suffix += 1;
  }
  usedNames.add(candidate);
  return candidate;
}

function toSafeApprovalHref(raw: string, doc: Document): string | null {
  const value = raw.trim();
  if (CONTROL_CHAR_PATTERN.test(value) || value.includes("\\") || value.startsWith("//")) {
    return null;
  }
  const parsed = value.startsWith("/") ? parseUrlSafe(value, doc.baseURI) : parseUrlSafe(value);
  if (!parsed || !["http:", "https:"].includes(parsed.protocol) ||
      parsed.username || parsed.password || parsed.origin !== doc.location?.origin) {
    return null;
  }
  return value.startsWith("/") ? value : parsed.href;
}

function formatCellValue(value: unknown): string {
  if (value === null || value === undefined) {
    return "";
  }
  if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
    return String(value);
  }
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

function collectColumns(rows: readonly Record<string, unknown>[]): string[] {
  const seen = new Set<string>([ROW_ACTIONS_KEY]);
  const columns: string[] = [];
  for (const row of rows) {
    for (const key of Object.keys(row)) {
      if (!seen.has(key)) {
        seen.add(key);
        columns.push(key);
      }
    }
  }
  return columns;
}

function resolveRowId(
  row: Readonly<Record<string, unknown>>,
  ids: readonly EntityId[],
  rowIndex: number,
): EntityId | undefined {
  const indexed = ids[rowIndex];
  if (indexed !== undefined) {
    return indexed;
  }
  const candidate = row["id"];
  return typeof candidate === "string" || typeof candidate === "number" ? candidate : undefined;
}

interface ActionParamField {
  readonly name: string;
  readonly label: string;
  readonly description: string;
  readonly required: boolean;
  readonly schema: Readonly<Record<string, unknown>>;
}

function extractActionParamFields(action: TalvyDiscoveryAction): readonly ActionParamField[] {
  const props = isPlainRecord(action.paramsSchema["properties"])
    ? action.paramsSchema["properties"]
    : {};
  const requiredSet = new Set(
    Array.isArray(action.paramsSchema["required"])
      ? action.paramsSchema["required"].filter((entry): entry is string => typeof entry === "string")
      : [],
  );

  const fields: ActionParamField[] = [];
  for (const [name, rawSchema] of Object.entries(props)) {
    if (isReservedKey(name)) {
      continue;
    }
    const schema = isPlainRecord(rawSchema) ? rawSchema : {};
    const title = typeof schema["title"] === "string" ? stripBidiControls(schema["title"]) : name;
    const description =
      typeof schema["description"] === "string"
        ? stripBidiControls(schema["description"])
        : title;
    fields.push({
      name,
      label: title,
      description,
      required: requiredSet.has(name),
      schema,
    });
  }
  return fields;
}

interface BoundParamControl {
  readonly field: ActionParamField;
  readonly element: HTMLInputElement | HTMLSelectElement;
}

function readParamValue(control: BoundParamControl): unknown {
  const { field, element } = control;
  if (element instanceof HTMLSelectElement) {
    const raw = element.value;
    if (raw === "" && !field.required) {
      return undefined;
    }
    const enumValues = Array.isArray(field.schema["enum"]) ? field.schema["enum"] : [];
    const matched = enumValues.find((candidate) => String(candidate) === raw);
    return matched !== undefined ? matched : raw;
  }

  if (element.type === "checkbox") {
    return element.checked;
  }

  const raw = element.value.trim();
  if (raw === "" && !field.required) {
    return undefined;
  }

  const schemaType = field.schema["type"];
  if (schemaType === "integer" || schemaType === "number") {
    if (raw === "") {
      return undefined;
    }
    const parsed = Number(raw);
    return Number.isFinite(parsed) ? parsed : raw;
  }

  return raw;
}

function buildActionFormElement(
  doc: Document,
  props: TalvyCardViewProps,
  action: TalvyDiscoveryAction,
  rowId: EntityId | undefined,
  rowIndex: number,
  webMcpDeclarative: boolean,
  cleanups: Array<() => void>,
  toolNameCounts: ReadonlyMap<string, number>,
  usedToolNames: Set<string>,
  usedInputIds: Set<string>,
): HTMLFormElement {
  const entityName = stripBidiControls(props.card.entity);
  const actionLabel = stripBidiControls(action.name);
  const rowSuffix = rowId !== undefined ? ` for ${stripBidiControls(String(rowId))}` : "";

  const form = doc.createElement("form");
  form.className = "talvy-action-form";
  form.setAttribute("data-talvy-action-form", action.name);
  if (rowId !== undefined) {
    form.setAttribute("data-talvy-row-id", String(rowId));
  }
  form.setAttribute("aria-label", `${actionLabel}${rowSuffix}`);

  if (webMcpDeclarative) {
    const rawParts = [
      entityName,
      action.name,
      ...(rowId !== undefined ? [String(rowId)] : []),
    ];
    form.setAttribute("toolname", buildUniqueToolName(rawParts, toolNameCounts, usedToolNames));
    const baseDescription =
      action.description !== undefined && action.description.trim() !== ""
        ? stripBidiControls(action.description.trim())
        : `Execute ${actionLabel}`;
    const approvalHint =
      action.risk === "irreversible" ? " Requires human approval." : "";
    form.setAttribute("tooldescription", `${baseDescription}${rowSuffix}.${approvalHint}`);
  }

  const paramFields = extractActionParamFields(action);
  const paramBaseCounts = new Map<string, number>();
  for (const field of paramFields) {
    const baseId = `talvy-${sanitizeToolToken(entityName)}-${sanitizeToolToken(action.name)}-${rowIndex}-${sanitizeToolToken(field.name)}`;
    paramBaseCounts.set(baseId, (paramBaseCounts.get(baseId) ?? 0) + 1);
  }
  const boundControls: BoundParamControl[] = [];

  for (const field of paramFields) {
    const group = doc.createElement("span");
    group.className = "talvy-param-group";

    const sanitizedFieldToken = sanitizeToolToken(field.name);
    const baseInputId = `talvy-${sanitizeToolToken(entityName)}-${sanitizeToolToken(action.name)}-${rowIndex}-${sanitizedFieldToken}`;
    let inputId =
      (paramBaseCounts.get(baseInputId) ?? 0) > 1 && field.name !== sanitizedFieldToken
        ? `${baseInputId}-${hashTokenParts([entityName, action.name, String(rowIndex), field.name])}`
        : baseInputId;
    let idSuffix = 2;
    const idStem = inputId;
    while (usedInputIds.has(inputId)) {
      inputId = `${idStem}-${idSuffix}`;
      idSuffix += 1;
    }
    usedInputIds.add(inputId);
    const label = doc.createElement("label");
    label.className = "talvy-param-label";
    label.setAttribute("for", inputId);
    label.textContent = field.label;

    let control: HTMLInputElement | HTMLSelectElement;
    const enumValues = Array.isArray(field.schema["enum"]) ? field.schema["enum"] : null;

    if (enumValues !== null && enumValues.length > 0) {
      const select = doc.createElement("select");
      select.className = "talvy-param-input";
      if (!field.required) {
        const blank = doc.createElement("option");
        blank.value = "";
        blank.textContent = "";
        select.appendChild(blank);
      }
      for (const optionValue of enumValues) {
        const opt = doc.createElement("option");
        opt.value = String(optionValue);
        opt.textContent = stripBidiControls(String(optionValue));
        select.appendChild(opt);
      }
      control = select;
    } else {
      const input = doc.createElement("input");
      input.className = "talvy-param-input";
      const schemaType = field.schema["type"];
      if (schemaType === "boolean") {
        input.type = "checkbox";
      } else if (schemaType === "integer" || schemaType === "number") {
        input.type = "number";
        input.step = schemaType === "integer" ? "1" : "any";
        if (typeof field.schema["minimum"] === "number") {
          input.min = String(field.schema["minimum"]);
        }
        if (typeof field.schema["maximum"] === "number") {
          input.max = String(field.schema["maximum"]);
        }
      } else {
        input.type = "text";
        input.placeholder = field.label;
      }
      control = input;
    }

    control.id = inputId;
    // HTML requires a required checkbox to be checked, but false is a valid boolean.
    control.required = field.required && control.type !== "checkbox";
    control.disabled = props.busy;
    control.setAttribute("aria-label", `${field.label}${rowSuffix}`);
    if (webMcpDeclarative) {
      control.setAttribute("toolparamdescription", `${field.description}${rowSuffix}`);
    }

    group.appendChild(label);
    group.appendChild(control);
    form.appendChild(group);
    boundControls.push({ field, element: control });
  }

  const submitBtn = doc.createElement("button");
  submitBtn.type = "submit";
  submitBtn.className = "talvy-action-submit";
  submitBtn.disabled = props.busy;
  submitBtn.textContent =
    rowId !== undefined ? `${actionLabel} ${stripBidiControls(String(rowId))}` : actionLabel;
  form.appendChild(submitBtn);

  if (action.risk === "irreversible") {
    const noteEl = doc.createElement("span");
    noteEl.className = "talvy-action-note";
    noteEl.setAttribute("data-talvy-irreversible-note", "true");
    noteEl.textContent =
      "Irreversible action: requires human approval. Submitting stages a request for separate human sign-off.";
    form.appendChild(noteEl);
  }

  const handleSubmit = (event: Event): void => {
    event.preventDefault();
    const params: Record<string, unknown> = {};
    for (const bound of boundControls) {
      const value = readParamValue(bound);
      if (value !== undefined) {
        params[bound.field.name] = value;
      }
    }
    void props
      .runAction(action.name, {
        ...(rowId !== undefined ? { ids: [rowId] } : {}),
        ...(Object.keys(params).length > 0 ? { params } : {}),
      })
      .catch(() => {
        // Controller snapshot surfaces the error state in the card view.
      });
  };

  form.addEventListener("submit", handleSubmit);
  cleanups.push(form.removeEventListener.bind(form, "submit", handleSubmit));

  // Named controls can shadow methods on HTMLFormElement.
  for (const { element, field } of boundControls) element.name = field.name;

  return form;
}

function renderDefaultCardView(
  container: HTMLElement,
  props: TalvyCardViewProps,
  options: DefaultCardRenderOptions,
): () => void {
  const doc = container.ownerDocument;
  const cleanups: Array<() => void> = [];

  container.replaceChildren();

  const cardEl = doc.createElement("section");
  cardEl.className = "talvy-card";
  cardEl.setAttribute("data-talvy-entity", props.card.entity);

  const headerEl = doc.createElement("header");
  headerEl.className = "talvy-header";

  const titleEl = doc.createElement("h3");
  titleEl.className = "talvy-title";
  titleEl.textContent = stripBidiControls(props.card.entity);
  headerEl.appendChild(titleEl);

  const metaEl = doc.createElement("div");
  metaEl.className = "talvy-meta";

  const countEl = doc.createElement("span");
  countEl.setAttribute("data-talvy-count", String(props.card.count));
  countEl.textContent = `${props.card.count} ${props.card.count === 1 ? "item" : "items"}`;
  metaEl.appendChild(countEl);

  if (props.card.total !== null) {
    const totalEl = doc.createElement("span");
    totalEl.setAttribute("data-talvy-total", String(props.card.total));
    totalEl.textContent = `Total: ${props.card.total}`;
    metaEl.appendChild(totalEl);
  }

  if (props.busy) {
    const busyEl = doc.createElement("span");
    busyEl.className = "talvy-busy";
    busyEl.setAttribute("data-talvy-busy", "true");
    busyEl.textContent = "Loading...";
    metaEl.appendChild(busyEl);
  }

  headerEl.appendChild(metaEl);
  cardEl.appendChild(headerEl);

  if (props.error !== null) {
    const errorEl = doc.createElement("div");
    errorEl.className = "talvy-error";
    errorEl.setAttribute("role", "alert");
    errorEl.setAttribute("data-talvy-error", "true");
    errorEl.textContent = props.error;
    cardEl.appendChild(errorEl);
  }

  const pending = props.card.pendingConfirmation;
  if (pending !== undefined) {
    const confirmBar = doc.createElement("div");
    confirmBar.className = "talvy-confirmation";
    confirmBar.setAttribute("role", "status");
    confirmBar.setAttribute("data-talvy-confirmation", pending.confirmationId);

    const labelEl = doc.createElement("strong");
    labelEl.className = "talvy-confirmation-label";
    labelEl.textContent = "Pending human approval (irreversible action): ";
    confirmBar.appendChild(labelEl);

    const summaryEl = doc.createElement("span");
    summaryEl.textContent = stripBidiControls(pending.summary);
    confirmBar.appendChild(summaryEl);

    const approvalBase = options.approvalBaseUrl ?? DEFAULT_APPROVAL_BASE_URL;
    const target = pending.approvalUrl ?? `${approvalBase.replace(/\/+$/, "")}/${encodeURIComponent(pending.confirmationId)}`;
    const approvalHref = toSafeApprovalHref(target, doc);
    if (approvalHref !== null) {
      const approvalLink = doc.createElement("a");
      approvalLink.className = "talvy-approval-link";
      approvalLink.setAttribute("data-talvy-approval-link", pending.confirmationId);
      approvalLink.href = approvalHref;
      approvalLink.textContent = `Human approval required — review at ${approvalHref}`;
      confirmBar.appendChild(approvalLink);
    }

    if (options.inlineConfirm) {
      const confirmBtn = doc.createElement("button");
      confirmBtn.type = "button";
      confirmBtn.className = "talvy-confirm-btn";
      confirmBtn.setAttribute("data-talvy-confirm", pending.confirmationId);
      confirmBtn.disabled = props.busy;
      confirmBtn.textContent = "Confirm";

      const handleConfirmClick = (): void => {
        void props.confirmAction(pending.confirmationId).catch(() => {
          // Controller snapshot surfaces the error state in the card view.
        });
      };

      confirmBtn.addEventListener("click", handleConfirmClick);
      cleanups.push(() => {
        confirmBtn.removeEventListener("click", handleConfirmClick);
      });

      confirmBar.appendChild(confirmBtn);
    }

    cardEl.appendChild(confirmBar);
  }

  if (props.card.rows.length === 0) {
    const emptyEl = doc.createElement("p");
    emptyEl.className = "talvy-empty";
    emptyEl.setAttribute("data-talvy-empty", "true");
    emptyEl.textContent = "No records found.";
    cardEl.appendChild(emptyEl);
  } else {
    const columns = collectColumns(props.card.rows);
    const hasActions = options.actions.length > 0;
    const tableWrap = doc.createElement("div");
    tableWrap.className = "talvy-table-wrap";

    const table = doc.createElement("table");
    table.className = "talvy-table";

    const thead = doc.createElement("thead");
    const headRow = doc.createElement("tr");
    for (const column of columns) {
      const th = doc.createElement("th");
      th.textContent = column;
      headRow.appendChild(th);
    }
    if (hasActions) {
      const actionsTh = doc.createElement("th");
      actionsTh.textContent = "Actions";
      headRow.appendChild(actionsTh);
    }
    thead.appendChild(headRow);
    table.appendChild(thead);

    const tbody = doc.createElement("tbody");
    const entityName = stripBidiControls(props.card.entity);
    const toolNameCounts = new Map<string, number>();
    if (hasActions && options.webMcpDeclarative) {
      props.card.rows.forEach((row, rowIndex) => {
        const rowId = resolveRowId(row, props.card.ids, rowIndex);
        for (const action of options.actions) {
          if (!isActionAvailable(row, action.name)) {
            continue;
          }
          const base = [
            sanitizeToolToken(entityName),
            sanitizeToolToken(action.name),
            ...(rowId !== undefined ? [sanitizeToolToken(String(rowId))] : []),
          ].join("_");
          toolNameCounts.set(base, (toolNameCounts.get(base) ?? 0) + 1);
        }
      });
    }
    const usedToolNames = new Set<string>();
    const usedInputIds = new Set<string>();

    props.card.rows.forEach((row, rowIndex) => {
      const tr = doc.createElement("tr");
      for (const column of columns) {
        const td = doc.createElement("td");
        td.textContent = formatCellValue(row[column]);
        tr.appendChild(td);
      }

      if (hasActions) {
        const actionsTd = doc.createElement("td");
        const actionsWrap = doc.createElement("div");
        actionsWrap.className = "talvy-actions-cell";
        const rowId = resolveRowId(row, props.card.ids, rowIndex);

        for (const action of options.actions) {
          if (!isActionAvailable(row, action.name)) {
            continue;
          }
          actionsWrap.appendChild(
            buildActionFormElement(
              doc,
              props,
              action,
              rowId,
              rowIndex,
              options.webMcpDeclarative,
              cleanups,
              toolNameCounts,
              usedToolNames,
              usedInputIds,
            ),
          );
        }

        actionsTd.appendChild(actionsWrap);
        tr.appendChild(actionsTd);
      }

      tbody.appendChild(tr);
    });
    table.appendChild(tbody);
    tableWrap.appendChild(table);
    cardEl.appendChild(tableWrap);
  }

  container.appendChild(cardEl);

  return () => {
    for (const cleanup of cleanups) {
      cleanup();
    }
  };
}

function parseCardJson(raw: string): { card: CardDescriptor } | { error: string } {
  let decoded: unknown;
  try {
    decoded = JSON.parse(raw, (key, value: unknown) => (isReservedKey(key) ? undefined : value));
  } catch {
    return { error: "Invalid JSON in card attribute" };
  }

  const parsed = cardDescriptorSchema.safeParse(decoded);
  if (!parsed.success) {
    return { error: "Invalid card descriptor in card attribute" };
  }

  return { card: parsed.data };
}

function parseActionsJson(raw: string): readonly TalvyDiscoveryAction[] | null {
  let decoded: unknown;
  try {
    decoded = JSON.parse(raw, (key, value: unknown) => (isReservedKey(key) ? undefined : value));
  } catch {
    return null;
  }
  const parsed = actionsAttributeSchema.safeParse(decoded);
  return parsed.success ? parsed.data : null;
}

function createTalvyCardElementClass():
  | (new () => TalvyCardElementInstance)
  | undefined {
  if (typeof HTMLElement === "undefined") {
    return undefined;
  }

  class TalvyCardElementImpl
    extends HTMLElement
    implements TalvyCardElementInstance
  {
    static readonly observedAttributes = [
      "endpoint",
      "entity",
      "transport",
      "target-origin",
      "card",
      "actions",
      "webmcp-declarative",
      "approval-base-url",
      "inline-confirm",
    ] as const;

    readonly #root: ShadowRoot;
    readonly #mount: HTMLDivElement;

    #connected = false;
    #loadVersion = 0;
    #cardSource: "none" | "explicit" | "entity" = "none";
    #bridge: AbortController | null = null;
    #externalClient: TalvyClient | null = null;
    #activeClient: TalvyClient | null = null;
    #controller: CardController | null = null;
    #pendingCard: CardDescriptor | null = null;
    #declaredActions: readonly TalvyDiscoveryAction[] | null = null;
    #parseError: string | null = null;
    #lastDispatchedCard: CardDescriptor | null = null;
    #lastDispatchedTelemetry: TalvyTelemetry | null = null;
    #unsubscribeController: (() => void) | null = null;
    #unsubscribeClient: (() => void) | null = null;
    #unsubscribeViews: (() => void) | null = null;
    #rendererCleanup: (() => void) | null = null;

    constructor() {
      super();
      this.#root = this.attachShadow({ mode: "open" });

      const styleEl = this.ownerDocument.createElement("style");
      styleEl.textContent = DEFAULT_STYLES;
      this.#root.appendChild(styleEl);

      this.#mount = this.ownerDocument.createElement("div");
      this.#mount.setAttribute("data-talvy-root", "true");
      this.#root.appendChild(this.#mount);
    }

    get endpoint(): string {
      return this.getAttribute("endpoint") ?? DEFAULT_ENDPOINT;
    }

    set endpoint(value: string) {
      this.setAttribute("endpoint", value);
    }

    get entity(): string {
      return (
        this.getAttribute("entity") ??
        this.#controller?.getSnapshot().card.entity ??
        this.#pendingCard?.entity ??
        ""
      );
    }

    set entity(value: string) {
      this.setAttribute("entity", value);
    }

    get actions(): readonly TalvyDiscoveryAction[] | null {
      return this.#declaredActions;
    }

    set actions(next: readonly TalvyDiscoveryAction[] | null) {
      this.#declaredActions = next === null ? null : [...next];
      if (this.#connected) {
        this.#render();
      }
    }

    get webMcpDeclarative(): boolean {
      const attr = this.getAttribute("webmcp-declarative");
      return attr !== null && attr.trim().toLowerCase() !== "false";
    }

    set webMcpDeclarative(enabled: boolean) {
      if (enabled) {
        this.setAttribute("webmcp-declarative", "");
      } else {
        this.removeAttribute("webmcp-declarative");
      }
    }

    get approvalBaseUrl(): string | null {
      return this.getAttribute("approval-base-url");
    }

    set approvalBaseUrl(value: string | null) {
      if (value === null) {
        this.removeAttribute("approval-base-url");
      } else {
        this.setAttribute("approval-base-url", value);
      }
    }

    get inlineConfirm(): boolean {
      const attr = this.getAttribute("inline-confirm");
      return attr !== null && attr.trim().toLowerCase() !== "false";
    }

    set inlineConfirm(enabled: boolean) {
      if (enabled) {
        this.setAttribute("inline-confirm", "");
      } else {
        this.removeAttribute("inline-confirm");
      }
    }

    get targetOrigin(): string | null {
      return this.getAttribute("target-origin");
    }

    set targetOrigin(value: string | null) {
      if (value === null) {
        this.removeAttribute("target-origin");
      } else {
        this.setAttribute("target-origin", value);
      }
    }

    get client(): TalvyClient | null {
      return this.#externalClient ?? this.#activeClient;
    }

    set client(next: TalvyClient | null) {
      if (next === this.#externalClient) return;
      this.#externalClient = next;
      if (this.#connected) {
        this.#rebindClient();
      } else {
        this.#teardownController();
        this.#activeClient = null;
      }
    }

    get card(): CardDescriptor | null {
      if (this.#controller !== null) {
        return this.#controller.getSnapshot().card;
      }
      return this.#pendingCard;
    }

    set card(next: CardDescriptor | null) {
      this.#parseError = null;
      this.#loadVersion++;
      this.#pendingCard = next;
      this.#cardSource = next === null ? "none" : "explicit";

      if (next === null) {
        this.#teardownController();
        if (this.#connected) {
          this.#render();
        }
        return;
      }

      if (this.#controller !== null) {
        this.#controller.setCard(next);
        return;
      }

      if (this.#connected) {
        this.#mountController(next);
      }
    }

    connectedCallback(): void {
      this.#connected = true;
      this.#ensureClient();
      this.#subscribeViews();

      const attrActions = this.getAttribute("actions");
      if (this.#declaredActions === null && attrActions !== null) {
        this.#declaredActions = parseActionsJson(attrActions);
      }

      const attrCard = this.getAttribute("card");
      if (this.#pendingCard === null && this.#controller === null && attrCard !== null) {
        this.#applyCardAttribute(attrCard);
      }

      if (this.#controller === null && this.#pendingCard !== null) {
        this.#mountController(this.#pendingCard);
      } else if (this.#controller !== null) {
        this.#subscribeController();
        this.#render();
      } else {
        this.#render();
        const entityName = this.getAttribute("entity");
        if (entityName !== null && entityName.trim() !== "") {
          void this.#loadInitialEntity(entityName.trim());
        }
      }
    }

    disconnectedCallback(): void {
      this.#connected = false;
      this.#loadVersion++;
      if (this.#bridge) {
        this.#bridge.abort();
        this.#bridge = null;
        this.#teardownController();
        this.#activeClient = null;
      }
      this.#unsubscribeController?.();
      this.#unsubscribeController = null;
      this.#unsubscribeClient?.();
      this.#unsubscribeClient = null;
      this.#unsubscribeViews?.();
      this.#unsubscribeViews = null;
      this.#cleanupRenderer();
    }

    attributeChangedCallback(
      name: string,
      oldValue: string | null,
      newValue: string | null,
    ): void {
      if (oldValue === newValue) {
        return;
      }

      if (name === "card") {
        if (newValue === null) {
          this.card = null;
        } else {
          this.#applyCardAttribute(newValue);
        }
        return;
      }

      if (name === "actions") {
        this.#declaredActions = newValue === null ? null : parseActionsJson(newValue);
        if (this.#connected) {
          this.#render();
        }
        return;
      }

      if (
        name === "webmcp-declarative" ||
        name === "approval-base-url" ||
        name === "inline-confirm"
      ) {
        if (this.#connected) {
          this.#render();
        }
        return;
      }

      if (name === "endpoint" || name === "transport" || name === "target-origin") {
        if (this.#externalClient === null) {
          if (this.#connected) {
            this.#rebindClient();
          } else {
            this.#teardownController();
            this.#activeClient = null;
          }
        }
        return;
      }

      if (name === "entity") {
        this.#loadVersion++;
        const nextEntity = newValue?.trim() ?? "";
        if (!this.#connected) {
          if (this.#cardSource === "entity") {
            this.#teardownController();
            this.#pendingCard = null;
            this.#cardSource = "none";
          }
          return;
        }
        if (this.hasAttribute("card")) {
          return;
        }
        this.#parseError = null;
        this.#teardownController();
        this.#pendingCard = null;
        this.#cardSource = "none";
        if (nextEntity !== "") {
          void this.#loadInitialEntity(nextEntity);
        } else {
          this.#render();
        }
      }
    }

    #subscribeViews(): void {
      this.#unsubscribeViews?.();
      this.#unsubscribeViews = subscribeTalvyViews((changedEntity) => {
        if (!this.#connected || this.#controller === null) {
          return;
        }
        if (this.#controller.getSnapshot().card.entity === changedEntity) {
          this.#render();
        }
      });
    }

    #transportMode(): TalvyTransportMode {
      return this.getAttribute("transport") === "mcp-app" ? "mcp-app" : "http";
    }

    #applyCardAttribute(raw: string): void {
      const parsed = parseCardJson(raw);
      if ("error" in parsed) {
        this.#loadVersion++;
        this.#parseError = parsed.error;
        this.#pendingCard = null;
        this.#teardownController();
        if (this.#connected) {
          this.#render();
        }
        return;
      }
      this.card = parsed.card;
    }

    #ensureClient(): TalvyClient {
      if (this.#externalClient !== null) {
        if (this.#activeClient !== this.#externalClient) {
          this.#bindClient(this.#externalClient);
        } else if (this.#unsubscribeClient === null) {
          this.#subscribeClient(this.#externalClient);
        }
        return this.#externalClient;
      }

      if (this.#activeClient === null) {
        this.#bridge = this.#transportMode() === "mcp-app" ? new AbortController() : null;
        const explicitTargetOrigin = this.getAttribute("target-origin")?.trim();
        const created =
          this.#bridge
            ? createTalvyClient({
                endpoint: this.endpoint,
                transport: createMcpAppTransport({
                  signal: this.#bridge.signal,
                  ...(explicitTargetOrigin !== undefined && explicitTargetOrigin !== ""
                    ? { targetOrigin: explicitTargetOrigin }
                    : {}),
                }),
              })
            : createTalvyClient({
                endpoint: this.endpoint,
              });
        this.#bindClient(created);
        return created;
      }

      if (this.#unsubscribeClient === null) {
        this.#subscribeClient(this.#activeClient);
      }

      return this.#activeClient;
    }

    #bindClient(client: TalvyClient): void {
      this.#unsubscribeClient?.();
      this.#unsubscribeClient = null;
      this.#activeClient = client;
      this.#lastDispatchedTelemetry = client.getSnapshot().telemetry;
      this.#subscribeClient(client);
    }

    #subscribeClient(client: TalvyClient): void {
      this.#unsubscribeClient?.();
      this.#unsubscribeClient = client.subscribe(() => {
        const telemetry = client.getSnapshot().telemetry;
        if (telemetry !== this.#lastDispatchedTelemetry) {
          this.#lastDispatchedTelemetry = telemetry;
          this.dispatchEvent(
            new CustomEvent<TalvyTelemetryEventDetail>("talvy-telemetry", {
              detail: { telemetry },
              bubbles: true,
              composed: true,
            }),
          );
        }
      });
    }

    #rebindClient(): void {
      this.#loadVersion++;
      const currentCard = this.card;
      this.#bridge?.abort();
      this.#bridge = null;
      this.#unsubscribeClient?.();
      this.#unsubscribeClient = null;
      this.#activeClient = null;
      this.#ensureClient();

      if (currentCard !== null) {
        this.#mountController(currentCard);
      } else {
        this.#render();
        if (this.entity.trim()) void this.#loadInitialEntity(this.entity.trim());
      }
    }

    #mountController(initialCard: CardDescriptor): void {
      const client = this.#ensureClient();
      this.#teardownController();
      this.#pendingCard = initialCard;
      this.#lastDispatchedCard = initialCard;
      this.#controller = createCardController(client, initialCard);
      this.#subscribeController();
      this.#render();
    }

    #subscribeController(): void {
      if (this.#controller === null) {
        return;
      }
      this.#unsubscribeController?.();
      const controller = this.#controller;
      this.#unsubscribeController = controller.subscribe(() => {
        const snapshot = controller.getSnapshot();
        this.#pendingCard = snapshot.card;
        this.#render();
        if (snapshot.card !== this.#lastDispatchedCard) {
          this.#lastDispatchedCard = snapshot.card;
          this.dispatchEvent(
            new CustomEvent<TalvyCardChangeDetail>("talvy-card-change", {
              detail: { card: snapshot.card },
              bubbles: true,
              composed: true,
            }),
          );
        }
      });
    }

    #teardownController(): void {
      this.#unsubscribeController?.();
      this.#unsubscribeController = null;
      this.#controller = null;
    }

    #cleanupRenderer(): void {
      if (this.#rendererCleanup !== null) {
        const cleanup = this.#rendererCleanup;
        this.#rendererCleanup = null;
        cleanup();
      }
    }

    async #loadInitialEntity(entity: string): Promise<void> {
      const version = ++this.#loadVersion;
      const client = this.#ensureClient();
      try {
        const response = await client.query(entity);
        if (version !== this.#loadVersion) {
          return;
        }
        this.#parseError = null;
        this.#cardSource = "entity";
        this.#mountController(response.card);
        this.dispatchEvent(
          new CustomEvent<TalvyCardChangeDetail>("talvy-card-change", {
            detail: { card: response.card },
            bubbles: true,
            composed: true,
          }),
        );
      } catch (error) {
        if (version !== this.#loadVersion) {
          return;
        }
        this.#parseError =
          error instanceof Error ? error.message : "Failed to load Talvy card";
        this.#render();
      }
    }

    #render(): void {
      this.#cleanupRenderer();

      if (this.#controller === null) {
        this.#mount.replaceChildren();
        if (this.#parseError !== null) {
          const errorEl = this.ownerDocument.createElement("div");
          errorEl.className = "talvy-error";
          errorEl.setAttribute("role", "alert");
          errorEl.setAttribute("data-talvy-error", "true");
          errorEl.textContent = this.#parseError;
          this.#mount.appendChild(errorEl);
        }
        return;
      }

      const client = this.#ensureClient();
      const controller = this.#controller;
      const snapshot = controller.getSnapshot();
      const props: TalvyCardViewProps = {
        card: snapshot.card,
        busy: snapshot.busy,
        error: snapshot.error,
        patchQuery: (patch) => controller.patchQuery(patch),
        runAction: (action, input) => controller.runAction(action, input),
        confirmAction: (confirmationId) => controller.confirmAction(confirmationId),
        client,
      };

      const customRenderer = getTalvyView(snapshot.card.entity);
      if (customRenderer !== undefined) {
        this.#mount.replaceChildren();
        const cleanup = customRenderer(this.#mount, props);
        this.#rendererCleanup = typeof cleanup === "function" ? cleanup : null;
        return;
      }

      const actions = this.#declaredActions ?? snapshot.card.actions ?? [];
      this.#rendererCleanup = renderDefaultCardView(this.#mount, props, {
        actions,
        webMcpDeclarative: this.webMcpDeclarative,
        approvalBaseUrl: this.approvalBaseUrl,
        inlineConfirm: this.inlineConfirm,
      });
    }
  }

  return TalvyCardElementImpl;
}

export const TalvyCardElement = createTalvyCardElementClass();

export function defineTalvyCardElement(
  tagName = DEFAULT_TAG_NAME,
): CustomElementConstructor | undefined {
  if (
    typeof customElements === "undefined" ||
    TalvyCardElement === undefined
  ) {
    return undefined;
  }

  const existing = customElements.get(tagName);
  if (existing !== undefined) {
    return existing;
  }

  if (tagName === DEFAULT_TAG_NAME) {
    customElements.define(tagName, TalvyCardElement);
    return TalvyCardElement;
  }

  class CustomTalvyCardElement extends TalvyCardElement {}
  customElements.define(tagName, CustomTalvyCardElement);
  return CustomTalvyCardElement;
}

if (typeof customElements !== "undefined") {
  defineTalvyCardElement(DEFAULT_TAG_NAME);
}
